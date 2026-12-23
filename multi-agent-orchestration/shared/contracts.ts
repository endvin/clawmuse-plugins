import { defineRpc, defineSubscription } from "@getpaseo/plugin";
import { z } from "zod";

export const ORCH_LABELS = {
  runId: "paseo.orch-run-id",
  taskId: "paseo.orch-task-id",
  dispatchId: "paseo.orch-dispatch-id",
  readOnly: "paseo.orch-readonly",
  role: "paseo.orch-role",
} as const;

export const orchRunStatusSchema = z.enum([
  "draft",
  "running",
  "paused",
  "completed",
  "failed",
  "canceled",
]);
export type OrchRunStatus = z.output<typeof orchRunStatusSchema>;

export const orchFailurePolicySchema = z.enum(["continue_independent", "fail_fast"]);
export type OrchFailurePolicy = z.output<typeof orchFailurePolicySchema>;

export const orchIsolationSchema = z.enum(["local", "worktree"]);
export type OrchIsolation = z.output<typeof orchIsolationSchema>;

export const orchTaskStatusSchema = z.enum([
  "pending",
  "ready",
  "dispatched",
  "blocked",
  "completed",
  "failed",
  "canceled",
  "skipped",
]);
export type OrchTaskStatus = z.output<typeof orchTaskStatusSchema>;

export const orchTaskBlockReasonSchema = z.enum([
  "awaiting_gate",
  "upstream_failed",
  "worker_blocked",
  "path_conflict",
]);
export type OrchTaskBlockReason = z.output<typeof orchTaskBlockReasonSchema>;

export const orchDispatchStatusSchema = z.enum([
  "provisioning",
  "running",
  "awaiting_permission",
  "awaiting_reply",
  "verifying",
  "succeeded",
  "failed",
  "canceled",
  "superseded",
]);
export type OrchDispatchStatus = z.output<typeof orchDispatchStatusSchema>;

export const orchGateStatusSchema = z.enum(["pending", "approved", "rejected", "canceled"]);
export type OrchGateStatus = z.output<typeof orchGateStatusSchema>;

export const orchGateApproverPolicySchema = z.enum(["human_only", "coordinator_or_human"]);
export type OrchGateApproverPolicy = z.output<typeof orchGateApproverPolicySchema>;

export const orchGateOriginSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("declarative") }),
  z.object({ kind: z.literal("worker_request"), dispatchId: z.string() }),
  z.object({
    kind: z.literal("permission_escalation"),
    dispatchId: z.string(),
    agentId: z.string(),
    permissionRequestId: z.string(),
    toolName: z.string().optional(),
  }),
]);
export type OrchGateOrigin = z.output<typeof orchGateOriginSchema>;

export const orchMailKindSchema = z.enum([
  "worker_done",
  "ask",
  "reply",
  "directive",
  "escalation",
]);
export type OrchMailKind = z.output<typeof orchMailKindSchema>;

export const orchDeliveryBehaviorSchema = z.enum(["queue", "steer", "interrupt"]);
export type OrchDeliveryBehavior = z.output<typeof orchDeliveryBehaviorSchema>;

export const orchRunRecordSchema = z.object({
  id: z.string(),
  title: z.string(),
  rootWorkspaceId: z.string().nullable(),
  cwd: z.string(),
  coordinatorAgentId: z.string().nullable(),
  status: orchRunStatusSchema,
  maxConcurrency: z.number().int().min(1).max(16),
  failurePolicy: orchFailurePolicySchema,
  defaultIsolation: orchIsolationSchema,
  createdAt: z.string(),
  updatedAt: z.string(),
  completedAt: z.string().nullable(),
  archivedAt: z.string().nullable(),
});
export type OrchRunRecord = z.output<typeof orchRunRecordSchema>;

export const orchTaskEvidenceCheckSchema = z.object({
  name: z.string(),
  status: z.enum(["passed", "failed", "not_run"]),
  detail: z.string().optional(),
});
export type OrchTaskEvidenceCheck = z.output<typeof orchTaskEvidenceCheckSchema>;

