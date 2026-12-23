import { useCallback, useMemo, useState } from "react";
import { Pressable, Text, View } from "react-native";
import { useRpc, type PluginHostProps } from "@getpaseo/plugin/client";
import { TextInput, useToast } from "@getpaseo/plugin/client/ui";
import { decideGateRpc, replyMailRpc, sendMailRpc } from "../shared/contracts.js";

export type Theme = PluginHostProps["theme"];
export function useStyles(theme: Theme) {
  return useMemo(() => {
    const c = theme.colors;
    const row = { flexDirection: "row", alignItems: "center", gap: 8 } as const;
    const column = { gap: 8 } as const;
    const text = { fontSize: 13, lineHeight: 19, color: c.foreground } as const;
    const meta = { fontSize: 12, lineHeight: 17, color: c.foregroundMuted } as const;
    const title = { ...text, fontWeight: "600", flexShrink: 1 } as const;
    const box = {
      borderRadius: 10,
      borderWidth: 1,
      borderColor: c.border,
      backgroundColor: c.surface1,
      padding: 12,
      gap: 9,
    } as const;
    const action = {
      ...row,
      paddingHorizontal: 11,
      paddingVertical: 7,
      borderRadius: 8,
      backgroundColor: c.surface2,
      maxWidth: "100%",
    } as const;
    return {
      row,
      column,
      text,
      title,
      meta,
      box,
      action,
      page: { padding: 12, gap: 12 },
      wrap: { ...row, flexWrap: "wrap" },
      between: { ...row, flexWrap: "wrap", justifyContent: "space-between" },
      section: { fontSize: 16, fontWeight: "600", color: c.foreground, flexShrink: 1 },
      danger: { ...text, color: c.statusDanger },
      ok: { ...meta, color: c.statusSuccess },
      active: { ...meta, color: c.accent },
      warning: { ...text, color: c.statusWarning },
      divider: { gap: 7, borderTopColor: c.border, borderTopWidth: 1, paddingTop: 10 },
      branch: { gap: 8, borderLeftWidth: 2, borderLeftColor: c.border, paddingLeft: 12 },
      selected: { ...box, borderColor: c.accent, backgroundColor: c.surface2 },
      chip: {
        ...meta,
        paddingVertical: 3,
        paddingHorizontal: 7,
        borderRadius: 6,
        backgroundColor: c.surface2,
        color: c.foreground,
      },
      primary: { ...action, backgroundColor: c.accent },
      primaryLabel: { ...text, color: c.accentForeground, fontWeight: "600" },
      disabled: { ...action, opacity: 0.5 },
      input: { ...box, ...text, padding: 9, minHeight: 38, backgroundColor: c.surface0 },
    } as const;
  }, [theme]);
}
export type Styles = ReturnType<typeof useStyles>;
export function Status({ s, value }: { s: Styles; value: string }) {
  const labels: Record<string, string> = {
    running: "执行中",
    dispatched: "执行中",
    completed: "已完成",
    failed: "失败",
    ready: "待派发",
    pending: "等待依赖",
    blocked: "已阻塞",
    skipped: "已跳过",
    paused: "已暂停",
    draft: "草稿",
    canceled: "已取消",
    idle: "空闲",
    error: "出错",
    initializing: "启动中",
  };
  const tones: Record<string, typeof s.meta | typeof s.text> = {
    completed: s.ok,
    failed: s.danger,
    error: s.danger,
    blocked: s.warning,
    running: s.active,
    dispatched: s.active,
    paused: s.warning,
  };
  return <Text style={tones[value] ?? s.meta}>{labels[value] ?? value}</Text>;
}
export function Action({
  s,
  label,
  onPress,
  primary,
  disabled,
}: {
  s: Styles;
  label: string;
  onPress: () => void;
  primary?: boolean;
  disabled?: boolean;
}) {
  const normal = primary ? s.primary : s.action;
  return (
    <Pressable
      accessibilityRole="button"
      disabled={disabled}
      onPress={onPress}
      style={disabled ? s.disabled : normal}
    >
      <Text numberOfLines={2} style={primary && !disabled ? s.primaryLabel : s.text}>
        {label}
      </Text>
    </Pressable>
  );
}
export function useOperation() {
  const [busy, setBusy] = useState(false);
  const toast = useToast();
  const run = useCallback(
    async (operation: () => Promise<unknown>) => {
      if (busy) return;
      setBusy(true);
      try {
        await operation();
      } catch (error) {
        toast.error(error instanceof Error ? error.message : String(error));
      } finally {
        setBusy(false);
      }
    },
    [busy, toast],
  );
  return { busy, run };
}
export function Gate({
  s,
  runId,
  gateId,
  question,
}: {
  s: Styles;
  runId: string;
  gateId: string;
  question: string;
}) {
  const decide = useRpc(decideGateRpc);
  const { run, busy } = useOperation();
  const approve = useCallback(
    () => run(() => decide({ runId, gateId, decision: "approve" })),
    [run, decide, runId, gateId],
  );
  const reject = useCallback(
    () => run(() => decide({ runId, gateId, decision: "reject" })),
    [run, decide, runId, gateId],
  );
  return (
    <View style={s.box}>
      <Text selectable style={s.warning}>
        {question}
      </Text>
      <View style={s.row}>
        <Action s={s} label="批准" primary disabled={busy} onPress={approve} />
        <Action s={s} label="拒绝" disabled={busy} onPress={reject} />
      </View>
    </View>
  );
}
export function Message({
  s,
  runId,
  askId,
  to,
  send,
}: {
  s: Styles;
  runId?: string;
  askId?: string;
  to?: string;
  send?: (text: string, behavior: "steer" | "queue") => Promise<void>;
}) {
  const [value, setValue] = useState("");
  const reply = useRpc(replyMailRpc);
  const mail = useRpc(sendMailRpc);
  const { run, busy } = useOperation();
  const deliver = useCallback(
    (behavior: "steer" | "queue") =>
      run(async () => {
        const body = value.trim();
        if (send) await send(body, behavior);
        else if (runId && askId) await reply({ runId, askMailId: askId, body });
        else if (runId && to) await mail({ runId, to, body, behavior });
        setValue("");
      }),
    [run, send, runId, askId, to, reply, mail, value],
  );
  const submit = useCallback(() => deliver("queue"), [deliver]);
  const steer = useCallback(() => deliver("steer"), [deliver]);
  return (
    <View style={s.column}>
      <TextInput
        style={s.input}
        value={value}
        onChangeText={setValue}
        multiline
        placeholder={askId ? "输入答复" : "补充任务说明"}
      />
      <View style={s.row}>
        <Action
          s={s}
          label={askId ? "回复并继续" : "排队发送"}
          disabled={busy || !value.trim()}
          onPress={submit}
        />
        {!askId && (
          <Action s={s} label="追加到当前轮" disabled={busy || !value.trim()} onPress={steer} />
        )}
      </View>
    </View>
  );
}
