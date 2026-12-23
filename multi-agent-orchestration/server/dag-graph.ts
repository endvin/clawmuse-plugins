import type { OrchGateRecord, OrchTaskRecord } from "../shared/contracts.js";

/**
 * Pure DAG topology validation, path-scope overlap mutex, failure propagation,
 * and ready-set state transition reducer.
 */

export interface DagEdgeNode {
  readonly id: string;
  readonly slug?: string;
  readonly dependsOn: readonly string[];
}

/**
 * 3-color DFS cycle detection. Returns the cycle node ID chain when a cycle exists, or `null`.
 */
export function detectDagCycle(nodes: readonly DagEdgeNode[]): string[] | null {
  const byId = new Map(nodes.map((node) => [node.id, node]));
  // 0 = unvisited, 1 = visiting, 2 = visited
  const color = new Map<string, 0 | 1 | 2>();
  const stack: string[] = [];

  for (const node of nodes) {
    for (const depId of node.dependsOn) {
      if (!byId.has(depId)) {
        throw new Error(
          `Unknown dependency "${depId}" referenced by task "${node.slug ?? node.id}".`,
        );
      }
    }
  }

  function dfs(id: string): string[] | null {
    color.set(id, 1);
    stack.push(id);
    const current = byId.get(id);
    for (const depId of current?.dependsOn ?? []) {
      const depState = color.get(depId) ?? 0;
      if (depState === 1) {
        const cycleStart = stack.indexOf(depId);
        return [...stack.slice(cycleStart), depId];
      }
      if (depState === 0) {
        const found = dfs(depId);
        if (found) return found;
      }
    }
    stack.pop();
    color.set(id, 2);
    return null;
  }

  for (const node of nodes) {
    if ((color.get(node.id) ?? 0) === 0) {
      const cycle = dfs(node.id);
      if (cycle) return cycle;
    }
  }
  return null;
}

function normalizeScopePath(rawPath: string): string {
  const normalized = rawPath
    .trim()
    .replace(/\\/gu, "/")
    .replace(/^\.\/+/u, "")
    .replace(/\/+$/u, "");
  return normalized || ".";
}

/**
 * Checks whether two declared file/directory path scopes overlap (e.g. `packages/server/src/auth`
 * and `packages/server/src/auth/token.ts`), preventing concurrent workers from editing colliding paths.
 */
export function hasPathScopeOverlap(
  leftPaths: readonly string[],
  rightPaths: readonly string[],
): boolean {
  if (leftPaths.length === 0 || rightPaths.length === 0) return false;
  const leftNorm = leftPaths.map(normalizeScopePath);
  const rightNorm = rightPaths.map(normalizeScopePath);

  for (const left of leftNorm) {
    for (const right of rightNorm) {
      if (left === "." || right === "." || left === "*" || right === "*") return true;
      if (left === right) return true;
      const leftPrefix = left.endsWith("/*") ? left.slice(0, -2) : left;
      const rightPrefix = right.endsWith("/*") ? right.slice(0, -2) : right;
      if (
        leftPrefix === rightPrefix ||
        rightPrefix.startsWith(`${leftPrefix}/`) ||
        leftPrefix.startsWith(`${rightPrefix}/`)
      ) {
        return true;
      }
    }
  }
  return false;
}

function dependencyOrder(tasks: readonly OrchTaskRecord[], working: Map<string, OrchTaskRecord>) {
  // Compute topological processing order (dependencies before dependents).
  const orderedIds: string[] = [];
  const visited = new Set<string>();
  function visit(id: string): void {
    if (visited.has(id)) return;
    visited.add(id);
    const task = working.get(id);
    if (!task) return;
    for (const depId of task.dependsOn) visit(depId);
    orderedIds.push(id);
  }
  for (const task of tasks) visit(task.id);

  return orderedIds;
}

const TERMINAL_SATISFIED_STATUSES = new Set(["completed", "skipped"]);

/**
 * Reconciles every non-terminal, non-dispatched task's `status`, `blockReason`, and `blockedByTaskIds`
 * deterministically from its upstream task states, gate states, and active sibling path locks.
 */