export const orchTaskRecordSchema = z.object({
  id: z.string(),
  slug: z.string(),
  title: z.string(),
  prompt: z.string(),
  provider: z.string().nullable(),
  profileName: z.string().nullable(),
  modeId: z.string().nullable(),
  thinkingOptionId: z.string().nullable(),
  isolation: orchIsolationSchema,
  readOnly: z.boolean(),
  dependsOn: z.array(z.string()),
  gatedBy: z.array(z.string()),
  paths: z.array(z.string()),
  status: orchTaskStatusSchema,
  blockReason: orchTaskBlockReasonSchema.nullable(),
  blockedByTaskIds: z.array(z.string()),
  attemptsUsed: z.number().int().min(0),
  maxAttempts: z.number().int().min(1).max(10),
  activeDispatchId: z.string().nullable(),
  latestSummary: z.string().nullable(),
  latestError: z.string().nullable(),
  headSha: z.string().nullable(),
  checks: z.array(orchTaskEvidenceCheckSchema),
  createdAt: z.string(),
  updatedAt: z.string(),
  startedAt: z.string().nullable(),
  completedAt: z.string().nullable(),
});
export type OrchTaskRecord = z.output<typeof orchTaskRecordSchema>;

export const orchDispatchRecordSchema = z.object({
  id: z.string(),
  runId: z.string(),
  taskId: z.string(),
  attempt: z.number().int().min(1),
  agentId: z.string().nullable(),
  workspaceId: z.string().nullable(),
  worktreeBranch: z.string().nullable(),
  cwd: z.string(),
  provider: z.string(),
  modeId: z.string().nullable(),
  readOnly: z.boolean(),
  status: orchDispatchStatusSchema,
  reportedOutcome: z.enum(["progress", "completed", "blocked", "failed"]).nullable(),
  summary: z.string().nullable(),
  error: z.string().nullable(),
  pendingAskMailId: z.string().nullable(),
  pendingPermissionId: z.string().nullable(),
  startedAt: z.string(),
  updatedAt: z.string(),
  completedAt: z.string().nullable(),
});
export type OrchDispatchRecord = z.output<typeof orchDispatchRecordSchema>;

export const orchGateRecordSchema = z.object({
  id: z.string(),
  runId: z.string(),
  slug: z.string(),
  taskId: z.string().nullable(),
  title: z.string(),
  question: z.string(),
  options: z.array(z.string()),
  approverPolicy: orchGateApproverPolicySchema,
  status: orchGateStatusSchema,
  origin: orchGateOriginSchema,
  decidedBy: z.enum(["human", "coordinator", "system"]).nullable(),
  decisionNote: z.string().nullable(),
  createdAt: z.string(),
  decidedAt: z.string().nullable(),
});
export type OrchGateRecord = z.output<typeof orchGateRecordSchema>;

export const orchMailRecordSchema = z.object({
  id: z.string(),
  runId: z.string(),
  seq: z.number().int().min(1),
  kind: orchMailKindSchema,
  from: z.string(),
  to: z.string(),
  taskId: z.string().nullable(),
  dispatchId: z.string().nullable(),
  correlationId: z.string().nullable(),
  subject: z.string(),
  body: z.string(),
  deliveryBehavior: orchDeliveryBehaviorSchema,
  deliveryState: z.enum(["persisted", "dispatched", "answered", "withdrawn"]),
  unread: z.boolean(),
  createdAt: z.string(),
  answeredAt: z.string().nullable(),
});
export type OrchMailRecord = z.output<typeof orchMailRecordSchema>;

export const orchRunSnapshotSchema = z.object({
  version: z.literal(1),
  revision: z.number().int().min(0),
  run: orchRunRecordSchema,
  tasks: z.array(orchTaskRecordSchema),
  dispatches: z.array(orchDispatchRecordSchema),
  gates: z.array(orchGateRecordSchema),
  mail: z.array(orchMailRecordSchema),
});
export type OrchRunSnapshot = z.output<typeof orchRunSnapshotSchema>;

export const orchRunSummarySchema = z.object({
  id: z.string(),
  title: z.string(),
  rootWorkspaceId: z.string().nullable(),
  coordinatorAgentId: z.string().nullable(),
  status: orchRunStatusSchema,
  revision: z.number().int().min(0),
  taskCounts: z.object({
    total: z.number().int(),
    running: z.number().int(),
    ready: z.number().int(),
    blocked: z.number().int(),
    completed: z.number().int(),
    failed: z.number().int(),
  }),
  pendingGateCount: z.number().int(),
  unreadMailCount: z.number().int(),
  updatedAt: z.string(),
  archivedAt: z.string().nullable(),
});
export type OrchRunSummary = z.output<typeof orchRunSummarySchema>;

