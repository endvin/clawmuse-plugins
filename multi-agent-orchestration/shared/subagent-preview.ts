import type { OrchTaskStatus } from "./contracts.js";

/**
 * Display & preview helpers adapted from:
 * - T3 Code `subagentDisplay.ts` & `subagent-card-presentation.ts` (linear-time Markdown stripping
 *   without quadratic regex backtracking, live elapsed timer, group status counts)
 * - Orca `orca-dispatch-status-prompt.ts` (`=== TASK ===` worker preamble compaction)
 */

export const WORKER_BRIEF_TASK_MARKER = "=== TASK ===";
const CHILD_TASK_BOILERPLATE = /^Child task ended with status\b/i;

/**
 * Linear-time Markdown-to-plain-text stripper (adapted from T3 Code `markdownText`).
 * Avoids quadratic backtracking on unclosed `[` brackets and preserves snake_case identifiers.
 */
export function stripMarkdownToPlainText(markdown: string): string {
  if (!/[[#*`_-]/.test(markdown)) return markdown;
  return markdown
    .replace(
      /!?\[([^\]]+)(?:$|\](\((?:\\.|[^\\()]|\((?:\\.|[^\\()])*\))*\))?)/g,
      (match, label: string, destination?: string) => (destination === undefined ? match : label),
    )
    .replace(/^[ \t]*[-*][ \t]+/gm, "")
    .replace(/^[ \t]{0,3}#{1,6}[ \t]+(?=\S)/gm, "")
    .split(/(`[^`\n]+`)/)
    .map((segment, index) =>
      index % 2 === 1
        ? segment.slice(1, -1)
        : segment
            .replace(/`/g, "")
            .replace(/(?<![\w*\\/])(\*{2,3})(?=[^\s*/])([^\n]+?)(?<=[^\s*/])\1(?![\w*/])/g, "$2")
            .replace(
              /(?<![\w*\\/])([*_])(?=[\p{L}\p{N}"'(])([^*_\n]+?)(?<=[^\s*_/])\1(?![\w*/])/gu,
              "$2",
            ),
    )
    .join("");
}

export function formatOneLinePreview(
  raw: string | null | undefined,
  maxChars = 220,
): string | null {
  if (!raw || CHILD_TASK_BOILERPLATE.test(raw)) return null;
  const plain = stripMarkdownToPlainText(raw).replace(/\s+/gu, " ").trim();
  if (!plain) return null;
  if (plain.length <= maxChars) return plain;
  return `${plain.slice(0, maxChars - 1).trimEnd()}…`;
}

/**
 * Extracts only the authored task body after a standalone `=== TASK ===` delimiter
 * (adapted from Orca `findOrcaDispatchTaskMarkerIndex`), falling back to the raw prompt.
 */
export function extractWorkerTaskBody(prompt: string): string {
  const lines = prompt.split(/\r?\n/);
  const markerLineIdx = lines.findIndex((line) => line.trim() === WORKER_BRIEF_TASK_MARKER);
  if (markerLineIdx === -1) return prompt.trim();
  return lines
    .slice(markerLineIdx + 1)
    .join("\n")
    .trim();
}

export function formatElapsedDuration(
  startedAtIso: string | null | undefined,
  completedAtIso: string | null | undefined,
  nowMs: number,
): string | null {
  if (!startedAtIso) return null;
  const startMs = Date.parse(startedAtIso);
  if (!Number.isFinite(startMs)) return null;
  const endMs = completedAtIso ? Date.parse(completedAtIso) : nowMs;
  if (!Number.isFinite(endMs)) return null;
  const totalSeconds = Math.max(0, Math.floor((endMs - startMs) / 1000));
  if (totalSeconds < 60) return `${totalSeconds}s`;
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  if (minutes < 60) return `${minutes}m ${seconds}s`;
  const hours = Math.floor(minutes / 60);
  const remMinutes = minutes % 60;
  return `${hours}h ${remMinutes}m`;
}

export function summarizeTaskStatusCounts(
  tasks: readonly { status: OrchTaskStatus; hasPendingApproval?: boolean }[],
): string {
  let working = 0;
  let approval = 0;
  let blocked = 0;
  let done = 0;
  let failed = 0;
  let waiting = 0;

  for (const task of tasks) {
    if (task.hasPendingApproval) {
      approval += 1;
    } else if (task.status === "dispatched") {
      working += 1;
    } else if (task.status === "blocked") {
      blocked += 1;
    } else if (task.status === "completed") {
      done += 1;
    } else if (task.status === "failed") {
      failed += 1;
    } else if (task.status === "pending" || task.status === "ready") {
      waiting += 1;
    }
  }

  const parts: string[] = [];
  if (working > 0) parts.push(`${working} 项执行中`);
  if (approval > 0) parts.push(`${approval} 项待确认`);
  if (blocked > 0) parts.push(`${blocked} 项阻塞`);
  if (done > 0) parts.push(`${done} 项完成`);
  if (failed > 0) parts.push(`${failed} 项失败`);
  if (waiting > 0) parts.push(`${waiting} 项排队`);
  return parts.join(" · ") || `${tasks.length} 项任务`;
}

export interface DagTierNode {
  readonly id: string;
  readonly dependsOn: readonly string[];
}

/**
 * Groups DAG tasks into topological execution tiers (Tier 1, Tier 2, ...) for visual rendering.
 */
export function computeTopologicalTiers<T extends DagTierNode>(tasks: readonly T[]): T[][] {
  if (tasks.length === 0) return [];
  const byId = new Map(tasks.map((task) => [task.id, task]));
  const memoDepth = new Map<string, number>();
  const visiting = new Set<string>();

  function depthOf(id: string): number {
    const cached = memoDepth.get(id);
    if (cached !== undefined) return cached;
    if (visiting.has(id)) return 0;
    visiting.add(id);
    const node = byId.get(id);
    let depth = 0;
    if (node) {
      for (const depId of node.dependsOn) {
        if (byId.has(depId)) {
          depth = Math.max(depth, depthOf(depId) + 1);
        }
      }
    }
    visiting.delete(id);
    memoDepth.set(id, depth);
    return depth;
  }

  const tiers = new Map<number, T[]>();
  let maxDepth = 0;
  for (const task of tasks) {
    const d = depthOf(task.id);
    maxDepth = Math.max(maxDepth, d);
    const bucket = tiers.get(d);
    if (bucket) bucket.push(task);
    else tiers.set(d, [task]);
  }

  const ordered: T[][] = [];
  for (let level = 0; level <= maxDepth; level += 1) {
    const group = tiers.get(level);
    if (group && group.length > 0) ordered.push(group);
  }
  return ordered;
}
