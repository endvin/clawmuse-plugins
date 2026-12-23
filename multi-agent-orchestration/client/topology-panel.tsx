import { useCallback, useEffect, useMemo, useState } from "react";
import { Pressable, Text, View } from "react-native";
import {
  usePaseo,
  useRpc,
  useSubscription,
  useWorkspace,
  useWorkspaceLayout,
  type PluginWorkspacePanelProps,
  type PluginAgentPanelProps,
} from "@getpaseo/plugin/client";
import { ScrollView, TextInput } from "@getpaseo/plugin/client/ui";
import {
  controlRunRpc,
  delegateTargetsRpc,
  mutateTaskRpc,
  subscribeOrchUpdatesRpc,
  type OrchRunSnapshot,
  type OrchRunSummary,
  type OrchTaskRecord,
} from "../shared/contracts.js";
import { computeTopologicalTiers } from "../shared/subagent-preview.js";
import {
  Action,
  Gate,
  Message,
  Status,
  useOperation,
  useStyles,
  type Styles,
} from "./ui-primitives.js";

type Panel = Pick<PluginWorkspacePanelProps, "theme" | "workspaceId" | "navigation"> & {
  focusedAgentId?: string;
};
type OpenAgent = (agentId: string, workspaceId?: string | null) => void;
interface RunProps {
  s: Styles;
  snapshot: OrchRunSnapshot;
  open: OpenAgent;
}
interface AdHocSubagentNode {
  readonly id: string;
  readonly title: string;
  readonly provider: string;
  readonly model: string | null;
  readonly status: string;
  readonly workspaceId: string | null;
  readonly parentAgentId: string | null;
}

function SessionRow({
  node,
  s,
  open,
  titles,
}: {
  node: AdHocSubagentNode;
  s: Styles;
  open: OpenAgent;
  titles: Map<string, string>;
}) {
  const parent = node.parentAgentId;
  const show = useCallback(
    () => open(node.id, node.workspaceId),
    [open, node.id, node.workspaceId],
  );
  return (
    <Pressable key={node.id} onPress={show} accessibilityRole="button" style={s.divider}>
      <View style={s.between}>
        <Text style={s.title}>
          {parent ? "↳ " : ""}
          {node.title}
        </Text>
        <Status s={s} value={node.status} />
      </View>
      <Text style={s.meta}>
        {node.model ?? node.provider}
        {parent ? " · 来自 " + (titles.get(parent) ?? parent.slice(0, 8)) : ""}
      </Text>
    </Pressable>
  );
}
function Sessions({
  workspaceId,
  focusedAgentId,
  open,
  s,
}: {
  workspaceId: string;
  focusedAgentId?: string;
  open: OpenAgent;
  s: Styles;
}) {
  const paseo = usePaseo();
  const [adHocAgents, setAdHocAgents] = useState<AdHocSubagentNode[]>([]);
  // Also observe ad-hoc Paseo subagents in this workspace so Topology always reflects non-DAG subagents too.
  useEffect(() => {
    let cancelled = false;
    async function loadWorkspaceAgents() {
      try {
        const res = await paseo.agents.list({ scope: "active", page: { limit: 200 } });
        if (cancelled) return;
        const nodes: AdHocSubagentNode[] = [];
        for (const entry of res.entries) {
          const snap = entry.agent;
          if (snap.archivedAt) continue;
          const parentId = snap.labels?.["paseo.parent-agent-id"] ?? null;
          if (snap.workspaceId === workspaceId || (focusedAgentId && parentId === focusedAgentId)) {
            nodes.push({
              id: snap.id,
              title: snap.title ?? `${snap.provider} (${snap.id.slice(0, 7)})`,
              provider: snap.provider,
              model: snap.model ?? null,
              status: snap.status,
              workspaceId: snap.workspaceId ?? null,
              parentAgentId: parentId,
            });
          }
        }
        setAdHocAgents(nodes);
      } catch {
        // Ignore transient disconnect
      }
    }
    void loadWorkspaceAgents();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const stop = paseo.agents.subscribe(() => {
      if (!timer)
        timer = setTimeout(() => {
          timer = undefined;
          void loadWorkspaceAgents();
        }, 500);
    });
    return () => {
      stop();
      clearTimeout(timer);
      cancelled = true;
    };
  }, [focusedAgentId, paseo, workspaceId]);

  const titles = new Map(adHocAgents.map((a) => [a.id, a.title]));
  return (
    <View style={s.box}>
      <Text style={s.title}>工作区会话 · {adHocAgents.length}</Text>
      {adHocAgents.map((node) => {
        return <SessionRow key={node.id} node={node} titles={titles} s={s} open={open} />;
      })}
    </View>
  );
}

