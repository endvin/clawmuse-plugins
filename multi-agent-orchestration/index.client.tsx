import type { PluginClientContext } from "@getpaseo/plugin/client";
import {
  inlineSubagentCallCardSchema,
  orchRunTimelineCardSchema,
  userMentionMessageCardSchema,
} from "./shared/contracts.js";
import { collectTargetMentions } from "./shared/mentions.js";
import { extractWorkerTaskBody, formatOneLinePreview } from "./shared/subagent-preview.js";
import {
  InlineSubagentCallCard,
  OrchRunTimelineCard,
  UserMentionMessageCard,
} from "./client/inline-run-card.js";
import { AgentTopologyPanel, WorkspaceTopologyPanel } from "./client/topology-panel.js";

function isCreateAgentToolName(name: string): boolean {
  const normalized = name.trim().toLowerCase();
  return (
    normalized === "create_agent" ||
    normalized === "paseo_create_agent" ||
    normalized.endsWith("__create_agent") ||
    normalized.endsWith(".create_agent")
  );
}

function readRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function readStringField(record: Record<string, unknown> | null, key: string): string | null {
  const raw = record?.[key];
  return typeof raw === "string" && raw.trim().length > 0 ? raw.trim() : null;
}

export default function contribute(client: PluginClientContext) {
  const cleanups: Array<() => void> = [];

  // Workspace & Agent Topology Panels (Desktop Split-Pane + Mobile Sheet)
  cleanups.push(
    client.addWorkspacePanel({
      id: "topology",
      title: "Topology",
      icon: "GitFork",
      locations: ["workspace", "explorer"],
      Component: WorkspaceTopologyPanel,
    }),
  );

  cleanups.push(
    client.addAgentPanel({
      id: "agent-topology",
      title: "Topology",
      icon: "GitFork",
      locations: ["workspace", "explorer"],
      Component: AgentTopologyPanel,
    }),
  );

  cleanups.push(
    client.addCommandCenterItem({
      id: "open-topology",
      title: "打开编排拓扑与 DAG 面板 (Topology)",
      icon: "GitFork",
      keywords: ["topology", "dag", "orchestration", "subagents", "拓扑", "编排", "子任务"],
      context: "workspace",
      onSelect({ workspaceLayout }) {
        workspaceLayout.open({ panelId: "topology" }, { placement: { type: "beside" } });
      },
    }),
  );

  cleanups.push(
    client.addSlashCommand({
      name: "topology",
      description: "在分屏或抽屉中打开多智能体编排拓扑与 DAG 面板",
      context: "workspace",
      argumentHint: "",
      onSubmit({ workspaceLayout }) {
        workspaceLayout.open({ panelId: "topology" }, { placement: { type: "beside" } });
      },
    }),
  );

  // Main Chat Stream Inline Renderers & Transformers
  cleanups.push(
    client.addTimelineRenderer({
      kind: "orch-run-card",
      version: 1,
      schema: orchRunTimelineCardSchema,
      Component: OrchRunTimelineCard,
    }),
  );

  cleanups.push(
    client.addTimelineRenderer({
      kind: "inline-subagent-call",
      version: 1,
      schema: inlineSubagentCallCardSchema,
      Component: InlineSubagentCallCard,
    }),
  );

  cleanups.push(
    client.addTimelineRenderer({
      kind: "user-mention-message",
      version: 1,
      schema: userMentionMessageCardSchema,
      Component: UserMentionMessageCard,
    }),
  );

  // Upgrade standard Paseo `create_agent` tool calls into rich live inline Subagent Disclosure Cards
  cleanups.push(
    client.addTimelineTransformer({
      id: "inline-create-agent-card",
      query: { itemType: "tool_call" },
      transform({ item, phase }) {
        if (!isCreateAgentToolName(item.name)) return undefined;
        const detailObj = readRecord(item.detail);
        const inputObj = readRecord(detailObj?.input);
        const output =
          typeof detailObj?.output === "string"
            ? (() => {
                try {
                  return readRecord(JSON.parse(detailObj.output));
                } catch {
                  return null;
                }
              })()
            : readRecord(detailObj?.output);

        const outputObj = readRecord(output?.structuredContent) ?? output;
        if (item.status === "completed" && !readStringField(outputObj, "agentId")) return undefined;
        const title =
          readStringField(inputObj, "title") ??
          readStringField(outputObj, "title") ??
          "Delegated subagent";
        const rawPrompt =
          readStringField(inputObj, "initialPrompt") ?? readStringField(inputObj, "prompt");
        const cleanPrompt = rawPrompt ? extractWorkerTaskBody(rawPrompt) : null;

        return {
          items: [
            {
              type: "plugin",
              kind: "inline-subagent-call",
              version: 1,
              data: {
                toolName: item.name,
                phase,
                title,
                targetAgentId: readStringField(outputObj, "agentId"),
                targetWorkspaceId:
                  readStringField(outputObj, "workspaceId") ??
                  readStringField(inputObj, "workspaceId"),
                provider: readStringField(inputObj, "provider"),
                promptPreview: formatOneLinePreview(cleanPrompt, 200),
                errorText:
                  typeof item.error === "string"
                    ? item.error
                    : readStringField(readRecord(item.error), "message"),
              },
            },
          ],
        };
      },
    }),
  );

  // Render clean `@profile` / `@model` / `@agent` target mention chips on user messages
  cleanups.push(
    client.addTimelineTransformer({
      id: "user-target-mention-chips",
      query: { itemType: "user_message" },
      transform({ item, phase }) {
        if (item.images?.length) return undefined;
        // Strip internal `<resolved_target_mentions>` / `<orchestration_direct_fanout>` envelopes if echoed
        const cleanText = item.text
          .replace(/\n*<resolved_target_mentions>[\s\S]*?<\/resolved_target_mentions>/gu, "")
          .replace(/\n*<orchestration_direct_fanout[\s\S]*?<\/orchestration_direct_fanout>/gu, "");
        const mentions = collectTargetMentions(cleanText);
        if (mentions.length === 0) return undefined;

        return {
          items: [
            {
              type: "plugin",
              kind: "user-mention-message",
              version: 1,
              data: {
                text: cleanText,
                phase,
                mentions: mentions.map((m) => ({
                  kind: m.kind,
                  target: m.target,
                  modifier: m.modifier ?? null,
                  source: m.source,
                })),
              },
            },
          ],
        };
      },
    }),
  );

  return () => {
    for (const stop of cleanups) stop();
  };
}
