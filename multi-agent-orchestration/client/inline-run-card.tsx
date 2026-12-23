import { useCallback, useState, useEffect } from "react";
import { Pressable, Text, View } from "react-native";
import {
  useAgent,
  usePaseo,
  useWorkspaceLayout,
  type PluginTimelineItemProps,
} from "@getpaseo/plugin/client";
import { StreamedText } from "@getpaseo/plugin/client/ui";
import type {
  InlineSubagentCallCardData,
  OrchRunTimelineCardData,
  OrchTimelineCardTaskItem,
  UserMentionMessageCardData,
} from "../shared/contracts.js";
import { formatElapsedDuration, summarizeTaskStatusCounts } from "../shared/subagent-preview.js";
import { Action, Gate, Message, Status, useStyles, type Styles } from "./ui-primitives.js";

function Elapsed({ s, data }: { s: Styles; data: OrchRunTimelineCardData }) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (data.status !== "running") return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [data.status]);
  return <Text style={s.meta}>{formatElapsedDuration(data.startedAt, data.completedAt, now)}</Text>;
}
function TaskRow({
  task,
  s,
  runId,
  workspaceId,
}: {
  task: OrchTimelineCardTaskItem;
  s: Styles;
  runId: string;
  workspaceId: string | null;
}) {
  const [expanded, setExpanded] = useState<boolean | null>(null);
  const [writing, setWriting] = useState(false);
  const show = expanded ?? Boolean(task.pendingGate || task.pendingAsk || task.error);
  const toggle = useCallback(() => setExpanded(!show), [show]);
  const toggleMessage = useCallback(() => setWriting(!writing), [writing]);
  const layout = useWorkspaceLayout(workspaceId ?? "");
  const sameWorkspace = task.workspaceId === workspaceId;
  const open = useCallback(() => {
    if (sameWorkspace && task.agentId)
      layout.open(
        { panelId: "paseo/agent", params: { agentId: task.agentId } },
        { placement: { type: "beside" } },
      );
    else layout.open({ panelId: "topology" }, { placement: { type: "beside" } });
  }, [layout, sameWorkspace, task.agentId]);
  return (
    <View style={s.divider}>
      <Pressable onPress={toggle} accessibilityRole="button" style={s.column}>
        <View style={s.between}>
          <Text style={s.title}>
            {show ? "▾ " : "▸ "}
            {task.title}
          </Text>
          <Status s={s} value={task.status} />
        </View>
        <Text style={s.meta} numberOfLines={1}>
          {[task.profileName, task.provider, task.worktreeBranch, task.readOnly ? "只读" : null]
            .filter(Boolean)
            .join(" · ")}
        </Text>
      </Pressable>
      {show && (
        <View style={s.column}>
          {task.summary && (
            <Text selectable style={s.text}>
              {task.summary}
            </Text>
          )}
          {task.error && (
            <Text selectable style={s.danger}>
              {task.error}
            </Text>
          )}
          {task.pendingGate && (
            <Gate
              s={s}
              runId={runId}
              gateId={task.pendingGate.gateId}
              question={task.pendingGate.question}
            />
          )}
          {task.pendingAsk && <Text style={s.warning}>{task.pendingAsk.question}</Text>}
          <View style={s.wrap}>
            {task.agentId && (
              <Action s={s} label={sameWorkspace ? "打开会话" : "查看工作区"} onPress={open} />
            )}
            {task.status === "dispatched" && (
              <Action s={s} label="补充指令" onPress={toggleMessage} />
            )}
          </View>
          {(writing || task.pendingAsk) && (
            <Message s={s} runId={runId} askId={task.pendingAsk?.mailId} to={task.slug} />
          )}
        </View>
      )}
    </View>
  );
}
export function OrchRunTimelineCard({
  item,
  theme,
}: PluginTimelineItemProps<OrchRunTimelineCardData>) {
  const data = item.data;
  const s = useStyles(theme);
  const [expanded, setExpanded] = useState(true);
  const toggle = useCallback(() => setExpanded((prev) => !prev), []);
  const layout = useWorkspaceLayout(data.rootWorkspaceId ?? "");
  const open = useCallback(
    () => layout.open({ panelId: "topology" }, { placement: { type: "beside" } }),
    [layout],
  );
  const counts = summarizeTaskStatusCounts(
    data.tasks.map((t) => ({
      status: t.status,
      hasPendingApproval: Boolean(t.pendingGate || t.pendingAsk),
    })),
  );
  return (
    <View style={s.box}>
      <Pressable accessibilityRole="button" onPress={toggle} style={s.column}>
        <View style={s.between}>
          <Text style={s.title}>
            {expanded ? "▾ " : "▸ "}
            {data.title}
          </Text>
          <Status s={s} value={data.status} />
        </View>
        <View style={s.between}>
          <Text style={s.meta}>{counts}</Text>
          <Elapsed s={s} data={data} />
        </View>
      </Pressable>
      {expanded &&
        data.tasks.map((task) => (
          <TaskRow
            key={task.taskId}
            task={task}
            s={s}
            runId={data.runId}
            workspaceId={data.rootWorkspaceId}
          />
        ))}
      {data.rootWorkspaceId && (
        <View style={s.row}>
          <Action s={s} label="查看任务拓扑" onPress={open} />
        </View>
      )}
    </View>
  );
}
export function InlineSubagentCallCard({
  item,
  agentId,
  theme,
}: PluginTimelineItemProps<InlineSubagentCallCardData>) {
  const data = item.data;
  const s = useStyles(theme);
  const [expanded, setExpanded] = useState(false);
  const toggle = useCallback(() => setExpanded((prev) => !prev), []);
  const paseo = usePaseo();
  const workspace = useAgent(agentId, (a) => a.workspaceId);
  const layout = useWorkspaceLayout(workspace ?? "");
  const child = useAgent(data.targetAgentId ?? "", (a) => ({
    status: a.status,
    title: a.title,
    workspaceId: a.workspaceId,
    attention: a.attentionReason,
  }));
  const fallback = data.phase === "streaming" ? "initializing" : "已派发";
  const open = useCallback(() => {
    if (child?.workspaceId === workspace && data.targetAgentId)
      layout.open(
        { panelId: "paseo/agent", params: { agentId: data.targetAgentId } },
        { placement: { type: "beside" } },
      );
    else layout.open({ panelId: "topology" }, { placement: { type: "beside" } });
  }, [child?.workspaceId, workspace, data.targetAgentId, layout]);
  const send = useCallback(
    async (text: string, behavior: "steer" | "queue") => {
      if (data.targetAgentId)
        await paseo.agents.ref(data.targetAgentId).send(text, { activeTurnBehavior: behavior });
    },
    [data.targetAgentId, paseo],
  );
  return (
    <View style={s.box}>
      <Pressable accessibilityRole="button" style={s.between} onPress={toggle}>
        <Text style={s.title}>
          {expanded ? "▾ " : "▸ "}
          {child?.title ?? data.title}
        </Text>
        <Status s={s} value={data.errorText ? "failed" : (child?.status ?? fallback)} />
      </Pressable>
      {data.errorText && <Text style={s.danger}>{data.errorText}</Text>}
      {child?.attention === "permission" && <Text style={s.warning}>等待授权</Text>}
      {expanded && (
        <View style={s.column}>
          <Text style={s.meta}>
            {data.provider} {data.promptPreview}
          </Text>
          {data.targetAgentId && <Action s={s} label="查看子任务" onPress={open} />}
          {data.targetAgentId && <Message s={s} send={send} />}
        </View>
      )}
    </View>
  );
}
export function UserMentionMessageCard({
  item,
  theme,
}: PluginTimelineItemProps<UserMentionMessageCardData>) {
  const s = useStyles(theme);
  const mentions = new Map(item.data.mentions.map((m) => [m.source, m]));
  return (
    <View style={s.column}>
      <View style={s.wrap}>
        {Array.from(mentions.values(), (m) => (
          <Text key={m.source} style={s.chip}>
            @{m.target} {m.modifier}
          </Text>
        ))}
      </View>
      <StreamedText text={item.data.text} phase={item.data.phase} />
    </View>
  );
}
