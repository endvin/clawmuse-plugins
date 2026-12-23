/**
 * Shared target-mention parser for `profile:<id>`, `model:<provider>/<model>`,
 * and `agent:<id>` tokens (with optional `+worktree` or `+readonly` modifiers).
 *
 * Pure TypeScript without Node or React dependencies so both client renderers and
 * server hooks share identical parsing rules.
 */

export type SharedMentionModifier = "worktree" | "readonly";

export interface ParsedPromptTargetMention {
  readonly kind: "profile" | "model" | "agent";
  readonly target: string;
  readonly modifier?: SharedMentionModifier;
  readonly source: string;
  readonly start: number;
  readonly end: number;
}

const SENTENCE_PUNCTUATION = ".;:!?";
const CLOSING_BRACKETS: Readonly<Record<string, string>> = { ")": "(", "]": "[" };

export function trimBalancedMentionSlug(slug: string): string {
  let end = slug.length;
  const open: string[] = [];
  for (let index = 0; index < end; index += 1) {
    const char = slug[index]!;
    const opening = CLOSING_BRACKETS[char];
    if (char === "(" || char === "[") {
      open.push(char);
    } else if (opening !== undefined && open.pop() !== opening) {
      end = index;
    }
  }
  while (end > 0 && SENTENCE_PUNCTUATION.includes(slug[end - 1]!)) {
    end -= 1;
  }
  return slug.slice(0, end);
}

const TARGET_MENTION_REGEX =
  /(?<![^\s,，、；。！？(["'“‘（【])(profile|model|agent):([^\s,"'”’）】，。；！？、]+)/gu;

export function collectTargetMentions(text: string): readonly ParsedPromptTargetMention[] {
  if (!text.includes("profile:") && !text.includes("model:") && !text.includes("agent:")) {
    return [];
  }
  const occurrences: ParsedPromptTargetMention[] = [];
  for (const match of text.matchAll(TARGET_MENTION_REGEX)) {
    const kind = match[1] as "profile" | "model" | "agent";
    const trimmed = trimBalancedMentionSlug(match[2]!);
    if (!trimmed) continue;

    let target = trimmed;
    let modifier: SharedMentionModifier | undefined;
    if (target.endsWith("+worktree")) {
      modifier = "worktree";
      target = target.slice(0, -"+worktree".length);
    } else if (target.endsWith("+wt")) {
      modifier = "worktree";
      target = target.slice(0, -"+wt".length);
    } else if (target.endsWith("+readonly")) {
      modifier = "readonly";
      target = target.slice(0, -"+readonly".length);
    } else if (target.endsWith("+ro")) {
      modifier = "readonly";
      target = target.slice(0, -"+ro".length);
    }

    if (!target) continue;
    if (kind === "model" && !target.includes("/")) continue;

    const start = match.index;
    const end = start + kind.length + 1 + trimmed.length;
    occurrences.push({
      kind,
      target,
      ...(modifier ? { modifier } : {}),
      source: text.slice(start, end),
      start,
      end,
    });
  }
  return occurrences;
}

/**
 * Detects direct parallel fan-out prompts:
 * - `/fanout model:codex/gpt-5.4+worktree model:claude/claude-opus-4-6+worktree <task>`
 * - `>> profile:ui-work+worktree model:codex/gpt-5.4+worktree <task>`
 */
export function parseDirectFanoutPrompt(text: string): {
  readonly targets: readonly ParsedPromptTargetMention[];
  readonly taskBody: string;
} | null {
  const trimmed = text.trim();
  let rest = "";
  if (/^\/fanout\s+/iu.test(trimmed)) {
    rest = trimmed.replace(/^\/fanout\s+/iu, "");
  } else if (/^>>\s+/u.test(trimmed)) {
    rest = trimmed.replace(/^>>\s+/u, "");
  } else {
    return null;
  }

  const mentions = collectTargetMentions(rest).filter(
    (item) => item.kind === "profile" || item.kind === "model",
  );
  if (mentions.length === 0) return null;

  // Strip leading contiguous mentions to isolate the shared task body.
  let cursor = 0;
  const leadingTargets: ParsedPromptTargetMention[] = [];
  for (const mention of mentions) {
    const gap = rest.slice(cursor, mention.start);
    if (cursor === 0 ? gap.trim().length > 0 : !/^[\s,，、/+&]*$/u.test(gap)) {
      break;
    }
    leadingTargets.push(mention);
    cursor = mention.end;
  }

  if (!leadingTargets.length) return null;
  const taskBody = rest.slice(cursor).trim();
  if (!taskBody) return null;

  return {
    targets: leadingTargets,
    taskBody,
  };
}