export function reconcileDagTaskStates(input: {
  tasks: readonly OrchTaskRecord[];
  gates: readonly OrchGateRecord[];
  nowIso: string;
}): OrchTaskRecord[] {
  const gateById = new Map(input.gates.map((gate) => [gate.id, gate]));
  const gateBySlug = new Map(input.gates.map((gate) => [gate.slug, gate]));

  // Clone mutable copies so multi-hop upstream failures propagate in topological order.
  const working = new Map<string, OrchTaskRecord>(
    input.tasks.map((task) => [task.id, { ...task }]),
  );

  const orderedIds = dependencyOrder(input.tasks, working);
  // Active dispatched tasks hold path mutex locks.
  const activeDispatchedTasks = input.tasks.filter(
    (task) => task.status === "dispatched" || task.blockReason === "worker_blocked",
  );

  function applyUpstreams(id: string, task: OrchTaskRecord): boolean {
    const failedUpstreams = task.dependsOn.filter((depId) => {
      const dep = working.get(depId);
      return (
        dep &&
        (dep.status === "failed" ||
          dep.status === "canceled" ||
          dep.blockReason === "upstream_failed")
      );
    });
    if (failedUpstreams.length) {
      working.set(id, {
        ...task,
        status: "blocked",
        blockReason: "upstream_failed",
        blockedByTaskIds: failedUpstreams,
        updatedAt: input.nowIso,
      });
      return true;
    }
    if (
      !task.dependsOn.every((depId) =>
        TERMINAL_SATISFIED_STATUSES.has(working.get(depId)?.status ?? ""),
      )
    ) {
      working.set(id, {
        ...task,
        status: "pending",
        blockReason: null,
        blockedByTaskIds: [],
        updatedAt: input.nowIso,
      });
      return true;
    }
    return false;
  }
  function applyGates(id: string, task: OrchTaskRecord) {
    // 2. All upstream tasks are satisfied. Check Decision Gates (`gatedBy` or gates bound to `task.id`).
    const relevantGates: OrchGateRecord[] = [];
    for (const ref of task.gatedBy) {
      const gate = gateById.get(ref) ?? gateBySlug.get(ref);
      if (gate) relevantGates.push(gate);
    }
    for (const gate of input.gates) {
      if (
        gate.taskId === task.id &&
        gate.origin.kind === "declarative" &&
        !relevantGates.some((existing) => existing.id === gate.id)
      ) {
        relevantGates.push(gate);
      }
    }

    const rejectedGate = relevantGates.find((gate) => gate.status === "rejected");
    if (rejectedGate) {
      working.set(id, {
        ...task,
        status: "failed",
        blockReason: null,
        blockedByTaskIds: [],
        latestError: `Decision gate "${rejectedGate.title}" was rejected${rejectedGate.decisionNote ? `: ${rejectedGate.decisionNote}` : "."}`,
        completedAt: input.nowIso,
        updatedAt: input.nowIso,
      });
      return true;
    }

    const pendingGate = relevantGates.find((gate) => gate.status === "pending");
    if (pendingGate) {
      if (task.status !== "blocked" || task.blockReason !== "awaiting_gate") {
        working.set(id, {
          ...task,
          status: "blocked",
          blockReason: "awaiting_gate",
          blockedByTaskIds: [],
          updatedAt: input.nowIso,
        });
      }
      return true;
    }

    return false;
  }

  for (const id of orderedIds) {
    const task = working.get(id)!;
    // Dispatched or terminal tasks keep their state; only `worker_blocked` stays blocked until reply/permission.
    if (!["pending", "ready", "blocked"].includes(task.status)) continue;
    if (task.status === "blocked" && task.blockReason === "worker_blocked") {
      continue;
    }

    if (applyUpstreams(id, task)) continue;
    if (applyGates(id, task)) continue;
    // 3. Check path-scope mutex overlap against currently dispatched tasks.
    const collidingActive = activeDispatchedTasks.filter(
      (active) => active.id !== task.id && hasPathScopeOverlap(task.paths, active.paths),
    );
    if (collidingActive.length > 0) {
      const collidingIds = collidingActive.map((item) => item.id);
      if (
        task.status !== "blocked" ||
        task.blockReason !== "path_conflict" ||
        task.blockedByTaskIds.join(",") !== collidingIds.join(",")
      ) {
        working.set(id, {
          ...task,
          status: "blocked",
          blockReason: "path_conflict",
          blockedByTaskIds: collidingIds,
          updatedAt: input.nowIso,
        });
      }
      continue;
    }

    // 4. Task is ready for dispatch!
    if (task.status !== "ready" || task.blockReason !== null || task.blockedByTaskIds.length > 0) {
      working.set(id, {
        ...task,
        status: "ready",
        blockReason: null,
        blockedByTaskIds: [],
        updatedAt: input.nowIso,
      });
    }
  }

  return input.tasks.map((original) => working.get(original.id)!);
}
