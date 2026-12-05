import type { PluginServerContext } from "@getpaseo/plugin/server";
import { fork } from "node:child_process";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { backupStatus, createBackup, prepareRestore } from "./shared/backup.js";
import {
  createSnapshot,
  entryInfo,
  getBackupDirectory,
  listSnapshots,
  readSnapshot,
} from "./server/snapshots.mts";
import { readRestoreStatus } from "./server/restore.mts";

export default function contribute(server: PluginServerContext) {
  const home = process.env.PASEO_PLUGIN_DAEMON_HOME ?? process.env.PASEO_HOME;
  if (!home || !path.isAbsolute(home))
    throw new Error("ClawMuse 主机未提供绝对路径的 PASEO_HOME。");
  const directory = getBackupDirectory(home);
  let job: Promise<void> | undefined;
  let backupError: string | null = null;
  let startingRestore = false;

  server.handle(backupStatus, async () => ({
    directory,
    snapshots: await listSnapshots(directory, home),
    backingUp: Boolean(job) || startingRestore,
    backupError,
    restore: await readRestoreStatus(directory),
  }));

  function start(work: () => Promise<void>) {
    if (job || startingRestore) throw new Error("正在处理备份或恢复请求。");
    backupError = null;
    job = work()
      .catch((error) => {
        backupError = String(error);
      })
      .finally(() => {
        job = undefined;
      });
    return {};
  }

  server.handle(createBackup, () =>
    start(async () => {
      if (await entryInfo(path.join(directory, ".restore-lock")))
        throw new Error("已有恢复任务在运行。");
      await createSnapshot(home, directory);
    }),
  );

  server.handle(prepareRestore, async ({ id }) => {
    if (job || startingRestore) throw new Error("正在处理备份或恢复请求。");
    startingRestore = true;
    try {
      if (await entryInfo(path.join(directory, ".restore-lock")))
        throw new Error("已有恢复任务在运行。");
      await readSnapshot(directory, id, home);
      // Managed installations persist their exact directory before the server plugin starts.
      const config = JSON.parse(await readFile(path.join(home, "config.json"), "utf8")) as {
        plugins?: Record<string, { path?: string }>;
      };
      const pluginDirectory =
        process.env.PASEO_PLUGIN_DIRECTORY ?? config.plugins?.["clawmuse-host-backup"]?.path;
      if (!pluginDirectory || !path.isAbsolute(pluginDirectory)) {
        throw new Error("找不到恢复入口。请使用官方安装 ID clawmuse-host-backup。");
      }
      const worker = fork(
        path.join(pluginDirectory, "server", "restore-cli.mts"),
        [home, directory, id, "--wait"],
        {
          execArgv: ["--experimental-strip-types"],
          cwd: directory,
          detached: true,
          stdio: ["ignore", "ignore", "ignore", "ipc"],
          windowsHide: true,
        },
      );
      await new Promise<void>((resolve, reject) => {
        worker.once("error", reject);
        worker.once("disconnect", () => reject(new Error("恢复进程在就绪前退出。")));
        worker.once("message", () => resolve());
      });
      worker.unref();
      return {};
    } finally {
      startingRestore = false;
    }
  });
  return () => {};
}
