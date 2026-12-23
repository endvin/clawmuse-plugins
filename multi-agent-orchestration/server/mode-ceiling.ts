import type { PluginHookEvents } from "@getpaseo/plugin/server";

/**
 * Runtime mode ceiling & read-only permission gate.
 *
 * Adapted from T3 Code `delegatedTaskModes.ts` (`runtimeModeRank` + `resolveRuntimeMode`):
 * - Child workers never escalate above their coordinator's runtime mode ceiling.
 * - When a target provider does not offer the exact mode, `"inherit"` steps down to the broadest
 *   supported mode at or below the parent's ceiling.
 * - Read-only workers (`readOnly: true`) enforce a hard permission filter rejecting mutating tools.
 */

export function modePrivilegeRank(modeId: string | null | undefined): number {
  const normalized = (modeId ?? "").trim().toLowerCase();
  if (!normalized) return 1;
  if (normalized === "plan" || normalized === "read-only" || normalized === "readonly") {
    return 0;
  }
  if (
    normalized === "default" ||
    normalized === "approval-required" ||
    normalized === "ask" ||
    normalized === "auto"
  ) {
    return 1;
  }
  if (
    normalized === "accept-edits" ||
    normalized === "acceptedits" ||
    normalized === "auto-accept-edits" ||
    normalized === "build"
  ) {
    return 2;
  }
  if (normalized === "auto-review") {
    return 3;
  }
  if (
    normalized === "full-access" ||
    normalized === "bypasspermissions" ||
    normalized === "allow-all" ||
    normalized === "full" ||
    normalized === "yolo"
  ) {
    return 4;
  }
  return 1;
}

export interface AvailableProviderMode {
  readonly id: string;
  readonly isUnattended?: boolean;
}

export function resolveChildModeWithinCeiling(input: {
  parentModeId: string | null | undefined;
  requestedModeId?: string | null;
  readOnly?: boolean;
  availableModes: readonly AvailableProviderMode[];
}): string | undefined {
  const ceiling = input.readOnly ? 0 : modePrivilegeRank(input.parentModeId);
  const rank = (mode: AvailableProviderMode) =>
    mode.isUnattended ? 4 : modePrivilegeRank(mode.id);
  const requested = input.requestedModeId;
  if (requested) {
    const mode = input.availableModes.find((m) => m.id === requested);
    if (!mode || rank(mode) > ceiling)
      throw new Error("Unsupported worker mode or exceeds coordinator mode ceiling: " + requested);
    return requested;
  }
  if (!input.availableModes.length && ceiling === 1 && !input.parentModeId) return undefined;
  const eligible = input.availableModes.filter((m) => rank(m) <= ceiling);
  const chosen =
    eligible.find((m) => m.id === input.parentModeId) ??
    eligible.sort((a, b) => rank(b) - rank(a))[0];
  if (!chosen) throw new Error("Provider has no mode within the requested permission ceiling.");
  return chosen.id;
}

// A provider can ask for sandbox escape even for apparently benign commands.
// Never infer permission from a tool name or shell text.
export function evaluateReadOnlyWorkerPermission(): PluginHookEvents["agent.permission.after"]["resolution"] {
  return { behavior: "deny", message: "Read-only review cannot grant additional permissions." };
}
