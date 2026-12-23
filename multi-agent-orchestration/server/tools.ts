import { defineAgentTool, type AgentToolDefinition } from "@getpaseo/plugin/server";
import { z } from "zod";
import {
  createGateInputSchema,
  createTaskInputSchema,
  orchDeliveryBehaviorSchema,
  orchFailurePolicySchema,
  orchGateApproverPolicySchema,
  orchIsolationSchema,
  orchTaskEvidenceCheckSchema,
} from "../shared/contracts.js";
import type { OrchestrationEngine } from "./engine.js";
import { withReceiptNext } from "./receipts.js";

/**
 * Role-scoped agent tools attached automatically in `agent.open.before`:
 * - Coordinators receive DAG lifecycle, inline fan-out, gate decision, and mail management tools.
 * - Dispatched workers receive ONLY `orch_task_report`, `orch_mail_ask`, and
 *   `orch_gate_request` so workers cannot recursively spawn runaway sub-runs.
 */

export function buildCoordinatorTools(engine: OrchestrationEngine): AgentToolDefinition[] {
  async function requireCoordinator(runId: string, agentId: string) {
    const snapshot = await engine.getRunSnapshot(runId);
    if (!snapshot || snapshot.run.coordinatorAgentId !== agentId) {
      throw new Error("Only this run's coordinator can use these tools.");
    }
    return snapshot;
  }
  const orchDelegateInline = defineAgentTool({
    name: "orch_delegate_inline",
    title: "Delegate inline / parallel fan-out",
    description:
      "Spawn 1 or more parallel worker agents (across different profiles/models and isolated git worktrees), optionally followed by a dependent read-only review agent. Automatically creates a tracked Run card in the chat timeline.",
    input: z.object({
      clientRequestId: z.string().optional(),
      title: z.string().optional().describe("Short title for this orchestration batch"),
      prompt: z.string().min(1).describe("Self-contained task briefing for the worker(s)"),
      targets: z
        .array(
          z.object({
            label: z.string().optional(),
            provider: z
              .string()
              .optional()
              .describe("provider/model pair, e.g. codex/gpt-5.4 or claude/claude-opus-4-6"),
            profileName: z
              .string()
              .optional()
              .describe("Configured Agent Profile name, e.g. ui-work or security-review"),
            isolation: orchIsolationSchema
              .optional()
              .describe("Use 'worktree' for parallel code edits, 'local' for shared-dir research"),
            readOnly: z.boolean().optional().describe("Enforce read-only mode (no file edits)"),
          }),
        )
        .min(1),
      reviewTarget: z
        .object({
          provider: z.string().optional(),
          profileName: z.string().optional(),
          requireHumanGateFirst: z.boolean().optional(),
        })
        .optional()
        .describe("Optional Tier-2 read-only verifier unlocked after all parallel workers finish"),
    }),
    async execute(input, { agent, paseo }) {
      const res = await engine.delegateTargets(paseo, {
        ...input,
        workspaceId: agent.workspaceId,
        cwd: agent.cwd,
        coordinatorAgentId: agent.id,
      });
      const summary = `Started Run ${res.snapshot.run.id} ("${res.snapshot.run.title}") with ${res.snapshot.tasks.length} task(s): ${res.snapshot.tasks.map((t) => `${t.slug} [${t.status}]`).join(", ")}.`;
      return {
        text: withReceiptNext(summary, res.next),
        structuredContent: { runId: res.snapshot.run.id, status: res.snapshot.run.status },
      };
    },
  });

  const orchRunCreate = defineAgentTool({
    name: "orch_run_create",
    title: "Create DAG orchestration run",
    description:
      "Create a structured multi-agent DAG Run with explicit task dependencies (dependsOn), file path locks (paths), worktree isolation, and Decision Gates (gates).",
    input: z.object({
      clientRequestId: z.string().optional(),
      title: z.string().min(1).max(120),
      maxConcurrency: z.number().int().min(1).max(16).optional(),
      failurePolicy: orchFailurePolicySchema.optional(),
      defaultIsolation: orchIsolationSchema.optional(),
      autoStart: z.boolean().optional(),
      tasks: z.array(createTaskInputSchema).min(1),
      gates: z.array(createGateInputSchema).optional(),
    }),
    async execute(input, { agent, paseo }) {
      const res = await engine.createRun(paseo, {
        ...input,
        workspaceId: agent.workspaceId,
        cwd: agent.cwd,
        coordinatorAgentId: agent.id,
      });
      const summary = `Created DAG Run ${res.snapshot.run.id} ("${res.snapshot.run.title}", status=${res.snapshot.run.status}) with ${res.snapshot.tasks.length} task(s) and ${res.snapshot.gates.length} gate(s).`;
      return {
        text: withReceiptNext(summary, res.next),
        structuredContent: { runId: res.snapshot.run.id, revision: res.snapshot.revision },
      };
    },
  });

  const orchRunStatus = defineAgentTool({
    name: "orch_run_status",
    title: "Inspect orchestration run status",
    description:
      "Read authoritative DAG state, active dispatches, pending Decision Gates, and unread Run Mail. Call after context compaction; do NOT poll while waiting on running workers.",
    input: z.object({
      runId: z.string().optional().describe("Omit to list active runs in this workspace"),
    }),
    async execute({ runId }, { agent }) {
      if (!runId) {
        const runs = await engine.listRuns({
          coordinatorAgentId: agent.id,
          workspaceId: agent.workspaceId ?? undefined,
        });
        if (runs.length === 0) {
          return { text: "No active orchestration runs in this workspace." };
        }
        const lines = runs.map(
          (r) =>
            `- ${r.id} "${r.title}" [${r.status}] tasks=${r.taskCounts.completed}/${r.taskCounts.total} done, ${r.taskCounts.running} running, ${r.pendingGateCount} pending gates`,
        );
        return { text: lines.join("\n"), structuredContent: { runs } };
      }

      const snap = await requireCoordinator(runId, agent.id);
      const taskLines = snap.tasks.map(
        (t) =>
          `  - [${t.slug}] "${t.title}" status=${t.status}${t.blockReason ? ` (${t.blockReason})` : ""}${t.latestSummary ? ` — ${t.latestSummary}` : ""}${t.latestError ? ` — ERROR: ${t.latestError}` : ""}`,
      );
      const gateLines = snap.gates
        .filter((g) => g.status === "pending")
        .map((g) => `  - Gate ${g.id} "${g.title}" [${g.approverPolicy}]: ${g.question}`);
      const unreadMail = snap.mail
        .filter((m) => m.unread)
        .slice(-10)
        .map((m) => `  - Mail #${m.seq} (${m.kind} from ${m.from}, id=${m.id}): ${m.body}`);

      const report = [
        `Run ${snap.run.id} "${snap.run.title}" [${snap.run.status}] (rev ${snap.revision})`,
        "Tasks:",
        ...taskLines,
        ...(gateLines.length > 0 ? ["Pending Gates:", ...gateLines] : []),
        ...(unreadMail.length > 0 ? ["Recent Unread Mail:", ...unreadMail] : []),
      ].join("\n");

      return { text: report, structuredContent: snap };
    },
  });

  const orchRunControl = defineAgentTool({
    name: "orch_run_control",
    title: "Control orchestration run",
    description: "Start, pause, resume, cancel, or archive an orchestration Run.",
    input: z.object({
      clientRequestId: z.string().optional(),
      runId: z.string(),
      action: z.enum(["start", "pause", "resume", "cancel", "archive"]),
    }),
    async execute(input, { agent, paseo }) {
      await requireCoordinator(input.runId, agent.id);
      const res = await engine.controlRun(paseo, input);
      return {
        text: withReceiptNext(
          `Run ${res.snapshot.run.id} -> ${res.snapshot.run.status}.`,
          res.next,
        ),
      };
    },
  });

  const orchTaskMutate = defineAgentTool({
    name: "orch_task_mutate",
    title: "Add, retry, redispatch, or skip DAG tasks",
    description:
      "Dynamically expand the DAG with new tasks/gates ('add'), retry a failed task in place ('retry'), replace it on a new provider/worktree ('redispatch'), or skip it ('skip').",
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
    async execute(input, { agent, paseo }) {
      await requireCoordinator(input.runId, agent.id);
      const res = await engine.mutateTasks(paseo, input);
      return {
        text: withReceiptNext(
          `Applied "${input.action}" on Run ${res.snapshot.run.id} (rev ${res.snapshot.revision}).`,
          res.next,
        ),
      };
    },
  });

  const orchGateDecide = defineAgentTool({
    name: "orch_gate_decide",
    title: "Decide coordinator-eligible gate",
    description:
      "Approve or reject a Decision Gate whose approverPolicy is 'coordinator_or_human'. Gates marked 'human_only' require user approval in the UI.",
    input: z.object({
      clientRequestId: z.string().optional(),
      runId: z.string(),
      gateId: z.string(),
      decision: z.enum(["approve", "reject"]),
      note: z.string().optional(),
    }),
    async execute(input, { agent, paseo }) {
      await requireCoordinator(input.runId, agent.id);
      const res = await engine.decideGate(paseo, {
        ...input,
        callerRole: "coordinator",
      });
      return {
        text: withReceiptNext(`Gate ${input.gateId} ${input.decision}d.`, res.next),
      };
    },
  });

  const orchMailSend = defineAgentTool({
    name: "orch_mail_send",
    title: "Send Run Mail directive",
    description:
      "Send a directive to a worker task/dispatch inside a Run using 'queue' (default), 'steer' (mid-turn injection), or 'interrupt'.",
    input: z.object({
      clientRequestId: z.string().optional(),
      runId: z.string(),
      to: z.string().describe("Target task slug, dispatch ID, or agent ID"),
      subject: z.string().optional(),
      body: z.string().min(1),
      behavior: orchDeliveryBehaviorSchema.optional(),
    }),
    async execute(input, { agent, paseo }) {
      await requireCoordinator(input.runId, agent.id);
      const res = await engine.sendMail(paseo, {
        ...input,
        from: "coordinator",
      });
      return {
        text: withReceiptNext(`Sent Mail #${res.mail.seq} to ${input.to}.`, res.next),
      };
    },
  });

  const orchMailReply = defineAgentTool({
    name: "orch_mail_reply",
    title: "Reply to worker ask mail",
    description: "Answer a blocked worker's question (askMailId) and automatically resume it.",
    input: z.object({
      clientRequestId: z.string().optional(),
      runId: z.string(),
      askMailId: z.string(),
      body: z.string().min(1),
    }),
    async execute(input, { agent, paseo }) {
      await requireCoordinator(input.runId, agent.id);
      const res = await engine.replyMail(paseo, {
        ...input,
        from: "coordinator",
      });
      return {
        text: withReceiptNext(`Answered ${input.askMailId}.`, res.next),
      };
    },
  });

  return [
    orchDelegateInline,
    orchRunCreate,
    orchRunStatus,
    orchRunControl,
    orchTaskMutate,
    orchGateDecide,
    orchMailSend,
    orchMailReply,
  ];
}