// Timeline Card Schemas (for inline main chat stream rendering)
export const orchTimelineCardTaskItemSchema = z.object({
  taskId: z.string(),
  slug: z.string(),
  title: z.string(),
  status: orchTaskStatusSchema,
  blockReason: orchTaskBlockReasonSchema.nullable(),
  provider: z.string().nullable(),
  profileName: z.string().nullable(),
  isolation: orchIsolationSchema,
  readOnly: z.boolean(),
  dependsOn: z.array(z.string()),
  agentId: z.string().nullable(),
  workspaceId: z.string().nullable(),
  worktreeBranch: z.string().nullable(),
  summary: z.string().nullable(),
  error: z.string().nullable(),
  startedAt: z.string().nullable(),
  completedAt: z.string().nullable(),
  pendingGate: z
    .object({
      gateId: z.string(),
      title: z.string(),
      question: z.string(),
      approverPolicy: orchGateApproverPolicySchema,
      isPermissionEscalation: z.boolean(),
    })
    .nullable(),
  pendingAsk: z
    .object({
      mailId: z.string(),
      question: z.string(),
    })
    .nullable(),
});
export type OrchTimelineCardTaskItem = z.output<typeof orchTimelineCardTaskItemSchema>;

export const orchRunTimelineCardSchema = z.object({
  runId: z.string(),
  title: z.string(),
  status: orchRunStatusSchema,
  revision: z.number().int(),
  rootWorkspaceId: z.string().nullable(),
  startedAt: z.string(),
  completedAt: z.string().nullable(),
  tasks: z.array(orchTimelineCardTaskItemSchema),
});
export type OrchRunTimelineCardData = z.output<typeof orchRunTimelineCardSchema>;

export const inlineSubagentCallCardSchema = z.object({
  toolName: z.string(),
  phase: z.enum(["streaming", "complete"]),
  title: z.string(),
  targetAgentId: z.string().nullable(),
  targetWorkspaceId: z.string().nullable(),
  provider: z.string().nullable(),
  promptPreview: z.string().nullable(),
  errorText: z.string().nullable(),
});
export type InlineSubagentCallCardData = z.output<typeof inlineSubagentCallCardSchema>;

export const userMentionMessageCardSchema = z.object({
  text: z.string(),
  phase: z.enum(["streaming", "complete"]),
  mentions: z.array(
    z.object({
      kind: z.enum(["profile", "model", "agent"]),
      target: z.string(),
      modifier: z.enum(["worktree", "readonly"]).nullish(),
      source: z.string(),
    }),
  ),
});
export type UserMentionMessageCardData = z.output<typeof userMentionMessageCardSchema>;

// Input Contracts for Creating Runs & Tasks
export const createTaskInputSchema = z.object({
  slug: z.string().min(1).max(64),
  title: z.string().min(1).max(120),
  prompt: z.string().min(1),
  provider: z.string().optional(),
  profileName: z.string().optional(),
  modeId: z.string().optional(),
  thinkingOptionId: z.string().optional(),
  isolation: orchIsolationSchema.optional(),
  readOnly: z.boolean().optional(),
  dependsOn: z.array(z.string()).optional(),
  gatedBy: z.array(z.string()).optional(),
  paths: z.array(z.string()).optional(),
  maxAttempts: z.number().int().min(1).max(5).optional(),
});
export type CreateTaskInput = z.output<typeof createTaskInputSchema>;

export const createGateInputSchema = z.object({
  slug: z.string().min(1).max(64),
  taskSlug: z.string().optional(),
  title: z.string().min(1).max(120),
  question: z.string().min(1),
  options: z.array(z.string()).optional(),
  approverPolicy: orchGateApproverPolicySchema.optional(),
});
export type CreateGateInput = z.output<typeof createGateInputSchema>;

// Plugin RPCs & Live Subscriptions
export const listRunsRpc = defineRpc({
  name: "orch.list-runs",
  input: z.object({
    workspaceId: z.string().optional(),
    coordinatorAgentId: z.string().optional(),
    includeArchived: z.boolean().optional(),
  }),
  output: z.object({
    runs: z.array(orchRunSummarySchema),
  }),
});

export const getRunRpc = defineRpc({
  name: "orch.get-run",
  input: z.object({
    runId: z.string(),
  }),
  output: z.object({
    snapshot: orchRunSnapshotSchema.nullable(),
  }),
});

