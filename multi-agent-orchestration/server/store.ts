import { randomBytes } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { z } from "zod";
import {
  orchDispatchRecordSchema,
  orchGateRecordSchema,
  orchMailRecordSchema,
  orchRunRecordSchema,
  orchRunSummarySchema,
  orchTaskRecordSchema,
  type OrchDispatchRecord,
  type OrchGateRecord,
  type OrchMailRecord,
  type OrchRunRecord,
  type OrchRunSnapshot,
  type OrchRunSummary,
  type OrchTaskRecord,
} from "../shared/contracts.js";

// Commit each run and its mailbox in one rename so a crash cannot separate a question from its blocked task.
const persistedRunStateSchema = z.object({
  version: z.literal(1),
  revision: z.number().int().min(0),
  run: orchRunRecordSchema,
  tasks: z.array(orchTaskRecordSchema),
  dispatches: z.array(orchDispatchRecordSchema),
  gates: z.array(orchGateRecordSchema),
});
export type PersistedRunState = z.output<typeof persistedRunStateSchema>;

const persistedMailLedgerSchema = z.object({
  version: z.literal(1),
  nextSeq: z.number().int().min(1),
  messages: z.array(orchMailRecordSchema),
});
export type PersistedMailLedger = z.output<typeof persistedMailLedgerSchema>;

const persistedSnapshotSchema = z.object({
  state: persistedRunStateSchema,
  mail: persistedMailLedgerSchema,
});

const persistedIndexSchema = z.object({
  version: z.literal(1),
  runs: z.array(orchRunSummarySchema),
});

export function createOpaqueId(prefix: "run" | "tsk" | "dsp" | "gat" | "msg"): string {
  return `${prefix}_${randomBytes(6).toString("hex")}`;
}