function Launcher({
  s,
  workspaceId,
  focusedAgentId,
  select,
}: {
  s: Styles;
  workspaceId: string;
  focusedAgentId?: string;
  select: (id: string) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const [models, setModels] = useState("");
  const [prompt, setPrompt] = useState("");
  const directory = useWorkspace(workspaceId, (w) => w.directory);
  const delegate = useRpc(delegateTargetsRpc);
  const { busy, run } = useOperation();
  const toggle = useCallback(() => setExpanded((prev) => !prev), []);
  const targets = useMemo(
    () =>
      models
        .split(/[,，\s]+/)
        .filter(Boolean)
        .map((token) => {
          if (token.startsWith("@") || token.startsWith("profile:"))
            return {
              profileName: token.replace(/^(?:@|profile:)/, ""),
              isolation: "worktree" as const,
            };
          return { provider: token.replace(/^model:/, ""), isolation: "worktree" as const };
        }),
    [models],
  );
  const launch = useCallback(
    () =>
      run(async () => {
        const result = await delegate({
          workspaceId,
          cwd: directory ?? undefined,
          coordinatorAgentId: focusedAgentId,
          targets,
          prompt: prompt.trim(),
        });
        select(result.snapshot.run.id);
        if (result.snapshot.run.status === "failed")
          throw new Error(
            result.snapshot.tasks.find((t) => t.latestError)?.latestError ?? "任务派发失败",
          );
        setExpanded(false);
        setPrompt("");
      }),
    [run, delegate, workspaceId, directory, focusedAgentId, targets, prompt, select],
  );
  return (
    <View style={s.column}>
      <View style={s.between}>
        <Text style={s.section}>任务拓扑</Text>
        <Action
          s={s}
          label={expanded ? "收起" : "＋ 并行任务"}
          primary={!expanded}
          onPress={toggle}
        />
      </View>
      {expanded && (
        <View style={s.box}>
          <Text style={s.title}>每个目标使用独立的 Git 工作树</Text>
          <Text style={s.meta}>输入模型或 @配置名，多个目标用逗号分隔。</Text>
          <TextInput
            style={s.input}
            value={models}
            onChangeText={setModels}
            placeholder="codex, claude, @review"
          />
          <TextInput
            style={s.input}
            value={prompt}
            onChangeText={setPrompt}
            multiline
            placeholder="描述要并行执行的任务"
          />
          <Action
            s={s}
            label={busy ? "派发中…" : "派发任务"}
            primary
            onPress={launch}
            disabled={busy || !prompt.trim() || !directory || !targets.length}
          />
        </View>
      )}
    </View>
  );
}

function RunControls({ s, snapshot }: { s: Styles; snapshot: OrchRunSnapshot }) {
  const control = useRpc(controlRunRpc);
  const { busy, run } = useOperation();
  const { id, status } = snapshot.run;
  const action = status === "running" ? "pause" : "resume";
  const label = status === "running" ? "暂停派发" : "开始派发";
  const toggle = useCallback(
    () => run(() => control({ runId: id, action })),
    [run, control, id, action],
  );
  const cancel = useCallback(
    () => run(() => control({ runId: id, action: "cancel" })),
    [run, control, id],
  );
  const archive = useCallback(
    () => run(() => control({ runId: id, action: "archive" })),
    [run, control, id],
  );
  if (["completed", "failed", "canceled"].includes(status))
    return <Action s={s} label="归档" disabled={busy} onPress={archive} />;
  return (
    <View style={s.wrap}>
      <Action s={s} label={label} disabled={busy} onPress={toggle} />
      <Action s={s} label="取消任务" disabled={busy} onPress={cancel} />
    </View>
  );
}

function TaskDetails({ s, snapshot, open, task }: RunProps & { task: OrchTaskRecord }) {
  const dispatch = snapshot.dispatches.find((d) => d.id === task.activeDispatchId);
  const mutate = useRpc(mutateTaskRpc);
  const { busy, run } = useOperation();
  const runId = snapshot.run.id;
  const retry = useCallback(
    () => run(() => mutate({ runId, taskIdOrSlug: task.id, action: "retry" })),
    [run, mutate, runId, task.id],
  );
  const skip = useCallback(
    () =>
      run(() => mutate({ runId, taskIdOrSlug: task.id, action: "skip", unblockDownstream: true })),
    [run, mutate, runId, task.id],
  );
  const jump = useCallback(() => {
    if (dispatch?.agentId) open(dispatch.agentId, dispatch.workspaceId);
  }, [dispatch, open]);
  const canRetry =
    ["failed", "blocked", "canceled"].includes(task.status) && snapshot.run.status !== "canceled";
  const reasons = {
    awaiting_gate: "等待审批",
    path_conflict: "等待其他任务释放文件",
    upstream_failed: "上游任务失败",
    worker_blocked: "等待答复或授权",
  };
  return (
    <View style={s.column}>
      <Text style={s.meta}>
        {[task.profileName, task.provider, dispatch?.worktreeBranch, task.readOnly ? "只读" : null]
          .filter(Boolean)
          .join(" · ")}
      </Text>
      {task.blockReason && <Text style={s.warning}>{reasons[task.blockReason]}</Text>}
      <Text style={s.text} selectable>
        {task.prompt}
      </Text>
      {task.latestSummary && (
        <Text style={s.text} selectable>
          {task.latestSummary}
        </Text>
      )}
      {task.latestError && (
        <Text style={s.danger} selectable>
          {task.latestError}
        </Text>
      )}
      {task.headSha && (
        <Text selectable style={s.meta}>
          {task.headSha}
        </Text>
      )}
      {task.checks.map((check) => (
        <Text key={check.name} style={s.meta}>
          {check.name} · {check.status}
        </Text>
      ))}
      <View style={s.wrap}>
        {dispatch?.agentId && <Action s={s} label="打开会话" onPress={jump} />}
        {canRetry && <Action s={s} label="重新派发" disabled={busy} onPress={retry} />}
        {canRetry && <Action s={s} label="跳过并放行下游" disabled={busy} onPress={skip} />}
      </View>
      {task.status === "dispatched" && <Message s={s} runId={runId} to={task.slug} />}
    </View>
  );
}

function TaskNode(props: RunProps & { task: OrchTaskRecord }) {
  const { s, snapshot, task } = props;
  const [expanded, setExpanded] = useState(false);
  const toggle = useCallback(() => setExpanded((prev) => !prev), []);
  const upstream = task.dependsOn.map((id) => snapshot.tasks.find((t) => t.id === id)?.slug);
  return (
    <View style={expanded ? s.selected : s.box}>
      <Pressable accessibilityRole="button" onPress={toggle} style={s.column}>
        <View style={s.between}>
          <Text style={s.title}>
            {expanded ? "▾ " : "▸ "}
            {task.title}
          </Text>
          <Status s={s} value={task.status} />
        </View>
        <Text style={s.meta}>
          {task.slug}
          {upstream.length ? " ← " + upstream.join(" · ") : ""}
        </Text>
      </Pressable>
      {expanded && <TaskDetails {...props} />}
    </View>
  );
}

function RunView(props: RunProps) {
  const { s, snapshot } = props;
  const tiers = useMemo(() => computeTopologicalTiers(snapshot.tasks), [snapshot.tasks]);
  const pending = snapshot.gates.filter((g) => g.status === "pending");
  const mail = snapshot.mail.filter(
    (m) => m.kind === "ask" || m.kind === "reply" || m.kind === "directive",
  );
  return (
    <View style={s.column}>
      <View style={s.between}>
        <Text style={s.section}>{snapshot.run.title}</Text>
        <Status s={s} value={snapshot.run.status} />
      </View>
      <View style={s.wrap}>
        <RunControls s={s} snapshot={snapshot} />
      </View>
      {pending.map((g) => (
        <Gate
          key={g.id}
          s={s}
          runId={snapshot.run.id}
          gateId={g.id}
          question={g.title + " · " + g.question}
        />
      ))}
      {tiers.map((tier, level) => (
        <View style={s.branch} key={tier[0]!.id}>
          <Text style={s.meta}>
            阶段 {level + 1} · {tier.length} 项任务
          </Text>
          {tier.map((task) => (
            <TaskNode {...props} key={task.id} task={task} />
          ))}
        </View>
      ))}
      {mail.length > 0 && <Text style={s.title}>任务消息</Text>}
      {mail.map((m) => (
        <View key={m.id} style={s.box}>
          <Text style={s.meta}>{m.subject}</Text>
          <Text selectable style={s.text}>
            {m.body}
          </Text>
          {m.kind === "ask" && !m.answeredAt && m.deliveryState !== "withdrawn" && (
            <Message s={s} runId={snapshot.run.id} askId={m.id} />
          )}
        </View>
      ))}
    </View>
  );
}

function RunSelector({
  item,
  s,
  selectedRunId,
  select,
}: {
  item: OrchRunSummary;
  s: Styles;
  selectedRunId: string | null;
  select: (id: string) => void;
}) {
  const choose = useCallback(() => select(item.id), [select, item.id]);
  return (
    <Action
      s={s}
      key={item.id}
      label={item.title + " · " + item.taskCounts.completed + "/" + item.taskCounts.total}
      primary={item.id === selectedRunId}
      onPress={choose}
    />
  );
}
function Topology({ workspaceId, focusedAgentId, navigation, theme }: Panel) {
  const s = useStyles(theme);
  const workspaceLayout = useWorkspaceLayout(workspaceId);
  const [runs, setRuns] = useState<OrchRunSummary[]>([]);
  const [selectedRunId, setSelectedRunId] = useState<string | null>(null);
  const [activeSnapshot, setActiveSnapshot] = useState<OrchRunSnapshot | null>(null);
  const subInput = useMemo(
    () => ({ workspaceId, runId: selectedRunId ?? undefined }),
    [workspaceId, selectedRunId],
  );
  const handleLiveEvent = useCallback(
    (event: { runs: OrchRunSummary[]; activeSnapshot: OrchRunSnapshot | null }) => {
      setRuns(event.runs);
      setActiveSnapshot((prev) =>
        prev &&
        prev.run.id === event.activeSnapshot?.run.id &&
        prev.revision > event.activeSnapshot.revision
          ? prev
          : event.activeSnapshot,
      );
      setSelectedRunId(event.activeSnapshot?.run.id ?? null);
    },
    [],
  );
  useSubscription(subscribeOrchUpdatesRpc, subInput, handleLiveEvent);

  const open = useCallback<OpenAgent>(
    (agentId, target) => {
      if (target && target !== workspaceId) navigation?.openAgent({ agentId });
      else
        workspaceLayout.open(
          { panelId: "paseo/agent", params: { agentId } },
          { placement: { type: "beside" } },
        );
    },
    [navigation, workspaceId, workspaceLayout],
  );
  return (
    <ScrollView contentContainerStyle={s.page}>
      <Launcher
        s={s}
        workspaceId={workspaceId}
        focusedAgentId={focusedAgentId}
        select={setSelectedRunId}
      />
      {runs.length > 1 && (
        <View style={s.wrap}>
          {runs.map((item) => {
            return (
              <RunSelector
                key={item.id}
                s={s}
                item={item}
                selectedRunId={selectedRunId}
                select={setSelectedRunId}
              />
            );
          })}
        </View>
      )}
      {activeSnapshot ? (
        <RunView s={s} key={activeSnapshot.run.id} snapshot={activeSnapshot} open={open} />
      ) : (
        <Text style={s.meta}>
          还没有编排任务。可以新建并行任务，或在聊天中输入 @ 选择模型和配置。
        </Text>
      )}
      <Sessions s={s} open={open} workspaceId={workspaceId} focusedAgentId={focusedAgentId} />
    </ScrollView>
  );
}
export function WorkspaceTopologyPanel(props: PluginWorkspacePanelProps) {
  return <Topology {...props} />;
}
export function AgentTopologyPanel(props: PluginAgentPanelProps) {
  return <Topology {...props} focusedAgentId={props.params.agentId} />;
}