export function buildWorkerTools(engine: OrchestrationEngine): AgentToolDefinition[] {
  const orchTaskReport = defineAgentTool({
    name: "orch_task_report",
    title: "Report task outcome to DAG orchestrator",
    description:
      "Mandatory final report for your dispatched task. Call with outcome='completed' when verified, 'progress' for an interim milestone, 'blocked' if stuck, or 'failed' on unrecoverable error.",
    input: z.object({
      outcome: z.enum(["progress", "completed", "blocked", "failed"]),
      summary: z.string().min(1).describe("Concise summary of changes, findings, and verification"),
      headSha: z.string().optional(),
      checks: z.array(orchTaskEvidenceCheckSchema).optional(),
    }),
    async execute(input, { agent, paseo }) {
      const res = await engine.reportWorkerTask(paseo, {
        callerAgentId: agent.id,
        ...input,
      });
      return {
        text: withReceiptNext(
          `Recorded "${input.outcome}" report on Run ${res.snapshot.run.id}.`,
          res.next,
        ),
      };
    },
  });

  const orchMailAsk = defineAgentTool({
    name: "orch_mail_ask",
    title: "Ask coordinator or human a blocking question",
    description:
      "Send a blocking question when requirements are ambiguous. Waits briefly for an immediate reply; otherwise suspends your dispatch cleanly until answered.",
    input: z.object({
      question: z.string().min(1),
    }),
    async execute({ question }, { agent, paseo, signal }) {
      const res = await engine.askWorkerMail(paseo, {
        callerAgentId: agent.id,
        question,
        signal,
      });
      if (res.status === "answered" && res.replyBody) {
        return {
          text: withReceiptNext(`Reply received:\n${res.replyBody}`, res.next),
        };
      }
      return {
        text: withReceiptNext(`Question submitted (${res.askMail.id}).`, res.next),
      };
    },
  });

  const orchGateRequest = defineAgentTool({
    name: "orch_gate_request",
    title: "Request a Decision Gate",
    description:
      "Pause on an explicit human or coordinator approval gate before an irreversible step.",
    input: z.object({
      title: z.string().min(1).max(120),
      question: z.string().min(1),
      options: z.array(z.string()).optional(),
      approverPolicy: orchGateApproverPolicySchema.optional(),
    }),
    async execute(input, { agent, paseo }) {
      const res = await engine.requestWorkerGate(paseo, {
        callerAgentId: agent.id,
        ...input,
      });
      return {
        text: withReceiptNext(`Created Gate ${res.gate.id} ("${res.gate.title}").`, res.next),
      };
    },
  });

  return [orchTaskReport, orchMailAsk, orchGateRequest];
}
