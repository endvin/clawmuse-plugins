import { WORKER_BRIEF_TASK_MARKER } from "../shared/subagent-preview.js";

/**
 * Concise (< 3,200 bytes) orchestration instructions & structured worker dispatch preamble.
 *
 * Combines:
 * - T3 Code `orchestrationInstructions.ts` (< 4,000 byte limit for Codex compatibility, clear
 *   native vs cross-provider/worktree rules, anti-polling `Next:` discipline)
 * - Orca `orca-dispatch-status-prompt.ts` (explicit human-voiced lead line so Claude Code never
 *   refuses pasted briefs [STA-8200], structured IDs + obligations, standalone `=== TASK ===` line)
 */

export const COORDINATOR_ORCHESTRATION_INSTRUCTIONS = `## Multi-agent orchestration

Ordinary single-file or localized tasks need no orchestration tools — do them directly.

- **Inline target mentions**: When the user writes \`profile:<name>\`, \`model:<provider>/<model>\`, or \`agent:<id>\` (with optional \`+worktree\` or \`+readonly\`), honor those exact targets:
  - For 1-step single or parallel fan-out tasks (with optional downstream review), call \`orch_delegate_inline\`.
  - For multi-stage workflows with dependencies (\`dependsOn\`), file path locks (\`paths\`), or approval checkpoints (\`gates\`), call \`orch_run_create\`.
  - To message an existing \`agent:<id>\`, use \`orch_mail_send\` (inside a Run) or Paseo's agent send tools.
- **Worktree isolation**: Set \`isolation: "worktree"\` whenever parallel workers edit files in the same repository so branches never collide. Set \`readOnly: true\` for reviewers, advisors, and auditors.
- **Never poll**: Do NOT run \`sleep\` loops or repeated status checks. Follow the tool receipt's \`Next:\` line, finish your turn, and wait — Paseo automatically wakes you via Run Mail when workers complete, ask a question, or hit a Decision Gate.
- **Compaction recovery**: After context compaction, call \`orch_run_status\` to reload the authoritative DAG, dispatches, gates, and unread mail.`;

export const WORKER_ORCHESTRATION_INSTRUCTIONS = `## Dispatched worker obligations

You are an orchestrated worker executing a single scoped task in a multi-agent Run.

- Focus strictly on the task after \`=== TASK ===\`. Do NOT spawn sub-runs or unrelated refactors.
- If you hit a genuine requirement ambiguity or blocker that cannot be resolved from the codebase, call \`orch_mail_ask\` and wait for a reply.
- If an irreversible action requires explicit coordinator/human sign-off before proceeding, call \`orch_gate_request\`.
- **Mandatory completion report**: Before ending your final turn, you MUST call \`orch_task_report\` once with \`outcome: "completed" | "blocked" | "failed"\`, a concise summary, and any test/check results. Exiting silently without \`orch_task_report\` marks your dispatch incomplete.`;

export function buildWorkerDispatchPrompt(input: {
  runId: string;
  runTitle: string;
  taskId: string;
  taskSlug: string;
  taskTitle: string;
  dispatchId: string;
  isolation: "local" | "worktree";
  worktreeBranch?: string | null;
  readOnly: boolean;
  upstreamContext?: readonly {
    slug: string;
    title: string;
    summary: string;
    branch?: string | null;
  }[];
  taskPrompt: string;
  continuationInstruction?: string;
}): string {
  const headerLines = [
    "Please carry out this task from my coordinator by following the brief below.",
    "",
    `You are working inside a coordinated multi-agent Run ("${input.runTitle}").`,
    `Your Run ID is: ${input.runId}`,
    `Your Task ID is: ${input.taskId} (${input.taskSlug} — ${input.taskTitle})`,
    `Your Dispatch ID is: ${input.dispatchId}`,
    `Workspace isolation: ${input.isolation}${input.worktreeBranch ? ` (branch: ${input.worktreeBranch})` : ""}`,
    `Access policy: ${input.readOnly ? "READ-ONLY (do NOT edit, create, or delete any files; analysis/review only)" : "Read & Write within assigned scope"}`,
  ];

  if (input.upstreamContext && input.upstreamContext.length > 0) {
    headerLines.push("", "Completed upstream task outputs:");
    for (const up of input.upstreamContext) {
      headerLines.push(
        `- [${up.slug}] ${up.title}${up.branch ? ` (branch: ${up.branch})` : ""}: ${up.summary}`,
      );
    }
  }

  headerLines.push(
    "",
    "When finished, call `orch_task_report` with your final outcome, summary, and verification checks.",
    WORKER_BRIEF_TASK_MARKER,
    input.taskPrompt.trim(),
  );

  if (input.continuationInstruction?.trim()) {
    headerLines.push(
      "",
      "Additional continuation instruction:",
      input.continuationInstruction.trim(),
    );
  }

  if (input.readOnly) {
    headerLines.push(
      "",
      "This is analysis/review only. Do NOT edit, create, or delete any files. Do NOT commit or push.",
    );
  }

  return headerLines.join("\n");
}
