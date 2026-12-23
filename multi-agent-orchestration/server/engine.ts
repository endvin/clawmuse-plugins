import type {
  AgentToolDefinition,
  PluginHookContext,
  PluginHookEvents,
  PluginHookRequests,
  PluginNotifications,
} from "@getpaseo/plugin/server";
import {
  ORCH_LABELS,
  type CreateGateInput,
  type CreateTaskInput,
  type OrchDeliveryBehavior,
  type OrchDispatchRecord,
  type OrchFailurePolicy,
  type OrchGateApproverPolicy,
  type OrchGateRecord,
  type OrchIsolation,
  type OrchMailRecord,
  type OrchRunRecord,
  type OrchRunSnapshot,
  type OrchRunStatus,
  type OrchRunSummary,
  type OrchRunTimelineCardData,
  type OrchTaskEvidenceCheck,
  type OrchTaskRecord,
} from "../shared/contracts.js";
import { collectTargetMentions, parseDirectFanoutPrompt } from "../shared/mentions.js";
import { formatOneLinePreview } from "../shared/subagent-preview.js";
import { detectDagCycle, hasPathScopeOverlap, reconcileDagTaskStates } from "./dag-graph.js";
import {
  evaluateReadOnlyWorkerPermission,
  resolveChildModeWithinCeiling,
  type AvailableProviderMode,
} from "./mode-ceiling.js";
import {
  COORDINATOR_ORCHESTRATION_INSTRUCTIONS,
  WORKER_ORCHESTRATION_INSTRUCTIONS,
  buildWorkerDispatchPrompt,
} from "./prompts.js";
import { IdempotentReceiptLedger, withReceiptNext } from "./receipts.js";
import { createOpaqueId, OrchestrationStore } from "./store.js";
import { buildCoordinatorTools, buildWorkerTools } from "./tools.js";

type PaseoApi = PluginHookContext["paseo"];
type PaseoAgentPermissionResponse = PluginHookEvents["agent.permission.after"]["resolution"];

const PREFERRED_PROVIDERS = [
  "codex",
  "claude",
  "antigravity",
  "opencode",
  "copilot",
  "pi",
  "omp",
] as const;

const ASK_SHORT_WAIT_MS = 15_000;

function slugifyToken(raw: string): string {
  return (
    raw
      .trim()
      .toLowerCase()
      .replace(/\s+/gu, "-")
      .replace(/[^a-z0-9._\p{L}\p{N}-]/gu, "") || raw.trim()
  );
}