async function writeJsonAtomic(filePath: string, payload: unknown): Promise<void> {
  await mkdir(dirname(filePath), { recursive: true });
  const tempPath = `${filePath}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  await writeFile(tempPath, JSON.stringify(payload, null, 2), "utf8");
  await rename(tempPath, filePath);
}

async function readJsonIfPresent<T>(filePath: string, schema: z.ZodType<T>): Promise<T | null> {
  try {
    const raw = await readFile(filePath, "utf8");
    return schema.parse(JSON.parse(raw));
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") {
      return null;
    }
    throw error;
  }
}

export function buildRunSummary(
  state: PersistedRunState,
  mail: readonly OrchMailRecord[],
): OrchRunSummary {
  let running = 0;
  let ready = 0;
  let blocked = 0;
  let completed = 0;
  let failed = 0;
  for (const task of state.tasks) {
    if (task.status === "dispatched") running += 1;
    else if (task.status === "ready") ready += 1;
    else if (task.status === "blocked") blocked += 1;
    else if (task.status === "completed") completed += 1;
    else if (task.status === "failed") failed += 1;
  }
  const pendingGateCount = state.gates.filter((gate) => gate.status === "pending").length;
  const unreadMailCount = mail.filter((entry) => entry.unread).length;

  return {
    id: state.run.id,
    title: state.run.title,
    rootWorkspaceId: state.run.rootWorkspaceId,
    coordinatorAgentId: state.run.coordinatorAgentId,
    status: state.run.status,
    revision: state.revision,
    taskCounts: {
      total: state.tasks.length,
      running,
      ready,
      blocked,
      completed,
      failed,
    },
    pendingGateCount,
    unreadMailCount,
    updatedAt: state.run.updatedAt,
    archivedAt: state.run.archivedAt,
  };
}

function closeObsoleteRequests(state: PersistedRunState, mail: PersistedMailLedger) {
  const closed = state.run.status === "canceled" || Boolean(state.run.archivedAt);
  const waiting = new Set(
    state.dispatches
      .filter((d) => d.status === "awaiting_permission" || d.status === "awaiting_reply")
      .map((d) => d.id),
  );
  for (const gate of state.gates) {
    if (gate.status !== "pending") continue;
    if (closed || (gate.origin.kind !== "declarative" && !waiting.has(gate.origin.dispatchId))) {
      gate.status = "canceled";
      gate.decidedBy = "system";
      gate.decidedAt = state.run.updatedAt;
    }
  }
  for (const entry of mail.messages) {
    if (
      entry.kind === "ask" &&
      !entry.answeredAt &&
      entry.dispatchId &&
      (closed || !waiting.has(entry.dispatchId))
    ) {
      entry.deliveryState = "withdrawn";
      entry.unread = false;
    }
  }
}

export class OrchestrationStore {
  private readonly runLocks = new Map<string, Promise<void>>();
  private indexLock: Promise<void> = Promise.resolve();

  constructor(private readonly rootDir: string) {}

  private get indexPath(): string {
    return join(this.rootDir, "index.json");
  }

  private runStatePath(runId: string): string {
    if (!/^run_[a-f0-9]{12}$/.test(runId)) throw new Error("Invalid run ID");
    return join(this.rootDir, "runs", runId, "state.json");
  }

  private async withRunLock<T>(runId: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.runLocks.get(runId) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const chained = previous.then(() => gate);
    this.runLocks.set(runId, chained);

    await previous;
    try {
      return await fn();
    } finally {
      release();
      if (this.runLocks.get(runId) === chained) {
        this.runLocks.delete(runId);
      }
    }
  }

  private async upsertIndexSummary(summary: OrchRunSummary): Promise<void> {
    const previous = this.indexLock;
    let release!: () => void;
    this.indexLock = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous;
    try {
      const existing = await readJsonIfPresent(this.indexPath, persistedIndexSchema);
      const runs = (existing?.runs ?? []).filter((entry) => entry.id !== summary.id);
      runs.unshift(summary);
      runs.sort((left, right) => right.updatedAt.localeCompare(left.updatedAt));
      await writeJsonAtomic(this.indexPath, {
        version: 1 as const,
        runs,
      });
    } finally {
      release();
    }
  }

  async listRuns(filter?: {
    workspaceId?: string;
    coordinatorAgentId?: string;
    includeArchived?: boolean;
  }): Promise<OrchRunSummary[]> {
    const index = await readJsonIfPresent(this.indexPath, persistedIndexSchema);
    const all = index?.runs ?? [];
    return all.filter((entry) => {
      if (!filter?.includeArchived && entry.archivedAt !== null) return false;
      if (filter?.workspaceId && entry.rootWorkspaceId !== filter.workspaceId) return false;
      if (filter?.coordinatorAgentId && entry.coordinatorAgentId !== filter.coordinatorAgentId) {
        return false;
      }
      return true;
    });
  }

  async getSnapshot(runId: string): Promise<OrchRunSnapshot | null> {
    const snapshot = await readJsonIfPresent(this.runStatePath(runId), persistedSnapshotSchema);
    return snapshot ? { ...snapshot.state, mail: snapshot.mail.messages } : null;
  }

  async createRun(initial: {
    run: OrchRunRecord;
    tasks: OrchTaskRecord[];
    gates: OrchGateRecord[];
  }): Promise<OrchRunSnapshot> {
    return this.withRunLock(initial.run.id, async () => {
      const state: PersistedRunState = {
        version: 1,
        revision: 1,
        run: initial.run,
        tasks: initial.tasks,
        dispatches: [],
        gates: initial.gates,
      };
      const mailLedger: PersistedMailLedger = {
        version: 1,
        nextSeq: 1,
        messages: [],
      };
      await writeJsonAtomic(
        this.runStatePath(initial.run.id),
        persistedSnapshotSchema.parse({ state, mail: mailLedger }),
      );
      await this.upsertIndexSummary(buildRunSummary(state, []));
      return {
        ...state,
        mail: [],
      };
    });
  }

  async mutateRun(
    runId: string,
    mutator: (
      state: PersistedRunState,
      mailLedger: PersistedMailLedger,
    ) =>
      | {
          state: Omit<PersistedRunState, "version" | "revision">;
          mailLedger?: PersistedMailLedger;
        }
      | Promise<{
          state: Omit<PersistedRunState, "version" | "revision">;
          mailLedger?: PersistedMailLedger;
        }>,
  ): Promise<OrchRunSnapshot> {
    return this.withRunLock(runId, async () => {
      const snapshot = await readJsonIfPresent(this.runStatePath(runId), persistedSnapshotSchema);
      if (!snapshot) throw new Error("Orchestration run not found: " + runId);
      const { state: currentState, mail: currentMail } = snapshot;
      const updated = await mutator(currentState, currentMail);
      const nextState: PersistedRunState = {
        version: 1,
        revision: currentState.revision + 1,
        run: updated.state.run,
        tasks: updated.state.tasks,
        dispatches: updated.state.dispatches,
        gates: updated.state.gates,
      };
      const nextMail = updated.mailLedger ?? currentMail;

      closeObsoleteRequests(nextState, nextMail);
      await writeJsonAtomic(
        this.runStatePath(runId),
        persistedSnapshotSchema.parse({ state: nextState, mail: nextMail }),
      );
      await this.upsertIndexSummary(buildRunSummary(nextState, nextMail.messages));

      return {
        ...nextState,
        mail: nextMail.messages,
      };
    });
  }

  async findDispatchByAgentId(
    agentId: string,
  ): Promise<{ snapshot: OrchRunSnapshot; dispatch: OrchDispatchRecord } | null> {
    const summaries = await this.listRuns({ includeArchived: false });
    for (const summary of summaries) {
      const snapshot = await this.getSnapshot(summary.id);
      if (!snapshot) continue;
      const dispatch = snapshot.dispatches.find((item) => item.agentId === agentId);
      if (dispatch) return { snapshot, dispatch };
    }
    return null;
  }
}
