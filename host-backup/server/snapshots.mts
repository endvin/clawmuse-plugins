import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import {
  chmod,
  cp,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  readlink,
  realpath,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { backup, DatabaseSync } from "node:sqlite";

const idPattern = /^\d{8}T\d{9}Z-[a-f0-9]{8}$/;
type EntryKind = "state" | "database" | "project" | "native";
export interface SnapshotEntry {
  kind: EntryKind;
  target: string;
  slot: string;
  sha256: string;
}
export interface Snapshot {
  version: number;
  id: string;
  createdAt: string;
  home: string;
  platform: string;
  entries: SnapshotEntry[];
  missing: string[];
}
interface SourceConfig {
  agents?: { providers?: Record<string, { env?: NodeJS.ProcessEnv }> };
}
const stateFiles = [
  "config.json",
  "agents",
  "projects",
  "schedules",
  "plugin-settings",
  "server-id",
  "daemon-keypair.json",
  "agent-requests",
  "agent-timelines",
];
export const noPath = (error: unknown) =>
  (error as NodeJS.ErrnoException | null)?.code === "ENOENT";
export const entryInfo = (name: string) =>
  lstat(name).catch((error) => {
    if (!noPath(error)) throw error;
    return null;
  });

export const getBackupDirectory = (home: string) =>
  path.resolve(
    process.env.CLAWMUSE_BACKUP_DIR ||
      path.join(path.dirname(home), `${path.basename(home)}-backups`),
  );

export async function writeJson(filename: string, value: unknown) {
  const temp = `${filename}.${randomUUID()}.tmp`;
  try {
    await writeFile(temp, JSON.stringify(value, null, 2), { flag: "wx", mode: 0o600 });
    await rename(temp, filename);
  } finally {
    await rm(temp, { force: true });
  }
}

async function readJson<T>(filename: string, fallback: T): Promise<T> {
  try {
    return JSON.parse(await readFile(filename, "utf8"));
  } catch (error) {
    if (!noPath(error)) throw error;
    return fallback;
  }
}

export function contains(parent: string, child: string) {
  const relative = path.relative(parent, child);
  return (
    relative === "" ||
    (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
  );
}

function validateTarget(target: string, directory: string) {
  if (
    typeof target !== "string" ||
    !path.isAbsolute(target) ||
    path.resolve(target) !== target ||
    target === path.parse(target).root ||
    contains(target, os.homedir()) ||
    contains(target, directory) ||
    contains(directory, target)
  ) {
    throw new Error(`无法安全备份或恢复此路径：${target}`);
  }
}

export async function ensurePrivateDirectory(directory: string) {
  if (contains(directory, os.homedir()) || directory === path.parse(directory).root) {
    throw new Error("请选择专用的备份目录。");
  }
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const info = await lstat(directory);
  if (
    !info.isDirectory() ||
    (process.getuid && info.uid !== process.getuid()) ||
    (await realpath(directory)) !== directory
  ) {
    throw new Error(`备份目录必须由当前用户拥有，且不能经过符号链接：${directory}`);
  }
  if (process.platform !== "win32" && (info.mode & 0o077) !== 0) {
    throw new Error(`备份目录必须仅当前用户可访问（权限 0700）：${directory}`);
  }
}

export async function assertCanonical(target: string) {
  // An absent path is fine on a replacement machine. Every existing ancestor must be real.
  let current = target;
  while (!(await entryInfo(current))) current = path.dirname(current);
  if ((await realpath(current)) !== current) throw new Error(`路径经过符号链接：${current}`);
}

export async function copyEntry(source: string, target: string) {
  await cp(source, target, {
    recursive: true,
    verbatimSymlinks: true,
    preserveTimestamps: true,
    errorOnExist: true,
    force: false,
    async filter(filename) {
      const info = await entryInfo(filename);
      return !info?.isSocket();
    },
  });
}

export async function digestEntry(root: string) {
  const digest = createHash("sha256");
  async function visit(name: string, relative: string) {
    const info = await lstat(name);
    if (info.isDirectory()) {
      digest.update(JSON.stringify([relative, "dir"]));
      for (const child of (await readdir(name)).sort()) {
        await visit(path.join(name, child), path.join(relative, child));
      }
    } else if (info.isSymbolicLink()) {
      digest.update(JSON.stringify([relative, "link", await readlink(name)]));
    } else if (info.isFile()) {
      digest.update(JSON.stringify([relative, "file", info.size]));
      for await (const chunk of createReadStream(name)) digest.update(chunk);
    } else {
      throw new Error(`无法读取备份中的特殊文件：${name}`);
    }
  }
  await visit(root, "");
  return digest.digest("hex");
}

function checkDatabase(filename: string) {
  const db = new DatabaseSync(filename, { readOnly: true });
  try {
    if (db.prepare("PRAGMA quick_check").get()?.quick_check !== "ok") {
      throw new Error(`数据库检查失败：${filename}`);
    }
  } finally {
    db.close();
  }
}

async function copyDatabase(source: string, target: string) {
  const db = new DatabaseSync(source, { readOnly: true });
  try {
    await backup(db, target);
  } finally {
    db.close();
  }
  // The snapshot travels as one file, independent of the active database's WAL.
  const replica = new DatabaseSync(target);
  try {
    replica.exec("PRAGMA journal_mode=DELETE");
  } finally {
    replica.close();
  }
  checkDatabase(target);
  if (process.platform !== "win32") await chmod(target, 0o600);
}

function nativeSources(config: SourceConfig) {
  const envs = [
    process.env,
    ...Object.values(config.agents?.providers ?? {}).map((item) => item?.env ?? {}),
  ];
  const sources = new Set<string>();
  for (const env of envs) {
    const codex = env.CODEX_HOME || process.env.CODEX_HOME || path.join(os.homedir(), ".codex");
    const claude =
      env.CLAUDE_CONFIG_DIR || process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), ".claude");
    sources.add(path.resolve(codex, "sessions"));
    sources.add(path.resolve(codex, "archived_sessions"));
    sources.add(path.resolve(claude, "projects"));
    const pi =
      env.PI_CODING_AGENT_DIR ||
      process.env.PI_CODING_AGENT_DIR ||
      path.join(os.homedir(), ".pi", "agent");
    sources.add(
      path.resolve(
        env.PI_CODING_AGENT_SESSION_DIR ||
          process.env.PI_CODING_AGENT_SESSION_DIR ||
          path.join(pi, "sessions"),
      ),
    );
  }
  return [...sources];
}

