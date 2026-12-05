import { mkdir, mkdtemp, open, readFile, rename, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { setTimeout } from "node:timers/promises";
import {
  assertCanonical,
  copyEntry,
  digestEntry,
  ensurePrivateDirectory,
  entryInfo,
  noPath,
  readSnapshot,
  writeJson,
} from "./snapshots.mts";

export interface RestoreStatus {
  phase: "waiting" | "restoring" | "done" | "failed";
  message: string;
}

export function statusFile(directory: string) {
  return path.join(directory, "restore-status.json");
}

export async function readRestoreStatus(directory: string): Promise<RestoreStatus | null> {
  try {
    return JSON.parse(await readFile(statusFile(directory), "utf8"));
  } catch (error) {
    if (!noPath(error)) throw error;
    return null;
  }
}

async function lockDaemon(home: string, waitMs: number) {
  await assertCanonical(home);
  await mkdir(home, { recursive: true, mode: 0o700 });
  const filename = path.join(home, "paseo.pid");
  const deadline = Date.now() + waitMs;
  for (;;) {
    try {
      const handle = await open(filename, "wx", 0o600);
      try {
        await handle.writeFile(
          JSON.stringify({
            pid: process.pid,
            startedAt: new Date().toISOString(),
            hostname: os.hostname(),
            uid: process.getuid?.() ?? 0,
            listen: null,
          }),
        );
      } catch (error) {
        await handle.close();
        await rm(filename, { force: true });
        throw error;
      }
      return async () => {
        await handle.close();
        await rm(filename);
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      if (Date.now() >= deadline)
        throw new Error(
          "主机服务仍在运行，或上次异常退出后留下了 PID 文件。请正常停止服务后重试。",
          { cause: error },
        );
      await setTimeout(500);
    }
  }
}

interface StagedEntry {
  target: string;
  holding: string;
  replacement: string;
  previous: string;
  saved: Array<{ source: string; destination: string }>;
  installed: boolean;
}

async function installEntry(record: StagedEntry, database: boolean) {
  const suffixes = database ? ["", "-wal", "-shm", "-journal"] : [""];
  for (const suffix of suffixes) {
    const source = record.target + suffix;
    const destination = record.previous + suffix;
    if (await entryInfo(source)) {
      await rename(source, destination);
      record.saved.push({ source, destination });
    }
  }
  await rename(record.replacement, record.target);
  record.installed = true;
}

async function rollBackEntry(record: StagedEntry) {
  if (record.installed) await rename(record.target, record.replacement);
  for (const { source, destination } of record.saved.toReversed()) {
    await rename(destination, source);
  }
  record.installed = false;
}

async function applySnapshot(home: string, directory: string, id: string) {
  const manifest = await readSnapshot(directory, id, home);
  if (
    !manifest.entries.some((entry) => entry.kind === "database") &&
    (await entryInfo(path.join(home, "paseo.db")))
  ) {
    throw new Error("这个备份来自使用会话文件的 ClawMuse，请先用原版本恢复。");
  }
  const staged: StagedEntry[] = [];
  let retainHolding = false;
  try {
    for (const entry of manifest.entries) {
      const { kind, target, slot, sha256 } = entry;
      const source = path.join(directory, id, slot);
      if ((await entryInfo(source))?.isSymbolicLink() || (await digestEntry(source)) !== sha256) {
        throw new Error(`备份完整性校验失败：${target}`);
      }
      await assertCanonical(target);
      await mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
      const holding = await mkdtemp(path.join(path.dirname(target), ".clawmuse-restore-"));
      const record = {
        target,
        holding,
        replacement: path.join(holding, "new"),
        previous: path.join(holding, "previous"),
        saved: [],
        installed: false,
      } satisfies StagedEntry;
      staged.push(record);
      await copyEntry(source, record.replacement);
      if ((await digestEntry(record.replacement)) !== sha256) {
        throw new Error(`恢复副本校验失败：${target}`);
      }
      // Store rollback destinations before the first rename, including SQLite sidecars.
      await writeJson(path.join(holding, "target.json"), { target, database: kind === "database" });
    }
    try {
      for (const [index, record] of staged.entries()) {
        await installEntry(record, manifest.entries[index]?.kind === "database");
      }
    } catch (error) {
      const rollbackErrors = [];
      for (const record of staged.toReversed()) {
        try {
          await rollBackEntry(record);
        } catch {
          rollbackErrors.push(record.holding);
        }
      }
      if (rollbackErrors.length) {
        retainHolding = true;
        throw new Error(`恢复中断，以下目录保留了待回滚文件：${rollbackErrors.join("、")}`, {
          cause: error,
        });
      }
      throw error;
    }
    return staged.filter((record) => record.saved.length > 0).map((record) => record.holding);
  } finally {
    if (!retainHolding) {
      await Promise.allSettled(
        staged
          .filter((record) => !record.installed || !record.saved.length)
          .map((record) => rm(record.holding, { recursive: true, force: true })),
      );
    }
  }
}

export async function restoreSnapshot(
  home: string,
  directory: string,
  id: string,
  waitMs = 0,
  ready?: () => void,
) {
  await ensurePrivateDirectory(directory);
  const lock = path.join(directory, ".restore-lock");
  const handle = await open(lock, "wx", 0o600);
  let unlockDaemon: Awaited<ReturnType<typeof lockDaemon>> | undefined;
  try {
    await handle.writeFile(String(process.pid));
    await readSnapshot(directory, id, home);
    if (waitMs)
      await writeJson(statusFile(directory), {
        phase: "waiting",
        message: `已安排恢复。请退出主机服务，恢复完成后再启动。进度文件：${statusFile(directory)}`,
      } satisfies RestoreStatus);
    ready?.();
    unlockDaemon = await lockDaemon(home, waitMs);
    await writeJson(statusFile(directory), {
      phase: "restoring",
      message: "正在校验并恢复备份，请保持服务停止。",
    } satisfies RestoreStatus);
    const previous = await applySnapshot(home, directory, id);
    await writeJson(statusFile(directory), {
      phase: "done",
      message: previous.length
        ? `恢复完成。替换前的文件保存在：${previous.join("、")}`
        : "恢复完成。",
    } satisfies RestoreStatus);
  } catch (error) {
    await writeJson(statusFile(directory), {
      phase: "failed",
      message: String(error),
    } satisfies RestoreStatus);
    throw error;
  } finally {
    try {
      await unlockDaemon?.();
    } finally {
      await handle.close();
      await rm(lock);
    }
  }
}