function truncateTitle(text: string, maxLen = 58): string {
  const clean = text.replace(/\s+/gu, " ").trim();
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, maxLen - 1).trimEnd()}…`;
}

export interface ResolvedExecutionTarget {
  readonly providerModel: string;
  readonly profileName: string | null;
  readonly modeId: string | undefined;
  readonly thinkingOptionId: string | undefined;
  readonly systemPrompt: string | undefined;
  readonly options: Record<string, unknown> | undefined;
}

export interface OrchestrationEngine {
  handleAgentOpenBefore(
    request: PluginHookRequests["agent.open.before"],
  ): Promise<PluginHookRequests["agent.open.before"] | undefined>;
  handleAgentPromptBefore(
    request: { agentId: string; text: string; clientMessageId?: string },
    paseo: PaseoApi,
  ): Promise<{ agentId: string; text: string; clientMessageId?: string } | undefined>;
  handleAgentPermissionBefore(
    event: PluginHookEvents["agent.permission.before"],
    paseo: PaseoApi,
  ): Promise<void>;
  handleAgentPermissionAfter(
    event: PluginHookEvents["agent.permission.after"],
    paseo: PaseoApi,
  ): Promise<void>;
  handleAgentTurnAfter(event: PluginHookEvents["agent.turn.after"], paseo: PaseoApi): Promise<void>;
  handleAgentArchiveAfter(
    event: PluginHookEvents["agent.archive.after"],
    paseo: PaseoApi,
  ): Promise<void>;

  listRuns(filter?: {
    workspaceId?: string;
    coordinatorAgentId?: string;
    includeArchived?: boolean;
  }): Promise<OrchRunSummary[]>;
  getRunSnapshot(runId: string): Promise<OrchRunSnapshot | null>;

  createRun(
    paseo: PaseoApi,
    input: {
      clientRequestId?: string;
      title: string;
      workspaceId?: string | null;
      cwd?: string;
      coordinatorAgentId?: string | null;
      maxConcurrency?: number;
      failurePolicy?: OrchFailurePolicy;
      defaultIsolation?: OrchIsolation;
      autoStart?: boolean;
      tasks: readonly CreateTaskInput[];
      gates?: readonly CreateGateInput[];
    },
  ): Promise<{ snapshot: OrchRunSnapshot; next: string }>;

  delegateTargets(
    paseo: PaseoApi,
    input: {
      clientRequestId?: string;
      title?: string;
      prompt: string;
      workspaceId?: string | null;
      cwd?: string;
      coordinatorAgentId?: string | null;
      targets: readonly {
        label?: string;
        provider?: string;
        profileName?: string;
        isolation?: OrchIsolation;
        readOnly?: boolean;
      }[];
      reviewTarget?: {
        provider?: string;
        profileName?: string;
        requireHumanGateFirst?: boolean;
      };
    },
  ): Promise<{ snapshot: OrchRunSnapshot; next: string }>;

  controlRun(
    paseo: PaseoApi,
    input: {
      clientRequestId?: string;
      runId: string;
      action: "start" | "pause" | "resume" | "cancel" | "archive";
    },
  ): Promise<{ snapshot: OrchRunSnapshot; next: string }>;

  mutateTasks(
    paseo: PaseoApi,
    input:
      | {
          action: "add";
          clientRequestId?: string;
          runId: string;
          tasks: readonly CreateTaskInput[];
          gates?: readonly CreateGateInput[];
        }
      | {
          action: "retry";
          clientRequestId?: string;
          runId: string;
          taskIdOrSlug: string;
          instruction?: string;
        }
      | {
          action: "redispatch";
          clientRequestId?: string;
          runId: string;
          taskIdOrSlug: string;
          provider?: string;
          isolation?: OrchIsolation;
          instruction?: string;
        }
      | {
          action: "skip";
          clientRequestId?: string;
          runId: string;
          taskIdOrSlug: string;
          unblockDownstream?: boolean;
        },
  ): Promise<{ snapshot: OrchRunSnapshot; next: string }>;

  decideGate(
    paseo: PaseoApi,
    input: {
      clientRequestId?: string;
      runId: string;
      gateId: string;
      decision: "approve" | "reject";
      note?: string;
      callerRole: "human" | "coordinator";
    },
  ): Promise<{ snapshot: OrchRunSnapshot; next: string }>;

  reportWorkerTask(
    paseo: PaseoApi,
    input: {
      callerAgentId: string;
      outcome: "progress" | "completed" | "blocked" | "failed";
      summary: string;
      headSha?: string;
      checks?: readonly OrchTaskEvidenceCheck[];
    },
  ): Promise<{ snapshot: OrchRunSnapshot; next: string }>;

  requestWorkerGate(
    paseo: PaseoApi,
    input: {
      callerAgentId: string;
      title: string;
      question: string;
      options?: readonly string[];
      approverPolicy?: OrchGateApproverPolicy;
    },
  ): Promise<{ gate: OrchGateRecord; snapshot: OrchRunSnapshot; next: string }>;

  askWorkerMail(
    paseo: PaseoApi,
    input: {
      callerAgentId: string;
      question: string;
      waitMs?: number;
      signal?: AbortSignal;
    },
  ): Promise<{
    status: "answered" | "suspended_awaiting_reply";
    askMail: OrchMailRecord;
    replyBody: string | null;
    next: string;
  }>;

  sendMail(
    paseo: PaseoApi,
    input: {
      clientRequestId?: string;
      runId: string;
      from: string;
      to: string;
      subject?: string;
      body: string;
      behavior?: OrchDeliveryBehavior;
      kind?: "directive" | "escalation";
    },
  ): Promise<{ mail: OrchMailRecord; snapshot: OrchRunSnapshot; next: string }>;

  replyMail(
    paseo: PaseoApi,
    input: {
      clientRequestId?: string;
      runId: string;
      from: string;
      askMailId: string;
      body: string;
    },
  ): Promise<{ mail: OrchMailRecord; snapshot: OrchRunSnapshot; next: string }>;

  subscribeUpdates(listener: (runId: string) => void): () => void;
  dispose(): void;
}

function assertCurrentWorker(dispatches: readonly OrchDispatchRecord[], id: string) {
  if (!dispatches.some((d) => d.id === id && d.status === "running"))
    throw new Error("Dispatch no longer active.");
}

function upstreamSummaries(
  task: OrchTaskRecord,
  state: Pick<OrchRunSnapshot, "tasks" | "dispatches">,
) {
  return task.dependsOn
    .map((depId) => {
      const upTask = state.tasks.find((item) => item.id === depId);
      if (!upTask) return null;
      const upDisp = state.dispatches.find((d) => d.id === upTask.activeDispatchId);
      return {
        slug: upTask.slug,
        title: upTask.title,
        summary: upTask.latestSummary ?? "Completed",
        branch: upDisp?.worktreeBranch ?? null,
      };
    })
    .filter((item): item is NonNullable<typeof item> => item !== null);
}

function buildDagRecords(
  input: { tasks: readonly CreateTaskInput[]; gates?: readonly CreateGateInput[] },
  runId: string,
  defaultIsolation: OrchIsolation,
  nowIso: string,
  existingTasks: OrchTaskRecord[] = [],
  existingGates: OrchGateRecord[] = [],
) {
  // Map task slugs to opaque IDs so callers can reference dependencies by human-readable slug!
  const slugToTaskId = new Map(existingTasks.map((t) => [t.slug, t.id]));
  for (const taskIn of input.tasks) {
    const slug = slugifyToken(taskIn.slug);
    if (slugToTaskId.has(slug)) {
      throw new Error(`Duplicate task slug "${slug}" in Run creation request.`);
    }
    slugToTaskId.set(slug, createOpaqueId("tsk"));
  }

  const gateSlugToId = new Map(existingGates.map((g) => [g.slug, g.id]));
  const gates: OrchGateRecord[] = (input.gates ?? []).map((gateIn) => {
    const slug = slugifyToken(gateIn.slug);
    if (gateSlugToId.has(slug)) throw new Error("Duplicate gate slug: " + slug);
    if (
      gateIn.taskSlug &&
      !input.tasks.some((t) => slugifyToken(t.slug) === slugifyToken(gateIn.taskSlug!))
    )
      throw new Error("Unknown gate task: " + gateIn.taskSlug);
    const gateId = createOpaqueId("gat");
    gateSlugToId.set(slug, gateId);
    const boundTaskId = gateIn.taskSlug
      ? (slugToTaskId.get(slugifyToken(gateIn.taskSlug)) ?? null)
      : null;
    return {
      id: gateId,
      runId,
      slug,
      taskId: boundTaskId,
      title: gateIn.title.trim(),
      question: gateIn.question.trim(),
      options:
        gateIn.options && gateIn.options.length > 0 ? [...gateIn.options] : ["approve", "reject"],
      approverPolicy: gateIn.approverPolicy ?? "human_only",
      status: "pending",
      origin: { kind: "declarative" },
      decidedBy: null,
      decisionNote: null,
      createdAt: nowIso,
      decidedAt: null,
    };
  });

  const rawTasks: OrchTaskRecord[] = input.tasks.map((taskIn) => {
    const slug = slugifyToken(taskIn.slug);
    const id = slugToTaskId.get(slug)!;
    const dependsOn = (taskIn.dependsOn ?? []).map((depRef) => {
      const resolved = slugToTaskId.get(slugifyToken(depRef));
      if (!resolved) {
        throw new Error(`Task "${slug}" depends on unknown task slug "${depRef}".`);
      }
      return resolved;
    });
    const gatedBy = (taskIn.gatedBy ?? []).map((gateRef) => {
      const gateId = gateSlugToId.get(slugifyToken(gateRef));
      if (!gateId) throw new Error("Unknown gate: " + gateRef);
      return gateId;
    });

    return {
      id,
      slug,
      title: taskIn.title.trim(),
      prompt: taskIn.prompt.trim(),
      provider: taskIn.provider?.trim() || null,
      profileName: taskIn.profileName?.trim() || null,
      modeId: taskIn.modeId?.trim() || null,
      thinkingOptionId: taskIn.thinkingOptionId?.trim() || null,
      isolation: taskIn.isolation ?? (taskIn.readOnly ? "local" : defaultIsolation),
      readOnly: taskIn.readOnly === true,
      dependsOn,
      gatedBy,
      paths: (taskIn.paths ?? []).map((p) => p.trim()).filter(Boolean),
      status: "pending",
      blockReason: null,
      blockedByTaskIds: [],
      attemptsUsed: 0,
      maxAttempts: taskIn.maxAttempts ?? 1,
      activeDispatchId: null,
      latestSummary: null,
      latestError: null,
      headSha: null,
      checks: [],
      createdAt: nowIso,
      updatedAt: nowIso,
      startedAt: null,
      completedAt: null,
    };
  });

  const cycle = detectDagCycle([...existingTasks, ...rawTasks]);
  if (cycle) {
    const idToSlug = new Map(rawTasks.map((t) => [t.id, t.slug]));
    const prettyCycle = cycle.map((id) => idToSlug.get(id) ?? id).join(" -> ");
    throw new Error(
      `orch_dag_cycle_detected: Task dependency graph contains a cycle (${prettyCycle}).`,
    );
  }

  return { rawTasks, gates };
}

export function createOrchestrationEngine(options: {
  store: OrchestrationStore;
  notifications?: PluginNotifications;
  reportError?: (error: unknown) => void;
  askShortWaitMs?: number;
}): OrchestrationEngine {
  const {
    store,
    notifications,
    reportError = (err) => console.error("[multi-agent-orchestration]", err),
    askShortWaitMs = ASK_SHORT_WAIT_MS,
  } = options;

  const receipts = new IdempotentReceiptLedger();
  const cardWrites = new Map<string, Promise<void>>();
  const listeners = new Set<(runId: string) => void>();
  // In-memory map of pending `orch_mail_ask` waiters keyed by `askMailId`
  const pendingAskWaiters = new Map<string, (replyBody: string) => void>();
  // Fast lookup from worker `agentId` -> `{ runId, taskId, dispatchId, readOnly }`
  const activeWorkerAgents = new Map<
    string,
    { runId: string; taskId: string; dispatchId: string; readOnly: boolean }
  >();
  // Continuation instructions queued for retry/redispatch keyed by `${runId}:${taskId}`
  const taskContinuations = new Map<string, string>();
  let disposed = false;

  let coordinatorToolsCache: AgentToolDefinition[] | null = null;
  let workerToolsCache: AgentToolDefinition[] | null = null;

  function emitRunUpdate(runId: string): void {
    for (const listener of listeners) {
      try {
        listener(runId);
      } catch (error) {
        reportError(error);
      }
    }
  }

  function cardActions(
    gate: OrchGateRecord | undefined,
    pendingAskMail: OrchMailRecord | undefined,
  ) {
    return {
      pendingGate: gate
        ? {
            gateId: gate.id,
            title: gate.title,
            question: gate.question,
            approverPolicy: gate.approverPolicy,
            isPermissionEscalation: gate.origin.kind === "permission_escalation",
          }
        : null,
      pendingAsk:
        pendingAskMail && pendingAskMail.deliveryState !== "answered"
          ? {
              mailId: pendingAskMail.id,
              question: formatOneLinePreview(pendingAskMail.body, 180) ?? pendingAskMail.body,
            }
          : null,
    };
  }

  function buildTimelineCardPayload(snapshot: OrchRunSnapshot): OrchRunTimelineCardData {
    const dispatchById = new Map(snapshot.dispatches.map((d) => [d.id, d]));
    const pendingGateByTaskId = new Map<string, OrchGateRecord>();
    for (const gate of snapshot.gates) {
      if (gate.status === "pending" && gate.taskId) {
        pendingGateByTaskId.set(gate.taskId, gate);
      }
    }
    const mailById = new Map(snapshot.mail.map((m) => [m.id, m]));

    return {
      runId: snapshot.run.id,
      title: snapshot.run.title,
      status: snapshot.run.status,
      revision: snapshot.revision,
      rootWorkspaceId: snapshot.run.rootWorkspaceId,
      startedAt: snapshot.run.createdAt,
      completedAt: snapshot.run.completedAt,
      tasks: snapshot.tasks.map((task) => {
        const dispatch = task.activeDispatchId
          ? dispatchById.get(task.activeDispatchId)
          : undefined;
        const gate =
          pendingGateByTaskId.get(task.id) ??
          snapshot.gates.find((g) => g.status === "pending" && task.gatedBy.includes(g.id));
        const pendingAskMail = dispatch?.pendingAskMailId
          ? mailById.get(dispatch.pendingAskMailId)
          : undefined;

        return {
          taskId: task.id,
          slug: task.slug,
          title: task.title,
          status: task.status,
          blockReason: task.blockReason,
          provider: dispatch?.provider ?? task.provider,
          profileName: task.profileName,
          isolation: task.isolation,
          readOnly: task.readOnly,
          dependsOn: task.dependsOn,
          agentId: dispatch?.agentId ?? null,
          workspaceId: dispatch?.workspaceId ?? null,
          worktreeBranch: dispatch?.worktreeBranch ?? null,
          summary: formatOneLinePreview(task.latestSummary ?? dispatch?.summary),
          error: formatOneLinePreview(task.latestError ?? dispatch?.error),
          startedAt: task.startedAt,
          completedAt: task.completedAt,
          ...cardActions(gate, pendingAskMail),
        };
      }),
    };
  }

  async function publishCoordinatorTimelineCard(
    paseo: PaseoApi,
    snapshot: OrchRunSnapshot,
  ): Promise<void> {
    const coordinatorId = snapshot.run.coordinatorAgentId;
    if (!coordinatorId) return;
    const next = (cardWrites.get(snapshot.run.id) ?? Promise.resolve())
      .then(async () => {
        await paseo.agents.ref(coordinatorId).timeline.append({
          type: "plugin",
          id: `orch-run-${snapshot.run.id}`,
          kind: "orch-run-card",
          version: 1,
          data: buildTimelineCardPayload(snapshot),
        });
        return;
      })
      .catch(reportError);
    cardWrites.set(snapshot.run.id, next);
    await next;
    if (cardWrites.get(snapshot.run.id) === next) cardWrites.delete(snapshot.run.id);
  }

  async function resolveProfile(
    paseo: PaseoApi,
    input: { provider?: string | null; profileName?: string | null },
  ) {
    let providerInput = input.provider?.trim() || "";
    let profileName: string | null = input.profileName?.trim() || null;
    let modeFromProfile: string | undefined;
    let thinkingFromProfile: string | undefined;
    let systemPrompt: string | undefined;
    let optionsFromProfile: Record<string, unknown> | undefined;

    if (profileName) {
      const { config } = await paseo.config.get();
      const profiles = config.agentProfiles ?? [];
      const slug = slugifyToken(profileName);
      const matches = profiles.filter((p) => slugifyToken(p.name) === slug);
      const matched =
        profiles.find((p) => p.id === profileName) ??
        (matches.length === 1 ? matches[0] : undefined);
      if (!matched) throw new Error("Unknown or ambiguous agent profile: " + profileName);
      profileName = matched.name;
      if (providerInput && providerInput.split("/")[0] !== matched.provider)
        throw new Error("Provider conflicts with agent profile.");
      if (!providerInput)
        providerInput = matched.model ? matched.provider + "/" + matched.model : matched.provider;
      modeFromProfile = matched.modeId;
      thinkingFromProfile = matched.thinkingOptionId;
      systemPrompt = matched.systemPrompt;
      optionsFromProfile = matched.options;
    }

    return {
      providerInput,
      profileName,
      modeFromProfile,
      thinkingFromProfile,
      systemPrompt,
      optionsFromProfile,
    };
  }

  async function resolveExecutionTarget(
    paseo: PaseoApi,
    input: {
      provider?: string | null;
      profileName?: string | null;
      requestedModeId?: string | null;
      requestedThinkingOptionId?: string | null;
      readOnly: boolean;
      parentModeId?: string | null;
      cwd?: string;
    },
  ): Promise<ResolvedExecutionTarget> {
    const {
      providerInput,
      profileName,
      modeFromProfile,
      thinkingFromProfile,
      systemPrompt,
      optionsFromProfile,
    } = await resolveProfile(paseo, input);
    let providerId = "";
    let modelId = "";

    if (providerInput.includes("/")) {
      const slash = providerInput.indexOf("/");
      providerId = providerInput.slice(0, slash).trim();
      modelId = providerInput.slice(slash + 1).trim();
    } else if (providerInput) {
      providerId = providerInput;
    }

    if (!providerId) {
      const available = await paseo.providers.listAvailable();
      const ready = available.providers.filter((p) => p.available).map((p) => p.provider);
      providerId =
        PREFERRED_PROVIDERS.find((candidate) => ready.includes(candidate)) ?? ready[0] ?? "";
      if (!providerId) {
        throw new Error("No available coding agent provider found on this host.");
      }
    }

    if (!modelId) {
      const modelResult = await paseo.providers.listModels(
        providerId,
        input.cwd ? { cwd: input.cwd } : undefined,
      );
      const selectable = (modelResult.models ?? []).filter((m) => m.isSelectable !== false);
      const chosen = selectable.find((m) => m.isDefault) ?? selectable[0];
      if (!chosen) {
        throw new Error(`No selectable model found for provider "${providerId}".`);
      }
      modelId = chosen.id;
    }

    const modeRes = await paseo.providers.listModes(
      providerId,
      input.cwd ? { cwd: input.cwd } : undefined,
    );
    const availableModes: AvailableProviderMode[] = [...(modeRes.modes ?? [])];
    // Codex still supports this sandbox preset although it is hidden from its mode picker.
    if (providerId === "codex") availableModes.push({ id: "read-only" });
    const modeId = resolveChildModeWithinCeiling({
      parentModeId: input.parentModeId,
      requestedModeId: input.requestedModeId ?? (input.readOnly ? undefined : modeFromProfile),
      readOnly: input.readOnly,
      availableModes,
    });

    return {
      providerModel: `${providerId}/${modelId}`,
      profileName,
      modeId,
      thinkingOptionId: input.requestedThinkingOptionId?.trim() || thinkingFromProfile,
      systemPrompt,
      options: input.readOnly ? undefined : optionsFromProfile,
    };
  }

  function deriveOverallRunStatus(
    currentStatus: OrchRunStatus,
    failurePolicy: OrchFailurePolicy,
    tasks: readonly OrchTaskRecord[],
  ): { status: OrchRunStatus; completedAt: string | null } {
    if (currentStatus === "draft" || currentStatus === "paused" || currentStatus === "canceled") {
      return { status: currentStatus, completedAt: null };
    }

    const nowIso = new Date().toISOString();
    const anyFailed = tasks.some((t) => t.status === "failed" || t.status === "canceled");
    const anyActiveOrRunnable = tasks.some(
      (t) =>
        t.status === "ready" ||
        t.status === "dispatched" ||
        t.status === "pending" ||
        (t.status === "blocked" && t.blockReason !== "upstream_failed"),
    );

    if (anyFailed && failurePolicy === "fail_fast") {
      return { status: "failed", completedAt: nowIso };
    }
    if (!anyActiveOrRunnable) {
      if (anyFailed) return { status: "failed", completedAt: nowIso };
      return { status: "completed", completedAt: nowIso };
    }
    return { status: "running", completedAt: null };
  }

  async function scheduleReadyTasks(paseo: PaseoApi, runId: string): Promise<OrchRunSnapshot> {
    if (disposed) {
      const existing = await store.getSnapshot(runId);
      if (!existing) throw new Error(`Run not found: ${runId}`);
      return existing;
    }

    let parentModeId: string | null = null;
    const preSnap = await store.getSnapshot(runId);
    if (!preSnap) throw new Error(`Run not found: ${runId}`);

    if (preSnap.run.coordinatorAgentId) {
      try {
        const refreshed = await paseo.agents.ref(preSnap.run.coordinatorAgentId).refresh();
        parentModeId = refreshed?.agent?.currentModeId ?? null;
      } catch {
        parentModeId = null;
      }
    }

    // Reserve ready tasks into `provisioning` dispatches inside one atomic store transaction.
    const toSpawn: Array<{
      task: OrchTaskRecord;
      dispatch: OrchDispatchRecord;
      upstreamContext: Array<{
        slug: string;
        title: string;
        summary: string;
        branch?: string | null;
      }>;
    }> = [];

    let snapshot = await store.mutateRun(runId, (state) => {
      const nowIso = new Date().toISOString();
      let tasks = reconcileDagTaskStates({
        tasks: state.tasks,
        gates: state.gates,
        nowIso,
      });
      const dispatches = [...state.dispatches];

      if (
        state.run.status === "running" &&
        !(state.run.failurePolicy === "fail_fast" && tasks.some((t) => t.status === "failed"))
      ) {
        const holdsSlot = (t: OrchTaskRecord) =>
          t.status === "dispatched" || t.blockReason === "worker_blocked";
        let activeCount = tasks.filter(holdsSlot).length;
        const activeDispatchedPaths: string[][] = tasks.filter(holdsSlot).map((t) => t.paths);

        tasks = tasks.map((task) => {
          if (task.status !== "ready" || activeCount >= state.run.maxConcurrency) {
            return task;
          }
          const overlapsClaimed = activeDispatchedPaths.some((paths) =>
            hasPathScopeOverlap(paths, task.paths),
          );
          if (overlapsClaimed) {
            return {
              ...task,
              status: "blocked",
              blockReason: "path_conflict",
              updatedAt: nowIso,
            };
          }

          activeCount += 1;
          activeDispatchedPaths.push(task.paths);
          const attempt = task.attemptsUsed + 1;
          const dispatchId = createOpaqueId("dsp");
          const dispatch: OrchDispatchRecord = {
            id: dispatchId,
            runId: state.run.id,
            taskId: task.id,
            attempt,
            agentId: null,
            workspaceId: null,
            worktreeBranch: null,
            cwd: state.run.cwd,
            provider: task.provider ?? "auto",
            modeId: task.modeId,
            readOnly: task.readOnly,
            status: "provisioning",
            reportedOutcome: null,
            summary: null,
            error: null,
            pendingAskMailId: null,
            pendingPermissionId: null,
            startedAt: nowIso,
            updatedAt: nowIso,
            completedAt: null,
          };
          dispatches.push(dispatch);

          const upstreamContext = upstreamSummaries(task, state);
          const updatedTask: OrchTaskRecord = {
            ...task,
            status: "dispatched",
            blockReason: null,
            blockedByTaskIds: [],
            attemptsUsed: attempt,
            activeDispatchId: dispatchId,
            startedAt: task.startedAt ?? nowIso,
            updatedAt: nowIso,
          };
          toSpawn.push({ task: updatedTask, dispatch, upstreamContext });
          return updatedTask;
        });
      }

      const overall = deriveOverallRunStatus(state.run.status, state.run.failurePolicy, tasks);
      return {
        state: {
          run: {
            ...state.run,
            status: overall.status,
            completedAt: overall.completedAt ?? state.run.completedAt,
            updatedAt: nowIso,
          },
          tasks,
          dispatches,
          gates: state.gates,
        },
      };
    });

    emitRunUpdate(runId);
    void publishCoordinatorTimelineCard(paseo, snapshot);

    let provisioningFailed = false;
    // Provision workspaces & spawn Paseo worker agents concurrently for all claimed dispatches.
    await Promise.all(
      toSpawn.map(async ({ task, dispatch, upstreamContext }) => {
        try {
          const target = await resolveExecutionTarget(paseo, {
            provider: task.provider,
            profileName: task.profileName,
            requestedModeId: task.modeId,
            requestedThinkingOptionId: task.thinkingOptionId,
            readOnly: task.readOnly,
            parentModeId,
            cwd: snapshot.run.cwd,
          });

          const branchSlug = `orch/${slugifyToken(task.slug)}-${dispatch.id.slice(-4)}`;
          const continuation = taskContinuations.get(`${runId}:${task.id}`);
          taskContinuations.delete(`${runId}:${task.id}`);

          let spawnedWorkspaceId: string | null = snapshot.run.rootWorkspaceId;
          let spawnedCwd = snapshot.run.cwd;
          let worktreeBranch: string | null = null;

          if (task.isolation === "worktree") {
            if (!snapshot.run.cwd)
              throw new Error("Worktree dispatch requires a project directory.");
            const wtWorkspace = await paseo.workspaces.create({
              title: truncateTitle(`[Orch] ${task.title}`, 48),
              source: {
                kind: "worktree",
                cwd: snapshot.run.cwd,
                action: "branch-off",
                branchName: branchSlug,
              },
            });
            spawnedWorkspaceId = wtWorkspace.id;
            spawnedCwd = wtWorkspace.directory ?? snapshot.run.cwd;
            worktreeBranch = branchSlug;
          }

          const workerPrompt = buildWorkerDispatchPrompt({
            runId,
            runTitle: snapshot.run.title,
            taskId: task.id,
            taskSlug: task.slug,
            taskTitle: task.title,
            dispatchId: dispatch.id,
            isolation: worktreeBranch ? "worktree" : "local",
            worktreeBranch,
            readOnly: task.readOnly,
            upstreamContext,
            taskPrompt: task.prompt,
            continuationInstruction: continuation,
          });

          const labels: Record<string, string> = {
            [ORCH_LABELS.runId]: runId,
            [ORCH_LABELS.taskId]: task.id,
            [ORCH_LABELS.dispatchId]: dispatch.id,
            [ORCH_LABELS.role]: "worker",
            ...(task.readOnly ? { [ORCH_LABELS.readOnly]: "true" } : {}),
          };

          const agentConfig = {
            provider: target.providerModel,
            ...(target.modeId ? { modeId: target.modeId } : {}),
            ...(target.thinkingOptionId ? { thinkingOptionId: target.thinkingOptionId } : {}),
            ...(target.systemPrompt ? { systemPrompt: target.systemPrompt } : {}),
            ...(target.options ? { options: target.options } : {}),
          };

          const launch = {
            config: agentConfig,
            ...(snapshot.run.coordinatorAgentId ? { parent: snapshot.run.coordinatorAgentId } : {}),
            title: truncateTitle("[" + task.slug + "] " + task.title),
            labels,
            metadata: {
              "orchestration.dispatch": {
                runId,
                taskId: task.id,
                dispatchId: dispatch.id,
                readOnly: task.readOnly,
              },
            },
          };
          const createdAgent = spawnedWorkspaceId
            ? await paseo.workspaces.ref(spawnedWorkspaceId).agents.create(launch)
            : await paseo.agents.create({ ...launch, cwd: spawnedCwd });

          activeWorkerAgents.set(createdAgent.id, {
            runId,
            taskId: task.id,
            dispatchId: dispatch.id,
            readOnly: task.readOnly,
          });

          snapshot = await store.mutateRun(runId, (state) => {
            if (!state.dispatches.some((d) => d.id === dispatch.id && d.status === "provisioning"))
              return { state };
            const nowIso = new Date().toISOString();
            return {
              state: {
                run: { ...state.run, updatedAt: nowIso },
                tasks: state.tasks.map((t) =>
                  t.id === task.id
                    ? { ...t, provider: target.providerModel, updatedAt: nowIso }
                    : t,
                ),
                dispatches: state.dispatches.map((d) =>
                  d.id === dispatch.id
                    ? {
                        ...d,
                        agentId: createdAgent.id,
                        workspaceId: createdAgent.workspaceId ?? spawnedWorkspaceId,
                        worktreeBranch,
                        cwd: spawnedCwd,
                        provider: target.providerModel,
                        modeId: target.modeId ?? null,
                        status: "running",
                        updatedAt: nowIso,
                      }
                    : d,
                ),
                gates: state.gates,
              },
            };
          });
          if (!snapshot.dispatches.some((d) => d.id === dispatch.id && d.status === "running")) {
            activeWorkerAgents.delete(createdAgent.id);
            await createdAgent.archive().catch(reportError);
            return;
          }
          emitRunUpdate(runId);
          void publishCoordinatorTimelineCard(paseo, snapshot);
          // Bind the worker before starting its first turn, including fast tool-only turns.
          await createdAgent.send(workerPrompt, { activeTurnBehavior: "queue" });
        } catch (spawnError) {
          provisioningFailed = true;
          const message = spawnError instanceof Error ? spawnError.message : String(spawnError);
          snapshot = await store.mutateRun(runId, (state) => {
            const nowIso = new Date().toISOString();
            if (
              !state.dispatches.some(
                (d) =>
                  d.id === dispatch.id && (d.status === "provisioning" || d.status === "running"),
              )
            )
              return { state };
            const tasks = reconcileDagTaskStates({
              tasks: state.tasks.map((t) =>
                t.activeDispatchId === dispatch.id
                  ? {
                      ...t,
                      status:
                        t.attemptsUsed < t.maxAttempts ? ("ready" as const) : ("failed" as const),
                      latestError: message,
                      completedAt: t.attemptsUsed < t.maxAttempts ? null : nowIso,
                      updatedAt: nowIso,
                    }
                  : t,
              ),
              gates: state.gates,
              nowIso,
            });
            const overall = deriveOverallRunStatus(
              state.run.status,
              state.run.failurePolicy,
              tasks,
            );
            return {
              state: {
                run: {
                  ...state.run,
                  status: overall.status,
                  completedAt: overall.completedAt ?? state.run.completedAt,
                  updatedAt: nowIso,
                },
                tasks,
                dispatches: state.dispatches.map((d) =>
                  d.id === dispatch.id
                    ? {
                        ...d,
                        status: "failed",
                        error: message,
                        completedAt: nowIso,
                        updatedAt: nowIso,
                      }
                    : d,
                ),
                gates: state.gates,
              },
            };
          });
          emitRunUpdate(runId);
          void publishCoordinatorTimelineCard(paseo, snapshot);
        }
      }),
    );

    const latest = (await store.getSnapshot(runId)) ?? snapshot;
    if (
      provisioningFailed &&
      latest.run.status === "running" &&
      latest.tasks.some((t) => t.status === "ready")
    ) {
      return scheduleReadyTasks(paseo, runId);
    }
    return latest;
  }

  async function deliverPromptThroughAuthoritativeQueue(
    paseo: PaseoApi,
    targetAgentId: string,
    text: string,
    behavior: OrchDeliveryBehavior,
  ): Promise<void> {
    await paseo.agents.ref(targetAgentId).send(text, { activeTurnBehavior: behavior });
  }

  function formatStatusNextGuidance(snapshot: OrchRunSnapshot): string {
    if (snapshot.run.status === "completed") {
      return "All DAG tasks completed. Review outputs and summarize or merge the worktree branches.";
    }
    if (snapshot.run.status === "failed") {
      return "Run has failed tasks. Inspect errors and call orch_task_mutate with retry, redispatch, or skip.";
    }
    const pendingHumanGates = snapshot.gates.filter(
      (g) => g.status === "pending" && g.approverPolicy === "human_only",
    );
    if (pendingHumanGates.length > 0) {
      return `Waiting on ${pendingHumanGates.length} human-only Decision Gate(s) (${pendingHumanGates.map((g) => g.title).join(", ")}). End your turn until approved.`;
    }
    const pendingCoordGates = snapshot.gates.filter(
      (g) => g.status === "pending" && g.approverPolicy === "coordinator_or_human",
    );
    if (pendingCoordGates.length > 0) {
      return `Decision Gate "${pendingCoordGates[0]!.title}" (${pendingCoordGates[0]!.id}) awaits approval via orch_gate_decide.`;
    }
    const activeCount = snapshot.tasks.filter((t) => t.status === "dispatched").length;
    if (activeCount > 0) {
      return `${activeCount} worker(s) running. Do NOT poll — finish your turn and wait for Run Mail completion delivery.`;
    }
    return "Call orch_run_control(action='start') to begin dispatching ready tasks.";
  }

  async function resolveWorkerContext(callerAgentId: string) {
    const cached = activeWorkerAgents.get(callerAgentId);
    if (cached) {
      const snapshot = await store.getSnapshot(cached.runId);
      const dispatch = snapshot?.dispatches.find((d) => d.id === cached.dispatchId);
      if (snapshot && dispatch?.status === "running") return { snapshot, dispatch };
    }
    const found = await store.findDispatchByAgentId(callerAgentId);
    if (!found || found.dispatch.status !== "running") {
      throw new Error("Calling agent is not bound to an active orchestration Dispatch.");
    }
    activeWorkerAgents.set(callerAgentId, {
      runId: found.snapshot.run.id,
      taskId: found.dispatch.taskId,
      dispatchId: found.dispatch.id,
      readOnly: found.dispatch.readOnly,
    });
    return found;
  }

  const engine: OrchestrationEngine = {
    async handleAgentOpenBefore(request) {
      if (request.purpose === "history" || request.background) {
        return undefined;
      }

      const isDispatchedWorker =
        Boolean(request.labels[ORCH_LABELS.dispatchId]) ||
        request.labels[ORCH_LABELS.role] === "worker";

      if (isDispatchedWorker) {
        workerToolsCache ??= buildWorkerTools(engine);
        return {
          ...request,
          appendSystemPrompt: [
            ...(request.appendSystemPrompt ?? []),
            WORKER_ORCHESTRATION_INSTRUCTIONS,
          ],
          tools: [...request.tools, ...workerToolsCache],
        };
      }

      coordinatorToolsCache ??= buildCoordinatorTools(engine);
      return {
        ...request,
        appendSystemPrompt: [
          ...(request.appendSystemPrompt ?? []),
          COORDINATOR_ORCHESTRATION_INSTRUCTIONS,
        ],
        tools: [...request.tools, ...coordinatorToolsCache],
      };
    },

    async handleAgentPromptBefore(request, paseo) {
      const rawText = request.text;
      if (
        !rawText.trim() ||
        activeWorkerAgents.has(request.agentId) ||
        rawText.startsWith("<paseo-orch-mail")
      )
        return undefined;

      // 1. Direct deterministic parallel fan-out (`/fanout ...` or `>> ...`)
      const directFanout = parseDirectFanoutPrompt(rawText);
      if (directFanout) {
        const context = await paseo.agents.ref(request.agentId).refresh();
        if (!context) throw new Error("Coordinator workspace is unavailable.");
        const { workspaceId, cwd } = context.agent;
        const delegated = await engine.delegateTargets(paseo, {
          clientRequestId: request.clientMessageId
            ? `fanout-${request.agentId}-${request.clientMessageId}`
            : undefined,
          title: truncateTitle(`Fan-out · ${directFanout.taskBody}`, 54),
          prompt: directFanout.taskBody,
          workspaceId,
          cwd,
          coordinatorAgentId: request.agentId,
          targets: directFanout.targets.map((mention) => ({
            label: mention.target,
            profileName: mention.kind === "profile" ? mention.target : undefined,
            provider: mention.kind === "model" ? mention.target : undefined,
            isolation: mention.modifier === "worktree" ? "worktree" : undefined,
            readOnly: mention.modifier === "readonly",
          })),
        });

        const targetSummary = delegated.snapshot.tasks
          .map((t) => `${t.slug} (${t.status}, ${t.isolation})`)
          .join(", ");

        return {
          ...request,
          text: `${rawText}\n\n<orchestration_direct_fanout run_id="${delegated.snapshot.run.id}">\nPaseo already processed Run "${delegated.snapshot.run.id}" with ${delegated.snapshot.tasks.length} parallel worker(s): ${targetSummary}.\nDo NOT duplicate or re-spawn these tasks. Acknowledge the launch briefly and wait for Run Mail completion notifications.\n</orchestration_direct_fanout>`,
        };
      }

      // 2. Inline target mentions inside natural-language prompt (`profile:...`, `model:...`, `agent:...`)
      const mentions = collectTargetMentions(rawText);
      if (mentions.length === 0) return undefined;

      const resolvedLines: string[] = [];
      for (const mention of mentions) {
        if (mention.kind === "agent") {
          resolvedLines.push(
            `- ${mention.source} → existing live agent ID "${mention.target}" (use send/mail to follow up)`,
          );
          continue;
        }
        try {
          const resolved = await resolveExecutionTarget(paseo, {
            provider: mention.kind === "model" ? mention.target : undefined,
            profileName: mention.kind === "profile" ? mention.target : undefined,
            readOnly: mention.modifier === "readonly",
          });
          resolvedLines.push(
            `- ${mention.source} → provider="${resolved.providerModel}"${resolved.profileName ? `, profile="${resolved.profileName}"` : ""}, isolation="${mention.modifier === "worktree" ? "worktree" : "local"}", readOnly=${mention.modifier === "readonly"}`,
          );
        } catch (err) {
          resolvedLines.push(
            `- ${mention.source} → unresolved (${err instanceof Error ? err.message : String(err)})`,
          );
        }
      }

      return {
        ...request,
        text: `${rawText}\n\n<resolved_target_mentions>\n${resolvedLines.join("\n")}\nMessage existing agents via send_agent_prompt. Delegate only resolved model or profile targets using \`orch_delegate_inline\` (for parallel/1-step tasks) or \`orch_run_create\` (for multi-step DAGs with dependencies/gates).\n</resolved_target_mentions>`,
      };
    },

    async handleAgentPermissionBefore(event, paseo) {
      const agentId = event.agent.id;
      const isReadOnlyLabel = event.agent.metadata?.["orchestration.dispatch"]
        ? Boolean(
            (event.agent.metadata["orchestration.dispatch"] as { readOnly?: boolean }).readOnly,
          )
        : activeWorkerAgents.get(agentId)?.readOnly === true;

      if (isReadOnlyLabel) {
        const verdict = evaluateReadOnlyWorkerPermission();
        await paseo.agents
          .ref(agentId)
          .respondToPermission({ requestId: event.request.id, response: verdict })
          .catch(reportError);
        return;
      }

      if (!event.agent.metadata["orchestration.dispatch"]) return;
      const found = await store.findDispatchByAgentId(agentId);
      if (!found || found.dispatch.status !== "running") return;
      const { snapshot: currentSnap, dispatch } = found;

      if (dispatch.readOnly) {
        const verdict = evaluateReadOnlyWorkerPermission();
        await paseo.agents
          .ref(agentId)
          .respondToPermission({ requestId: event.request.id, response: verdict })
          .catch(reportError);
        return;
      }

      // Create an interactive `permission_escalation` Decision Gate so the user can approve
      // directly inside the parent timeline card, Topology panel, or mobile push notification!
      const task = currentSnap.tasks.find((t) => t.id === dispatch.taskId);
      const gateId = createOpaqueId("gat");
      const cmdDesc =
        typeof event.request.input?.command === "string"
          ? event.request.input.command
          : event.request.description || event.request.name;

      const updated = await store.mutateRun(currentSnap.run.id, (state, mailLedger) => {
        const nowIso = new Date().toISOString();
        assertCurrentWorker(state.dispatches, dispatch.id);
        const existingPermGate = state.gates.find(
          (g) =>
            g.origin.kind === "permission_escalation" &&
            g.origin.permissionRequestId === event.request.id,
        );
        if (existingPermGate) {
          return { state };
        }

        const gate: OrchGateRecord = {
          id: gateId,
          runId: state.run.id,
          slug: `perm-${event.request.id.slice(0, 8)}`,
          taskId: dispatch.taskId,
          title: `Permission: ${event.request.name}`,
          question: `${task ? `[${task.slug}] ` : ""}${cmdDesc}`,
          options: ["approve", "reject"],
          approverPolicy: "human_only",
          status: "pending",
          origin: {
            kind: "permission_escalation",
            dispatchId: dispatch.id,
            agentId,
            permissionRequestId: event.request.id,
            toolName: event.request.name,
          },
          decidedBy: null,
          decisionNote: null,
          createdAt: nowIso,
          decidedAt: null,
        };

        const escalationMail: OrchMailRecord = {
          id: createOpaqueId("msg"),
          runId: state.run.id,
          seq: mailLedger.nextSeq,
          kind: "escalation",
          from: `dispatch:${dispatch.id}`,
          to: "human",
          taskId: dispatch.taskId,
          dispatchId: dispatch.id,
          correlationId: gateId,
          subject: `Permission required on ${task?.slug ?? dispatch.id}`,
          body: `Worker requested permission for ${event.request.name}: ${cmdDesc}`,
          deliveryBehavior: "queue",
          deliveryState: "persisted",
          unread: true,
          createdAt: nowIso,
          answeredAt: null,
        };

        return {
          state: {
            run: { ...state.run, updatedAt: nowIso },
            tasks: state.tasks.map((t) =>
              t.id === dispatch.taskId
                ? { ...t, status: "blocked", blockReason: "worker_blocked", updatedAt: nowIso }
                : t,
            ),
            dispatches: state.dispatches.map((d) =>
              d.id === dispatch.id
                ? {
                    ...d,
                    status: "awaiting_permission",
                    pendingPermissionId: event.request.id,
                    updatedAt: nowIso,
                  }
                : d,
            ),
            gates: [...state.gates, gate],
          },
          mailLedger: {
            version: 1,
            nextSeq: mailLedger.nextSeq + 1,
            messages: [...mailLedger.messages, escalationMail],
          },
        };
      });

      emitRunUpdate(updated.run.id);
      await publishCoordinatorTimelineCard(paseo, updated);

      if (notifications) {
        await notifications
          .send({
            title: `审批门禁 · ${updated.run.title}`,
            body: `${task?.title ?? "Worker"} 请求运行 ${event.request.name}`,
            key: `orch-gate-${gateId}`,
            open: updated.run.coordinatorAgentId
              ? { type: "agent", agentId: updated.run.coordinatorAgentId }
              : undefined,
            data: { runId: updated.run.id, gateId },
          })
          .catch(() => {});
      }
    },

    async handleAgentPermissionAfter(event, paseo) {
      if (!event.agent.metadata["orchestration.dispatch"]) return;
      const found = await store.findDispatchByAgentId(event.agent.id);
      if (!found) return;
      const { snapshot: currentSnap, dispatch } = found;
      const matchingGate = currentSnap.gates.find(
        (g) =>
          g.status === "pending" &&
          g.origin.kind === "permission_escalation" &&
          g.origin.permissionRequestId === event.requestId,
      );
      if (!matchingGate) return;

      const approved = event.resolution.behavior === "allow";
      const updated = await store.mutateRun(currentSnap.run.id, (state) => {
        const nowIso = new Date().toISOString();
        return {
          state: {
            run: { ...state.run, updatedAt: nowIso },
            tasks: state.tasks.map((t) =>
              t.id === dispatch.taskId &&
              t.status === "blocked" &&
              t.blockReason === "worker_blocked"
                ? { ...t, status: "dispatched", blockReason: null, updatedAt: nowIso }
                : t,
            ),
            dispatches: state.dispatches.map((d) =>
              d.id === dispatch.id
                ? {
                    ...d,
                    status: "running",
                    pendingPermissionId: null,
                    updatedAt: nowIso,
                  }
                : d,
            ),
            gates: state.gates.map((g) =>
              g.id === matchingGate.id
                ? {
                    ...g,
                    status: approved ? "approved" : "rejected",
                    decidedBy: "human",
                    decidedAt: nowIso,
                  }
                : g,
            ),
          },
        };
      });
      emitRunUpdate(updated.run.id);
      await publishCoordinatorTimelineCard(paseo, updated);
    },

    async handleAgentTurnAfter(event, paseo) {
      if (!event.agent.metadata["orchestration.dispatch"]) return;
      const found = await store.findDispatchByAgentId(event.agent.id);
      if (!found) return;
      const { snapshot: currentSnap, dispatch } = found;

      if (dispatch.status !== "running") return;
      const task = currentSnap.tasks.find((t) => t.id === dispatch.taskId);
      if (!task) return;

      // Worker finished its turn without calling `orch_task_report`.
      // Extract final assistant reply if turn completed cleanly, or fail if turn errored/empty.
      let extractedSummary = "";
      if (event.outcome.kind === "completed") {
        try {
          const tail = await paseo.agents
            .ref(event.agent.id)
            .timeline.refetch({ direction: "tail", limit: 12 });
          for (const entry of tail.entries.toReversed()) {
            if (entry.item.type === "assistant_message" && entry.item.text.trim()) {
              extractedSummary = entry.item.text.trim();
              break;
            }
          }
        } catch {
          extractedSummary = "";
        }
      }

      const succeeded = event.outcome.kind === "completed" && extractedSummary.length > 0;
      let errorReason =
        "Worker ended turn silently without calling orch_task_report (missing_report).";
      if (event.outcome.kind === "failed") errorReason = event.outcome.error.message;
      if (event.outcome.kind === "canceled") errorReason = "Turn canceled: " + event.outcome.reason;
      let coordinatorNotificationText: string | null = null;

      const updated = await store.mutateRun(currentSnap.run.id, (state, mailLedger) => {
        const nowIso = new Date().toISOString();
        const currentDisp = state.dispatches.find((d) => d.id === dispatch.id);
        if (!currentDisp || currentDisp.status !== "running") {
          return { state };
        }

        const canRetry = !succeeded && task.attemptsUsed < task.maxAttempts;
        let nextTaskStatus: OrchTaskRecord["status"] = "failed";
        if (canRetry) nextTaskStatus = "ready";
        if (succeeded) nextTaskStatus = "completed";
        const rawTasks = state.tasks.map((t) =>
          t.id === task.id
            ? {
                ...t,
                status: nextTaskStatus,
                blockReason: null,
                activeDispatchId: canRetry ? null : t.activeDispatchId,
                latestSummary: succeeded
                  ? formatOneLinePreview(extractedSummary, 260)
                  : t.latestSummary,
                latestError: succeeded ? null : errorReason,
                completedAt: succeeded || !canRetry ? nowIso : null,
                updatedAt: nowIso,
              }
            : t,
        );

        const reconciledTasks = reconcileDagTaskStates({
          tasks: rawTasks,
          gates: state.gates,
          nowIso,
        });
        const overall = deriveOverallRunStatus(
          state.run.status,
          state.run.failurePolicy,
          reconciledTasks,
        );

        const newlyReady = reconciledTasks.filter((t) => t.status === "ready").map((t) => t.slug);

        const mailEntry: OrchMailRecord = {
          id: createOpaqueId("msg"),
          runId: state.run.id,
          seq: mailLedger.nextSeq,
          kind: "worker_done",
          from: `dispatch:${dispatch.id}`,
          to: "coordinator",
          taskId: task.id,
          dispatchId: dispatch.id,
          correlationId: null,
          subject: `[${task.slug}] ${succeeded ? "completed" : "failed"}`,
          body: succeeded
            ? `Task "${task.title}" (${task.slug}) completed${dispatch.worktreeBranch ? ` on branch ${dispatch.worktreeBranch}` : ""}.\nSummary: ${formatOneLinePreview(extractedSummary, 400) ?? extractedSummary}${newlyReady.length > 0 ? `\nUnlocked downstream tasks: ${newlyReady.join(", ")}` : ""}`
            : `Task "${task.title}" (${task.slug}) failed: ${errorReason}`,
          deliveryBehavior: "queue",
          deliveryState: state.run.coordinatorAgentId ? "dispatched" : "persisted",
          unread: true,
          createdAt: nowIso,
          answeredAt: null,
        };

        coordinatorNotificationText = `<paseo-orch-mail run="${state.run.id}" seq="${mailEntry.seq}" kind="worker_done" run_status="${overall.status}">\n${mailEntry.body}\n</paseo-orch-mail>`;

        return {
          state: {
            run: {
              ...state.run,
              status: overall.status,
              completedAt: overall.completedAt ?? state.run.completedAt,
              updatedAt: nowIso,
            },
            tasks: reconciledTasks,
            dispatches: state.dispatches.map((d) =>
              d.id === dispatch.id
                ? {
                    ...d,
                    status: succeeded ? "succeeded" : "failed",
                    summary: succeeded ? formatOneLinePreview(extractedSummary, 400) : null,
                    error: succeeded ? null : errorReason,
                    completedAt: nowIso,
                    updatedAt: nowIso,
                  }
                : d,
            ),
            gates: state.gates,
          },
          mailLedger: {
            version: 1,
            nextSeq: mailLedger.nextSeq + 1,
            messages: [...mailLedger.messages, mailEntry],
          },
        };
      });

      activeWorkerAgents.delete(event.agent.id);
      emitRunUpdate(updated.run.id);
      await publishCoordinatorTimelineCard(paseo, updated);

      if (updated.run.status === "running") {
        await scheduleReadyTasks(paseo, updated.run.id);
      }

      const finalSnap = (await store.getSnapshot(updated.run.id)) ?? updated;
      if (coordinatorNotificationText && finalSnap.run.coordinatorAgentId) {
        await deliverPromptThroughAuthoritativeQueue(
          paseo,
          finalSnap.run.coordinatorAgentId,
          coordinatorNotificationText,
          "queue",
        ).catch(reportError);
      }
    },

    async handleAgentArchiveAfter(event, paseo) {
      activeWorkerAgents.delete(event.agent.id);
      if (!event.agent.metadata["orchestration.dispatch"]) return;
      const found = await store.findDispatchByAgentId(event.agent.id);
      if (!found) return;
      const { snapshot, dispatch } = found;
      if (
        dispatch.status === "running" ||
        dispatch.status === "provisioning" ||
        dispatch.status === "awaiting_permission" ||
        dispatch.status === "awaiting_reply"
      ) {
        const updated = await store.mutateRun(snapshot.run.id, (state) => {
          const nowIso = new Date().toISOString();
          const tasks = reconcileDagTaskStates({
            tasks: state.tasks.map((t) =>
              t.id === dispatch.taskId
                ? {
                    ...t,
                    status: "canceled",
                    latestError: "Worker agent was archived while active.",
                    completedAt: nowIso,
                    updatedAt: nowIso,
                  }
                : t,
            ),
            gates: state.gates,
            nowIso,
          });
          const overall = deriveOverallRunStatus(state.run.status, state.run.failurePolicy, tasks);
          return {
            state: {
              run: {
                ...state.run,
                status: overall.status,
                completedAt: overall.completedAt ?? state.run.completedAt,
                updatedAt: nowIso,
              },
              tasks,
              dispatches: state.dispatches.map((d) =>
                d.id === dispatch.id
                  ? { ...d, status: "canceled", completedAt: nowIso, updatedAt: nowIso }
                  : d,
              ),
              gates: state.gates,
            },
          };
        });
        emitRunUpdate(updated.run.id);
        await publishCoordinatorTimelineCard(paseo, updated);
        if (updated.run.status === "running") await scheduleReadyTasks(paseo, updated.run.id);
      }
    },

    listRuns(filter) {
      return store.listRuns(filter);
    },

    getRunSnapshot(runId) {
      return store.getSnapshot(runId);
    },

    async createRun(paseo, input) {
      return receipts.execute("orch.createRun", input.clientRequestId, input, async () => {
        const nowIso = new Date().toISOString();
        const runId = createOpaqueId("run");
        const defaultIsolation = input.defaultIsolation ?? "worktree";

        const { rawTasks, gates } = buildDagRecords(input, runId, defaultIsolation, nowIso);
        let resolvedWorkspaceId = input.workspaceId ?? null;
        let resolvedCwd = input.cwd?.trim() || "";
        if (input.coordinatorAgentId && !resolvedCwd) {
          const refreshed = await paseo.agents.ref(input.coordinatorAgentId).refresh();
          if (!refreshed) throw new Error("Missing coordinator.");
          resolvedWorkspaceId = refreshed.agent.workspaceId ?? null;
          resolvedCwd = refreshed.agent.cwd;
        }
        const autoStart = input.autoStart !== false;
        const reconciled = reconcileDagTaskStates({
          tasks: rawTasks,
          gates,
          nowIso,
        });

        const run: OrchRunRecord = {
          id: runId,
          title: input.title.trim(),
          rootWorkspaceId: resolvedWorkspaceId,
          cwd: resolvedCwd,
          coordinatorAgentId: input.coordinatorAgentId ?? null,
          status: autoStart ? "running" : "draft",
          maxConcurrency: input.maxConcurrency ?? 3,
          failurePolicy: input.failurePolicy ?? "continue_independent",
          defaultIsolation,
          createdAt: nowIso,
          updatedAt: nowIso,
          completedAt: null,
          archivedAt: null,
        };

        let snapshot = await store.createRun({ run, tasks: reconciled, gates });
        emitRunUpdate(runId);
        await publishCoordinatorTimelineCard(paseo, snapshot);

        if (autoStart) {
          snapshot = await scheduleReadyTasks(paseo, runId);
        }

        return {
          snapshot,
          next: formatStatusNextGuidance(snapshot),
        };
      });
    },

    async delegateTargets(paseo, input) {
      const workerSlugs: string[] = [];
      const tasks: CreateTaskInput[] = input.targets.map((target, idx) => {
        const baseName =
          target.label ||
          target.profileName ||
          target.provider?.split("/").pop() ||
          `worker-${idx + 1}`;
        const slug = `${slugifyToken(baseName)}-${idx + 1}`;
        workerSlugs.push(slug);
        const readOnly = target.readOnly === true;
        return {
          slug,
          title: `${target.profileName ? `@${target.profileName}` : (target.provider ?? "Worker")} · ${truncateTitle(input.prompt, 42)}`,
          prompt: input.prompt,
          provider: target.provider,
          profileName: target.profileName,
          isolation:
            target.isolation ?? (readOnly || input.targets.length === 1 ? "local" : "worktree"),
          readOnly,
        };
      });

      const gates: CreateGateInput[] = [];
      if (input.reviewTarget) {
        const reviewSlug = "cross-review";
        if (input.reviewTarget.requireHumanGateFirst) {
          gates.push({
            slug: "review-gate",
            taskSlug: reviewSlug,
            title: "Approve cross-model review",
            question: "Parallel implementation finished. Proceed with read-only verification?",
            approverPolicy: "human_only",
          });
        }
        tasks.push({
          slug: reviewSlug,
          title: `[Review] ${input.reviewTarget.profileName ? `@${input.reviewTarget.profileName}` : (input.reviewTarget.provider ?? "Verifier")}`,
          prompt: `Review the implementation outputs and diffs from upstream tasks (${workerSlugs.join(", ")}) against the original objective:\n\n${input.prompt}`,
          provider: input.reviewTarget.provider,
          profileName: input.reviewTarget.profileName,
          isolation: "local",
          readOnly: true,
          dependsOn: workerSlugs,
          ...(input.reviewTarget.requireHumanGateFirst ? { gatedBy: ["review-gate"] } : {}),
        });
      }

      return engine.createRun(paseo, {
        clientRequestId: input.clientRequestId,
        title: input.title?.trim() || truncateTitle(input.prompt, 56),
        workspaceId: input.workspaceId,
        cwd: input.cwd,
        coordinatorAgentId: input.coordinatorAgentId,
        maxConcurrency: Math.min(8, Math.max(2, tasks.length)),
        autoStart: true,
        tasks,
        gates,
      });
    },

    async controlRun(paseo, input) {
      return receipts.execute("orch.controlRun", input.clientRequestId, input, async () => {
        const activeAgentsToCancel: string[] = [];
        let snapshot = await store.mutateRun(input.runId, (state) => {
          const nowIso = new Date().toISOString();
          let nextStatus = state.run.status;
          let archivedAt = state.run.archivedAt;
          let completedAt = state.run.completedAt;
          let tasks = state.tasks;
          let dispatches = state.dispatches;

          if (input.action === "start" || input.action === "resume") {
            if (nextStatus === "draft" || nextStatus === "paused") {
              nextStatus = "running";
            }
          } else if (input.action === "pause") {
            if (nextStatus === "running") nextStatus = "paused";
          } else if (input.action === "cancel" || input.action === "archive") {
            if (input.action === "archive") archivedAt = nowIso;
            if (input.action === "cancel" || !completedAt) {
              nextStatus = "canceled";
              completedAt = nowIso;
            }
            for (const d of dispatches) {
              if (
                d.agentId &&
                (d.status === "running" ||
                  d.status === "provisioning" ||
                  d.status === "awaiting_permission" ||
                  d.status === "awaiting_reply")
              ) {
                activeAgentsToCancel.push(d.agentId);
              }
            }
            dispatches = dispatches.map((d) =>
              d.status === "running" ||
              d.status === "provisioning" ||
              d.status === "awaiting_permission" ||
              d.status === "awaiting_reply"
                ? { ...d, status: "canceled", completedAt: nowIso, updatedAt: nowIso }
                : d,
            );
            tasks = tasks.map((t) =>
              t.status === "pending" ||
              t.status === "ready" ||
              t.status === "dispatched" ||
              t.status === "blocked"
                ? { ...t, status: "canceled", completedAt: nowIso, updatedAt: nowIso }
                : t,
            );
          }

          return {
            state: {
              run: {
                ...state.run,
                status: nextStatus,
                completedAt,
                archivedAt,
                updatedAt: nowIso,
              },
              tasks,
              dispatches,
              gates: state.gates,
            },
          };
        });

        for (const agentId of activeAgentsToCancel) {
          activeWorkerAgents.delete(agentId);
          await paseo.agents
            .ref(agentId)
            .archive()
            .catch(() => {});
        }

        if (snapshot.run.status === "running") {
          snapshot = await scheduleReadyTasks(paseo, input.runId);
        } else {
          emitRunUpdate(input.runId);
          await publishCoordinatorTimelineCard(paseo, snapshot);
        }

        return {
          snapshot,
          next: formatStatusNextGuidance(snapshot),
        };
      });
    },

    async mutateTasks(paseo, input) {
      return receipts.execute("orch.mutateTask", input.clientRequestId, input, async () => {
        const agentsToSupersede: string[] = [];

        let snapshot = await store.mutateRun(input.runId, (state) => {
          const nowIso = new Date().toISOString();
          if (state.run.status === "canceled") throw new Error("Run is closed.");
          let tasks = [...state.tasks];
          let dispatches = [...state.dispatches];
          const gates = [...state.gates];
          let runStatus = state.run.status;

          if (input.action === "add") {
            const added = buildDagRecords(
              input,
              state.run.id,
              state.run.defaultIsolation,
              nowIso,
              tasks,
              gates,
            );
            tasks.push(...added.rawTasks);
            gates.push(...added.gates);
            if (runStatus === "completed") runStatus = "running";
          } else {
            const target = tasks.find(
              (t) => t.id === input.taskIdOrSlug || t.slug === slugifyToken(input.taskIdOrSlug),
            );
            if (!target) {
              throw new Error(`Task "${input.taskIdOrSlug}" not found in Run ${input.runId}.`);
            }

            if (input.action === "skip") {
              if (target.activeDispatchId) {
                const activeDisp = dispatches.find((d) => d.id === target.activeDispatchId);
                if (activeDisp?.agentId) agentsToSupersede.push(activeDisp.agentId);
                dispatches = dispatches.map((d) =>
                  d.id === target.activeDispatchId
                    ? { ...d, status: "canceled", completedAt: nowIso, updatedAt: nowIso }
                    : d,
                );
              }
              tasks = tasks.map((t) =>
                t.id === target.id
                  ? {
                      ...t,
                      status: input.unblockDownstream !== false ? "skipped" : "canceled",
                      blockReason: null,
                      activeDispatchId: null,
                      completedAt: nowIso,
                      updatedAt: nowIso,
                    }
                  : t,
              );
            } else if (input.action === "retry" || input.action === "redispatch") {
              if (target.attemptsUsed >= 10) throw new Error("Attempt limit reached.");
              if (target.activeDispatchId) {
                const oldDisp = dispatches.find((d) => d.id === target.activeDispatchId);
                if (oldDisp?.agentId && !oldDisp.completedAt) {
                  agentsToSupersede.push(oldDisp.agentId);
                }
                dispatches = dispatches.map((d) =>
                  d.id === target.activeDispatchId &&
                  (d.status === "running" ||
                    d.status === "provisioning" ||
                    d.status === "awaiting_permission" ||
                    d.status === "awaiting_reply")
                    ? { ...d, status: "superseded", completedAt: nowIso, updatedAt: nowIso }
                    : d,
                );
              }
              if (input.instruction?.trim()) {
                taskContinuations.set(`${state.run.id}:${target.id}`, input.instruction.trim());
              }
              tasks = tasks.map((t) =>
                t.id === target.id
                  ? {
                      ...t,
                      provider:
                        input.action === "redispatch" && input.provider
                          ? input.provider.trim()
                          : t.provider,
                      isolation:
                        input.action === "redispatch" && input.isolation
                          ? input.isolation
                          : t.isolation,
                      status: "pending",
                      blockReason: null,
                      blockedByTaskIds: [],
                      maxAttempts: Math.max(t.maxAttempts, t.attemptsUsed + 1),
                      activeDispatchId: null,
                      latestError: null,
                      completedAt: null,
                      updatedAt: nowIso,
                    }
                  : t,
              );
              if (["failed", "completed"].includes(runStatus)) {
                runStatus = "running";
              }
            }
          }

          tasks = reconcileDagTaskStates({ tasks, gates, nowIso });
          const overall = deriveOverallRunStatus(runStatus, state.run.failurePolicy, tasks);

          return {
            state: {
              run: {
                ...state.run,
                status: overall.status,
                completedAt: overall.completedAt,
                updatedAt: nowIso,
              },
              tasks,
              dispatches,
              gates,
            },
          };
        });

        for (const agentId of agentsToSupersede) {
          activeWorkerAgents.delete(agentId);
          await paseo.agents
            .ref(agentId)
            .archive()
            .catch(() => {});
        }

        if (snapshot.run.status === "running") {
          snapshot = await scheduleReadyTasks(paseo, input.runId);
        } else {
          emitRunUpdate(input.runId);
          await publishCoordinatorTimelineCard(paseo, snapshot);
        }

        return {
          snapshot,
          next: formatStatusNextGuidance(snapshot),
        };
      });
    },

    async decideGate(paseo, input) {
      return receipts.execute("orch.decideGate", input.clientRequestId, input, async () => {
        let permResolutionTarget: {
          agentId: string;
          permissionRequestId: string;
          response: PaseoAgentPermissionResponse;
        } | null = null;
        let workerWakeTarget: { agentId: string; text: string } | null = null;

        let snapshot = await store.mutateRun(input.runId, (state) => {
          const nowIso = new Date().toISOString();
          const gate = state.gates.find(
            (g) => g.id === input.gateId || g.slug === slugifyToken(input.gateId),
          );
          if (!gate) {
            throw new Error(`Decision Gate "${input.gateId}" not found in Run ${input.runId}.`);
          }
          if (gate.status !== "pending") throw new Error("Gate is no longer pending.");
          if (gate.approverPolicy === "human_only" && input.callerRole !== "human") {
            throw new Error(
              `Permission denied: Gate "${gate.title}" (${gate.id}) has policy "human_only" and must be approved by the user in the UI.`,
            );
          }

          const approved = input.decision === "approve";
          const nextGates: OrchGateRecord[] = state.gates.map((g) =>
            g.id === gate.id
              ? {
                  ...g,
                  status: approved ? "approved" : "rejected",
                  decidedBy: input.callerRole,
                  decisionNote: input.note?.trim() || null,
                  decidedAt: nowIso,
                }
              : g,
          );

          let dispatches = state.dispatches;
          let tasks = state.tasks;

          if (gate.origin.kind === "permission_escalation") {
            const origin = gate.origin;
            permResolutionTarget = {
              agentId: origin.agentId,
              permissionRequestId: origin.permissionRequestId,
              response: approved
                ? { behavior: "allow" }
                : {
                    behavior: "deny",
                    message:
                      input.note?.trim() ||
                      "User denied this permission checkpoint from the orchestration gate.",
                  },
            };
            dispatches = dispatches.map((d) =>
              d.id === origin.dispatchId
                ? { ...d, status: "running", pendingPermissionId: null, updatedAt: nowIso }
                : d,
            );
            tasks = tasks.map((t) =>
              t.id === gate.taskId
                ? { ...t, status: "dispatched", blockReason: null, updatedAt: nowIso }
                : t,
            );
          } else if (gate.origin.kind === "worker_request") {
            const origin = gate.origin;
            const disp = dispatches.find((d) => d.id === origin.dispatchId);
            if (disp?.agentId) {
              workerWakeTarget = {
                agentId: disp.agentId,
                text: `Decision Gate "${gate.title}" was ${approved ? "APPROVED" : "REJECTED"} by ${input.callerRole}.${input.note ? `\nNote: ${input.note}` : ""}\nProceed accordingly.`,
              };
            }
            dispatches = dispatches.map((d) =>
              d.id === origin.dispatchId ? { ...d, status: "running", updatedAt: nowIso } : d,
            );
            tasks = tasks.map((t) =>
              t.id === gate.taskId
                ? { ...t, status: "dispatched", blockReason: null, updatedAt: nowIso }
                : t,
            );
          }

          tasks = reconcileDagTaskStates({
            tasks,
            gates: nextGates,
            nowIso,
          });
          const runStatus =
            approved && (state.run.status === "failed" || state.run.status === "completed")
              ? ("running" as const)
              : state.run.status;
          const overall = deriveOverallRunStatus(runStatus, state.run.failurePolicy, tasks);

          return {
            state: {
              run: {
                ...state.run,
                status: overall.status,
                completedAt: overall.completedAt,
                updatedAt: nowIso,
              },
              tasks,
              dispatches,
              gates: nextGates,
            },
          };
        });

        if (permResolutionTarget) {
          const target = permResolutionTarget as {
            agentId: string;
            permissionRequestId: string;
            response: PaseoAgentPermissionResponse;
          };
          await paseo.agents
            .ref(target.agentId)
            .respondToPermission({
              requestId: target.permissionRequestId,
              response: target.response,
            })
            .catch(reportError);
        }

        if (workerWakeTarget) {
          const wake = workerWakeTarget as { agentId: string; text: string };
          await deliverPromptThroughAuthoritativeQueue(
            paseo,
            wake.agentId,
            wake.text,
            "queue",
          ).catch(reportError);
        }

        if (snapshot.run.status === "running") {
          snapshot = await scheduleReadyTasks(paseo, input.runId);
        } else {
          emitRunUpdate(input.runId);
          await publishCoordinatorTimelineCard(paseo, snapshot);
        }

        return {
          snapshot,
          next: formatStatusNextGuidance(snapshot),
        };
      });
    },

    async reportWorkerTask(paseo, input) {
      const { snapshot: currentSnap, dispatch } = await resolveWorkerContext(input.callerAgentId);
      let coordinatorWakeText: string | null = null;

      let updated = await store.mutateRun(currentSnap.run.id, (state, mailLedger) => {
        const nowIso = new Date().toISOString();
        const task = state.tasks.find((t) => t.id === dispatch.taskId);
        if (!task) throw new Error(`Task ${dispatch.taskId} not found.`);

        if (
          task.activeDispatchId !== dispatch.id ||
          !state.dispatches.some((d) => d.id === dispatch.id && d.status === "running")
        )
          throw new Error("Dispatch no longer active.");
        if (input.outcome === "progress") {
          return {
            state: {
              run: { ...state.run, updatedAt: nowIso },
              tasks: state.tasks.map((t) =>
                t.id === task.id
                  ? {
                      ...t,
                      latestSummary: input.summary.trim(),
                      headSha: input.headSha?.trim() || t.headSha,
                      checks: input.checks ? [...input.checks] : t.checks,
                      updatedAt: nowIso,
                    }
                  : t,
              ),
              dispatches: state.dispatches.map((d) =>
                d.id === dispatch.id
                  ? {
                      ...d,
                      reportedOutcome: "progress",
                      summary: input.summary.trim(),
                      updatedAt: nowIso,
                    }
                  : d,
              ),
              gates: state.gates,
            },
          };
        }

        const isCompleted = input.outcome === "completed";
        const isBlocked = input.outcome === "blocked";
        const retry = input.outcome === "failed" && task.attemptsUsed < task.maxAttempts;
        let nextTaskStatus: OrchTaskRecord["status"] = retry ? "ready" : "failed";
        let nextDispatchStatus: OrchDispatchRecord["status"] = "failed";
        if (isCompleted) {
          nextTaskStatus = "completed";
          nextDispatchStatus = "succeeded";
        }
        if (isBlocked) {
          nextTaskStatus = "blocked";
          nextDispatchStatus = "awaiting_reply";
        }
        let tasks: OrchTaskRecord[] = state.tasks.map((t) =>
          t.id === task.id
            ? {
                ...t,
                status: nextTaskStatus,
                blockReason: isBlocked ? ("worker_blocked" as const) : null,
                latestSummary: isCompleted || isBlocked ? input.summary.trim() : t.latestSummary,
                latestError: input.outcome === "failed" ? input.summary.trim() : null,
                headSha: input.headSha?.trim() || t.headSha,
                checks: input.checks ? [...input.checks] : t.checks,
                completedAt: isCompleted || (input.outcome === "failed" && !retry) ? nowIso : null,
                updatedAt: nowIso,
              }
            : t,
        );

        tasks = reconcileDagTaskStates({ tasks, gates: state.gates, nowIso });
        const overall = deriveOverallRunStatus(state.run.status, state.run.failurePolicy, tasks);
        const newlyReady = tasks.filter((t) => t.status === "ready").map((t) => t.slug);

        const mailEntry: OrchMailRecord = {
          id: createOpaqueId("msg"),
          runId: state.run.id,
          seq: mailLedger.nextSeq,
          kind: isBlocked ? "escalation" : "worker_done",
          from: `dispatch:${dispatch.id}`,
          to: "coordinator",
          taskId: task.id,
          dispatchId: dispatch.id,
          correlationId: null,
          subject: `[${task.slug}] ${input.outcome}`,
          body: `Task "${task.title}" (${task.slug}) reported ${input.outcome}${dispatch.worktreeBranch ? ` [branch: ${dispatch.worktreeBranch}]` : ""}:\n${input.summary.trim()}${newlyReady.length > 0 ? `\nUnlocked ready tasks: ${newlyReady.join(", ")}` : ""}`,
          deliveryBehavior: "queue",
          deliveryState: state.run.coordinatorAgentId ? "dispatched" : "persisted",
          unread: true,
          createdAt: nowIso,
          answeredAt: null,
        };

        coordinatorWakeText = `<paseo-orch-mail run="${state.run.id}" seq="${mailEntry.seq}" kind="${mailEntry.kind}" run_status="${overall.status}">\n${mailEntry.body}\n</paseo-orch-mail>`;

        return {
          state: {
            run: {
              ...state.run,
              status: overall.status,
              completedAt: overall.completedAt ?? state.run.completedAt,
              updatedAt: nowIso,
            },
            tasks,
            dispatches: state.dispatches.map((d) =>
              d.id === dispatch.id
                ? {
                    ...d,
                    status: nextDispatchStatus,
                    reportedOutcome: input.outcome,
                    summary: input.summary.trim(),
                    error: input.outcome === "failed" ? input.summary.trim() : null,
                    completedAt: isBlocked ? null : nowIso,
                    updatedAt: nowIso,
                  }
                : d,
            ),
            gates: state.gates,
          },
          mailLedger: {
            version: 1,
            nextSeq: mailLedger.nextSeq + 1,
            messages: [...mailLedger.messages, mailEntry],
          },
        };
      });

      if (input.outcome === "completed" || input.outcome === "failed") {
        activeWorkerAgents.delete(input.callerAgentId);
      }

      emitRunUpdate(updated.run.id);
      await publishCoordinatorTimelineCard(paseo, updated);

      if (updated.run.status === "running") {
        updated = await scheduleReadyTasks(paseo, updated.run.id);
      }

      if (coordinatorWakeText && updated.run.coordinatorAgentId) {
        await deliverPromptThroughAuthoritativeQueue(
          paseo,
          updated.run.coordinatorAgentId,
          coordinatorWakeText,
          "queue",
        ).catch(reportError);
      }

      return {
        snapshot: updated,
        next:
          input.outcome === "progress"
            ? "Progress recorded. Continue working and call orch_task_report with outcome='completed' when done."
            : "Report committed. Finish your turn cleanly without starting extra work.",
      };
    },

    async requestWorkerGate(paseo, input) {
      const { snapshot: currentSnap, dispatch } = await resolveWorkerContext(input.callerAgentId);
      const gateId = createOpaqueId("gat");
      let createdGate!: OrchGateRecord;

      const updated = await store.mutateRun(currentSnap.run.id, (state, mailLedger) => {
        const nowIso = new Date().toISOString();
        const task = state.tasks.find((t) => t.id === dispatch.taskId);
        assertCurrentWorker(state.dispatches, dispatch.id);
        createdGate = {
          id: gateId,
          runId: state.run.id,
          slug: `req-${gateId.slice(-6)}`,
          taskId: dispatch.taskId,
          title: input.title.trim(),
          question: input.question.trim(),
          options:
            input.options && input.options.length > 0 ? [...input.options] : ["approve", "reject"],
          approverPolicy: input.approverPolicy ?? "human_only",
          status: "pending",
          origin: { kind: "worker_request", dispatchId: dispatch.id },
          decidedBy: null,
          decisionNote: null,
          createdAt: nowIso,
          decidedAt: null,
        };

        const mailEntry: OrchMailRecord = {
          id: createOpaqueId("msg"),
          runId: state.run.id,
          seq: mailLedger.nextSeq,
          kind: "escalation",
          from: `dispatch:${dispatch.id}`,
          to: createdGate.approverPolicy === "human_only" ? "human" : "coordinator",
          taskId: dispatch.taskId,
          dispatchId: dispatch.id,
          correlationId: gateId,
          subject: `Gate requested: ${createdGate.title}`,
          body: `[${task?.slug ?? dispatch.id}] requested approval gate "${createdGate.title}" (${gateId}):\n${createdGate.question}`,
          deliveryBehavior: "queue",
          deliveryState: "persisted",
          unread: true,
          createdAt: nowIso,
          answeredAt: null,
        };

        return {
          state: {
            run: { ...state.run, updatedAt: nowIso },
            tasks: state.tasks.map((t) =>
              t.id === dispatch.taskId
                ? { ...t, status: "blocked", blockReason: "worker_blocked", updatedAt: nowIso }
                : t,
            ),
            dispatches: state.dispatches.map((d) =>
              d.id === dispatch.id ? { ...d, status: "awaiting_reply", updatedAt: nowIso } : d,
            ),
            gates: [...state.gates, createdGate],
          },
          mailLedger: {
            version: 1,
            nextSeq: mailLedger.nextSeq + 1,
            messages: [...mailLedger.messages, mailEntry],
          },
        };
      });

      emitRunUpdate(updated.run.id);
      await publishCoordinatorTimelineCard(paseo, updated);

      if (createdGate.approverPolicy === "coordinator_or_human" && updated.run.coordinatorAgentId) {
        await deliverPromptThroughAuthoritativeQueue(
          paseo,
          updated.run.coordinatorAgentId,
          `<paseo-orch-mail run="${updated.run.id}" gate="${gateId}" kind="escalation">\nWorker requested Decision Gate "${createdGate.title}" (${gateId}): ${createdGate.question}\nApprove or reject via orch_gate_decide.\n</paseo-orch-mail>`,
          "queue",
        ).catch(reportError);
      }

      if (notifications) {
        await notifications
          .send({
            title: `待拍板门禁 · ${createdGate.title}`,
            body: createdGate.question,
            key: `orch-gate-${gateId}`,
            open: updated.run.coordinatorAgentId
              ? { type: "agent", agentId: updated.run.coordinatorAgentId }
              : undefined,
            data: { runId: updated.run.id, gateId },
          })
          .catch(() => {});
      }

      return {
        gate: createdGate,
        snapshot: updated,
        next: "Decision Gate opened. End your turn now — you will be automatically resumed once the gate is decided.",
      };
    },

    async askWorkerMail(paseo, input) {
      const { snapshot: currentSnap, dispatch } = await resolveWorkerContext(input.callerAgentId);
      const askId = createOpaqueId("msg");
      let askMail!: OrchMailRecord;

      const updated = await store.mutateRun(currentSnap.run.id, (state, mailLedger) => {
        const nowIso = new Date().toISOString();
        const task = state.tasks.find((t) => t.id === dispatch.taskId);
        assertCurrentWorker(state.dispatches, dispatch.id);
        askMail = {
          id: askId,
          runId: state.run.id,
          seq: mailLedger.nextSeq,
          kind: "ask",
          from: `dispatch:${dispatch.id}`,
          to: "coordinator",
          taskId: dispatch.taskId,
          dispatchId: dispatch.id,
          correlationId: askId,
          subject: `Question from ${task?.slug ?? dispatch.id}`,
          body: input.question.trim(),
          deliveryBehavior: "queue",
          deliveryState: state.run.coordinatorAgentId ? "dispatched" : "persisted",
          unread: true,
          createdAt: nowIso,
          answeredAt: null,
        };

        return {
          state: {
            run: { ...state.run, updatedAt: nowIso },
            tasks: state.tasks.map((t) =>
              t.id === dispatch.taskId
                ? { ...t, status: "blocked", blockReason: "worker_blocked", updatedAt: nowIso }
                : t,
            ),
            dispatches: state.dispatches.map((d) =>
              d.id === dispatch.id
                ? { ...d, status: "awaiting_reply", pendingAskMailId: askId, updatedAt: nowIso }
                : d,
            ),
            gates: state.gates,
          },
          mailLedger: {
            version: 1,
            nextSeq: mailLedger.nextSeq + 1,
            messages: [...mailLedger.messages, askMail],
          },
        };
      });

      emitRunUpdate(updated.run.id);
      await publishCoordinatorTimelineCard(paseo, updated);

      if (updated.run.coordinatorAgentId) {
        await deliverPromptThroughAuthoritativeQueue(
          paseo,
          updated.run.coordinatorAgentId,
          `<paseo-orch-mail run="${updated.run.id}" ask_mail_id="${askId}" kind="ask">\nWorker (${dispatch.id}) asks:\n${askMail.body}\nReply via orch_mail_reply(runId="${updated.run.id}", askMailId="${askId}", body="...").\n</paseo-orch-mail>`,
          "queue",
        ).catch(reportError);
      }

      // Adaptive short-wait (default 15s): if answered quickly, return inline in the same tool call;
      // otherwise yield turn gracefully so MCP never times out!
      const timeoutMs = Math.max(0, Math.min(30_000, input.waitMs ?? askShortWaitMs));
      if (timeoutMs > 0) {
        let answer!: (value: string | null) => void;
        const pending = new Promise<string | null>((resolve) => {
          answer = resolve;
        });
        const abort = () => answer(null);
        const timer = setTimeout(abort, timeoutMs);
        pendingAskWaiters.set(askId, answer);
        if (input.signal?.aborted) abort();
        else input.signal?.addEventListener("abort", abort, { once: true });
        const fastReply = await pending;
        clearTimeout(timer);
        pendingAskWaiters.delete(askId);
        input.signal?.removeEventListener("abort", abort);

        if (fastReply !== null) {
          return {
            status: "answered",
            askMail,
            replyBody: fastReply,
            next: "Received coordinator reply inline. Continue executing your task.",
          };
        }
      }

      return {
        status: "suspended_awaiting_reply",
        askMail,
        replyBody: null,
        next: "Question delivered and dispatch suspended awaiting reply. End your current turn now — Paseo will wake you automatically when the answer arrives.",
      };
    },

    async sendMail(paseo, input) {
      return receipts.execute("orch.sendMail", input.clientRequestId, input, async () => {
        let createdMail!: OrchMailRecord;
        let recipientAgentId: string | null = null;
        const behavior = input.behavior ?? "queue";

        const updated = await store.mutateRun(input.runId, (state, mailLedger) => {
          const nowIso = new Date().toISOString();
          let matchedDispatch: OrchDispatchRecord | undefined;
          let matchedTask: OrchTaskRecord | undefined;

          if (state.run.archivedAt || state.run.status === "canceled")
            throw new Error("Run is closed.");
          if (input.to === "coordinator") {
            recipientAgentId = state.run.coordinatorAgentId;
          } else {
            const cleanRef = input.to.replace(/^(?:dispatch|task|agent):/i, "");
            matchedDispatch = state.dispatches.find(
              (d) => d.id === cleanRef || d.agentId === cleanRef,
            );
            if (!matchedDispatch) {
              matchedTask = state.tasks.find(
                (t) => t.id === cleanRef || t.slug === slugifyToken(cleanRef),
              );
              if (matchedTask?.activeDispatchId) {
                matchedDispatch = state.dispatches.find(
                  (d) => d.id === matchedTask!.activeDispatchId,
                );
              }
            } else {
              matchedTask = state.tasks.find((t) => t.id === matchedDispatch!.taskId);
            }
            if (
              !matchedDispatch ||
              matchedDispatch.status !== "running" ||
              !matchedDispatch.agentId
            )
              throw new Error("Target worker is not running.");
            recipientAgentId = matchedDispatch.agentId;
          }

          createdMail = {
            id: createOpaqueId("msg"),
            runId: state.run.id,
            seq: mailLedger.nextSeq,
            kind: input.kind ?? "directive",
            from: input.from,
            to: input.to,
            taskId: matchedTask?.id ?? null,
            dispatchId: matchedDispatch?.id ?? null,
            correlationId: null,
            subject: input.subject?.trim() || "Orchestration directive",
            body: input.body.trim(),
            deliveryBehavior: behavior,
            deliveryState: recipientAgentId ? "dispatched" : "persisted",
            unread: true,
            createdAt: nowIso,
            answeredAt: null,
          };

          return {
            state: {
              ...state,
              run: { ...state.run, updatedAt: nowIso },
            },
            mailLedger: {
              version: 1,
              nextSeq: mailLedger.nextSeq + 1,
              messages: [...mailLedger.messages, createdMail],
            },
          };
        });

        emitRunUpdate(updated.run.id);

        if (recipientAgentId) {
          await deliverPromptThroughAuthoritativeQueue(
            paseo,
            recipientAgentId,
            `<paseo-orch-mail run="${updated.run.id}" seq="${createdMail.seq}" kind="${createdMail.kind}" from="${createdMail.from}">\n${createdMail.body}\n</paseo-orch-mail>`,
            behavior,
          );
        }

        return {
          mail: createdMail,
          snapshot: updated,
          next: recipientAgentId
            ? `Mail #${createdMail.seq} delivered to ${input.to} via "${behavior}" lane.`
            : `Mail #${createdMail.seq} persisted in Run inbox (target has no live session yet).`,
        };
      });
    },

    async replyMail(paseo, input) {
      return receipts.execute("orch.replyMail", input.clientRequestId, input, async () => {
        let replyRecord!: OrchMailRecord;
        let wakeWorkerAgentId: string | null = null;

        const updated = await store.mutateRun(input.runId, (state, mailLedger) => {
          const nowIso = new Date().toISOString();
          const askEntry = mailLedger.messages.find((m) => m.id === input.askMailId);
          if (!askEntry) {
            throw new Error(`Ask mail "${input.askMailId}" not found in Run ${input.runId}.`);
          }

          const targetDispatch = askEntry.dispatchId
            ? state.dispatches.find((d) => d.id === askEntry.dispatchId)
            : undefined;
          if (
            askEntry.kind !== "ask" ||
            askEntry.answeredAt ||
            targetDispatch?.pendingAskMailId !== askEntry.id ||
            targetDispatch.status !== "awaiting_reply"
          )
            throw new Error("Question is no longer pending.");
          wakeWorkerAgentId = targetDispatch.agentId;

          replyRecord = {
            id: createOpaqueId("msg"),
            runId: state.run.id,
            seq: mailLedger.nextSeq,
            kind: "reply",
            from: input.from,
            to: askEntry.from,
            taskId: askEntry.taskId,
            dispatchId: askEntry.dispatchId,
            correlationId: askEntry.id,
            subject: `Re: ${askEntry.subject}`,
            body: input.body.trim(),
            deliveryBehavior: "queue",
            deliveryState: "dispatched",
            unread: false,
            createdAt: nowIso,
            answeredAt: nowIso,
          };

          const updatedMessages = mailLedger.messages.map((m) =>
            m.id === askEntry.id
              ? { ...m, deliveryState: "answered" as const, unread: false, answeredAt: nowIso }
              : m,
          );

          return {
            state: {
              run: { ...state.run, updatedAt: nowIso },
              tasks: state.tasks.map((t) =>
                t.id === askEntry.taskId && t.status === "blocked"
                  ? { ...t, status: "dispatched", blockReason: null, updatedAt: nowIso }
                  : t,
              ),
              dispatches: state.dispatches.map((d) =>
                d.id === askEntry.dispatchId
                  ? { ...d, status: "running", pendingAskMailId: null, updatedAt: nowIso }
                  : d,
              ),
              gates: state.gates,
            },
            mailLedger: {
              version: 1,
              nextSeq: mailLedger.nextSeq + 1,
              messages: [...updatedMessages, replyRecord],
            },
          };
        });

        emitRunUpdate(updated.run.id);
        await publishCoordinatorTimelineCard(paseo, updated);

        const waiter = pendingAskWaiters.get(input.askMailId);
        if (waiter) {
          pendingAskWaiters.delete(input.askMailId);
          waiter(input.body.trim());
        } else if (wakeWorkerAgentId) {
          await deliverPromptThroughAuthoritativeQueue(
            paseo,
            wakeWorkerAgentId,
            `<paseo-orch-mail run="${updated.run.id}" reply_to="${input.askMailId}" kind="reply">\nReply to your question:\n${input.body.trim()}\nResume your task and call orch_task_report when finished.\n</paseo-orch-mail>`,
            "queue",
          );
        }

        return {
          mail: replyRecord,
          snapshot: updated,
          next: "Reply delivered and worker resumed. Wait for worker completion.",
        };
      });
    },

    subscribeUpdates(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },

    dispose() {
      disposed = true;
      for (const resolve of pendingAskWaiters.values()) {
        resolve("");
      }
      pendingAskWaiters.clear();
      listeners.clear();
      activeWorkerAgents.clear();
    },
  };

  return engine;
}

export { withReceiptNext };