async function collectProjectRoots(snapshot: string, entries: SnapshotEntry[]) {
  const registry = entries.find(
    (entry) => entry.kind === "state" && path.basename(entry.target) === "projects",
  );
  if (!registry) return [];
  const root = path.join(snapshot, registry.slot);
  const projects = await readJson<{ rootPath: string }[]>(path.join(root, "projects.json"), []);
  const workspaces = await readJson<
    { mainRepoRoot?: string; worktreeRoot?: string; cwd?: string }[]
  >(path.join(root, "workspaces.json"), []);
  const candidates = new Set(
    [
      ...projects.map((project) => project.rootPath),
      ...workspaces.flatMap((workspace) => [
        workspace.mainRepoRoot,
        workspace.worktreeRoot,
        workspace.cwd,
      ]),
    ].filter((value): value is string => typeof value === "string" && value.length > 0),
  );
  return [...candidates].sort((a, b) => a.length - b.length || a.localeCompare(b));
}

export async function createSnapshot(home: string, directory: string) {
  await ensurePrivateDirectory(directory);
  const createdAt = new Date().toISOString();
  const id = createdAt.replace(/[-:.]/g, "") + "-" + randomUUID().slice(0, 8);
  const staging = await mkdtemp(path.join(directory, ".incomplete-"));
  const entries: SnapshotEntry[] = [];
  const missing: string[] = [];
  async function save(target: string, kind: EntryKind) {
    validateTarget(target, directory);
    if (entries.some((entry) => contains(entry.target, target))) return;
    if (entries.some((entry) => contains(target, entry.target))) {
      throw new Error(`备份路径互相包含：${target}`);
    }
    const stat = await entryInfo(target);
    if (!stat) {
      if (kind === "project") missing.push(target);
      return;
    }
    await assertCanonical(target);
    const slot = String(entries.length);
    const destination = path.join(staging, slot);
    if (kind === "database") await copyDatabase(target, destination);
    else await copyEntry(target, destination);
    entries.push({ kind, target, slot, sha256: await digestEntry(destination) });
  }
  try {
    for (const name of stateFiles) await save(path.join(home, name), "state");
    if (!entries.some((entry) => entry.target === path.join(home, "config.json"))) {
      throw new Error(`找不到 ClawMuse 配置：${home}`);
    }
    // Older supported ClawMuse versions persist session metadata in individual files.
    await save(path.join(home, "paseo.db"), "database");
    const config = await readJson<SourceConfig>(path.join(staging, "0"), {});
    // Copy tracked projects and worktrees only after their registry has been captured.
    for (const target of await collectProjectRoots(staging, entries)) await save(target, "project");
    for (const target of nativeSources(config)) await save(target, "native");

    const manifest = {
      version: 1,
      id,
      createdAt,
      home,
      platform: process.platform,
      entries,
      missing,
    };
    validateEntries(manifest, home, directory);
    await writeJson(path.join(staging, "manifest.json"), manifest);
    await rename(staging, path.join(directory, id));
    return manifest;
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

export async function readSnapshot(directory: string, id: string, home: string) {
  if (!idPattern.test(id)) throw new Error("备份编号无效。");
  const folder = path.join(directory, id);
  await assertCanonical(folder);
  const manifest = await readJson<Snapshot | null>(path.join(folder, "manifest.json"), null);
  if (
    manifest?.version !== 1 ||
    manifest.id !== id ||
    manifest.home !== home ||
    manifest.platform !== process.platform ||
    !Array.isArray(manifest.entries) ||
    !Array.isArray(manifest.missing) ||
    !manifest.missing.every((item) => typeof item === "string") ||
    !Number.isFinite(Date.parse(manifest.createdAt))
  ) {
    throw new Error("备份格式、系统或 ClawMuse 数据目录不匹配。");
  }
  validateEntries(manifest, home, directory);
  return manifest;
}

function validateEntries(manifest: Snapshot, home: string, directory: string) {
  const targets: string[] = [];
  for (const [index, entry] of manifest.entries.entries()) {
    const { kind, target, slot, sha256 } = entry;
    validateTarget(target, directory);
    const allowedState = stateFiles.some((name) => target === path.join(home, name));
    if (
      String(index) !== slot ||
      !/^[a-f0-9]{64}$/.test(sha256) ||
      !["state", "database", "project", "native"].includes(kind) ||
      (kind === "state" && !allowedState) ||
      (kind === "database" && target !== path.join(home, "paseo.db")) ||
      (kind !== "state" &&
        kind !== "database" &&
        contains(home, target) &&
        !contains(path.join(home, "worktrees"), target)) ||
      targets.some((other) => contains(other, target) || contains(target, other))
    ) {
      throw new Error(`备份清单中的路径无效：${target}`);
    }
    targets.push(target);
  }
  if (!targets.includes(path.join(home, "config.json")))
    throw new Error("备份中缺少 ClawMuse 配置。");
}

export async function listSnapshots(directory: string, home: string) {
  const results = await readdir(directory).catch((error) => {
    if (!noPath(error)) throw error;
    return [];
  });
  const snapshots = [];
  for (const id of results
    .filter((name) => idPattern.test(name))
    .sort()
    .toReversed()) {
    try {
      const manifest = await readSnapshot(directory, id, home);
      snapshots.push({
        id,
        createdAt: manifest.createdAt,
        missing: manifest.missing,
        projects: manifest.entries.filter((entry) => entry.kind === "project").length,
        nativeSessions: manifest.entries.filter((entry) => entry.kind === "native").length,
      });
    } catch (error) {
      if (!noPath(error)) console.warn(`无法读取备份 ${id}：${String(error)}`);
    }
  }
  return snapshots;
}