export const createRunRpc = defineRpc({
  name: "orch.create-run",
  input: z.object({
    clientRequestId: z.string().optional(),
    title: z.string().min(1).max(120),
    workspaceId: z.string().optional(),
    cwd: z.string().optional(),
    coordinatorAgentId: z.string().optional(),
    maxConcurrency: z.number().int().min(1).max(16).optional(),
    failurePolicy: orchFailurePolicySchema.optional(),
    defaultIsolation: orchIsolationSchema.optional(),
    autoStart: z.boolean().optional(),
    tasks: z.array(createTaskInputSchema).min(1),
    gates: z.array(createGateInputSchema).optional(),
  }),
  output: z.object({
    snapshot: orchRunSnapshotSchema,
    next: z.string(),
  }),
});

export const delegateTargetsRpc = defineRpc({
  name: "orch.delegate-targets",
  input: z.object({
    clientRequestId: z.string().optional(),
    title: z.string().optional(),
    prompt: z.string().min(1),
    workspaceId: z.string().optional(),
    cwd: z.string().optional(),
    coordinatorAgentId: z.string().optional(),
    targets: z
      .array(
        z.object({
          label: z.string().optional(),
          provider: z.string().optional(),
          profileName: z.string().optional(),
          isolation: orchIsolationSchema.optional(),
          readOnly: z.boolean().optional(),
        }),
      )
      .min(1),
    reviewTarget: z
      .object({
        provider: z.string().optional(),
        profileName: z.string().optional(),
        requireHumanGateFirst: z.boolean().optional(),
      })
      .optional(),
  }),
  output: z.object({
    snapshot: orchRunSnapshotSchema,
    next: z.string(),
  }),
});

export const controlRunRpc = defineRpc({
  name: "orch.control-run",
  input: z.object({
    clientRequestId: z.string().optional(),
    runId: z.string(),
    action: z.enum(["start", "pause", "resume", "cancel", "archive"]),
  }),
  output: z.object({
    snapshot: orchRunSnapshotSchema,
    next: z.string(),
  }),
});

export const mutateTaskRpc = defineRpc({
  name: "orch.mutate-task",
  input: z.discriminatedUnion("action", [
    z.object({
      action: z.literal("add"),
      clientRequestId: z.string().optional(),
      runId: z.string(),
      tasks: z.array(createTaskInputSchema).min(1),
      gates: z.array(createGateInputSchema).optional(),
    }),
    z.object({
      action: z.literal("retry"),
      clientRequestId: z.string().optional(),
      runId: z.string(),
      taskIdOrSlug: z.string(),
      instruction: z.string().optional(),
    }),
    z.object({
      action: z.literal("redispatch"),
      clientRequestId: z.string().optional(),
      runId: z.string(),
      taskIdOrSlug: z.string(),
      provider: z.string().optional(),
      isolation: orchIsolationSchema.optional(),
      instruction: z.string().optional(),
    }),
    z.object({
      action: z.literal("skip"),
      clientRequestId: z.string().optional(),
      runId: z.string(),
      taskIdOrSlug: z.string(),
      unblockDownstream: z.boolean().optional(),
    }),
  ]),
  output: z.object({
    snapshot: orchRunSnapshotSchema,
    next: z.string(),
  }),
});

export const decideGateRpc = defineRpc({
  name: "orch.decide-gate",
  input: z.object({
    clientRequestId: z.string().optional(),
    runId: z.string(),
    gateId: z.string(),
    decision: z.enum(["approve", "reject"]),
    note: z.string().optional(),
  }),
  output: z.object({
    snapshot: orchRunSnapshotSchema,
    next: z.string(),
  }),
});

export const sendMailRpc = defineRpc({
  name: "orch.send-mail",
  input: z.object({
    clientRequestId: z.string().optional(),
    runId: z.string(),
    to: z.string(),
    subject: z.string().optional(),
    body: z.string().min(1),
    behavior: orchDeliveryBehaviorSchema.optional(),
  }),
  output: z.object({
    mail: orchMailRecordSchema,
    snapshot: orchRunSnapshotSchema,
    next: z.string(),
  }),
});

export const replyMailRpc = defineRpc({
  name: "orch.reply-mail",
  input: z.object({
    clientRequestId: z.string().optional(),
    runId: z.string(),
    askMailId: z.string(),
    body: z.string().min(1),
  }),
  output: z.object({
    mail: orchMailRecordSchema,
    snapshot: orchRunSnapshotSchema,
    next: z.string(),
  }),
});

export const subscribeOrchUpdatesRpc = defineSubscription({
  name: "orch.subscribe-updates",
  input: z.object({
    workspaceId: z.string().optional(),
    runId: z.string().optional(),
  }),
  event: z.object({
    runs: z.array(orchRunSummarySchema),
    activeSnapshot: orchRunSnapshotSchema.nullable(),
  }),
});
