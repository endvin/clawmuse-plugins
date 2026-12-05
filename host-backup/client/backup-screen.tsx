import type { RpcOutput } from "@getpaseo/plugin";
import { type PluginSurfaceProps, useRpc } from "@getpaseo/plugin/client";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useCallback, useMemo, useState } from "react";
import { Pressable, ScrollView, StyleSheet, Text, View } from "react-native";
import { backupStatus, createBackup, prepareRestore } from "../shared/backup.js";

type Snapshot = RpcOutput<typeof backupStatus>["snapshots"][number];

function makeStyles({ theme, layout }: Pick<PluginSurfaceProps, "theme" | "layout">) {
  const colors = theme.colors;
  return StyleSheet.create({
    screen: { backgroundColor: colors.surface0 },
    content: { padding: layout.compact ? 16 : 24, gap: 16 },
    text: { color: colors.foreground },
    muted: { color: colors.foregroundMuted },
    title: { color: colors.foreground, fontWeight: "600" },
    card: { padding: 12, gap: 8, borderRadius: 8, backgroundColor: colors.surface1 },
    button: {
      alignSelf: "flex-start",
      borderRadius: 8,
      padding: 10,
      backgroundColor: colors.surface2,
    },
    disabled: { opacity: 0.5 },
  });
}

type BackupStyles = ReturnType<typeof makeStyles>;

function Action({
  styles,
  label,
  onPress,
  disabled = false,
}: {
  styles: BackupStyles;
  label: string;
  onPress: () => void;
  disabled?: boolean;
}) {
  const style = useMemo(() => [styles.button, disabled && styles.disabled], [styles, disabled]);
  const state = useMemo(() => ({ disabled }), [disabled]);
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={state}
      disabled={disabled}
      onPress={onPress}
      style={style}
    >
      <Text style={styles.title}>{label}</Text>
    </Pressable>
  );
}

function SnapshotRow({
  snapshot,
  styles,
  disabled,
  confirming,
  select,
  cancel,
  restore,
}: {
  snapshot: Snapshot;
  styles: BackupStyles;
  disabled: boolean;
  confirming: boolean;
  select: (id: string) => void;
  cancel: () => void;
  restore: (id: string) => void;
}) {
  const onSelect = useCallback(() => select(snapshot.id), [select, snapshot.id]);
  const onRestore = useCallback(() => restore(snapshot.id), [restore, snapshot.id]);
  return (
    <View style={styles.card}>
      <Text style={styles.title}>{new Date(snapshot.createdAt).toLocaleString()}</Text>
      <Text style={styles.muted}>
        {snapshot.projects} 个项目或工作区目录 · {snapshot.nativeSessions} 个原生会话目录
      </Text>
      {snapshot.missing.length > 0 && (
        <Text selectable style={styles.muted}>
          备份时这些目录已不存在：{snapshot.missing.join("、")}
        </Text>
      )}
      {confirming ? (
        <>
          <Text style={styles.text}>
            恢复会在主机服务退出后替换备份覆盖的配置和目录，并保留替换前的文件。请结束正在运行的任务，并在恢复完成后重新启动服务。
          </Text>
          <Action styles={styles} label="确认恢复" onPress={onRestore} disabled={disabled} />
          <Action styles={styles} label="取消" onPress={cancel} />
        </>
      ) : (
        <Action styles={styles} label="恢复此备份" onPress={onSelect} disabled={disabled} />
      )}
    </View>
  );
}

export function BackupScreen(props: PluginSurfaceProps) {
  return <BackupForHost key={props.host.id} {...props} />;
}

function BackupForHost({ theme, layout, host }: PluginSurfaceProps) {
  const styles = useMemo(() => makeStyles({ theme, layout }), [theme, layout]);
  const getStatus = useRpc(backupStatus);
  const create = useRpc(createBackup);
  const restore = useRpc(prepareRestore);
  const [selected, setSelected] = useState<string>();
  const query = useQuery({
    queryKey: ["host-backup", host.id],
    queryFn: () => getStatus({}),
    refetchInterval: 3000,
  });
  const createMutation = useMutation({
    mutationFn: () => create({}),
    onSuccess: () => query.refetch(),
  });
  const restoreMutation = useMutation({
    mutationFn: (id: string) => restore({ id }),
    onSuccess: () => {
      setSelected(undefined);
      return query.refetch();
    },
  });
  const { mutate: startBackup } = createMutation;
  const { mutate: startRestore, reset: resetRestore } = restoreMutation;
  const onBackup = useCallback(() => startBackup(), [startBackup]);
  const onSelect = useCallback(
    (id: string) => {
      resetRestore();
      setSelected(id);
    },
    [resetRestore],
  );
  const onCancel = useCallback(() => setSelected(undefined), []);
  const status = query.data;
  const restoreActive = status?.restore && ["waiting", "restoring"].includes(status.restore.phase);
  const busy =
    !status ||
    status.backingUp ||
    restoreActive ||
    createMutation.isPending ||
    restoreMutation.isPending;
  const error = query.error ?? createMutation.error ?? restoreMutation.error;

  return (
    <ScrollView style={styles.screen} contentContainerStyle={styles.content}>
      <Text style={styles.muted}>
        备份保存在所连接的主机上，包含会话、配置及已登记项目和工作区的文件。
      </Text>
      <Text selectable style={styles.muted}>
        {status?.directory}
      </Text>
      <Action
        styles={styles}
        label={status?.backingUp ? "正在备份…" : "立即备份"}
        onPress={onBackup}
        disabled={busy}
      />
      <Text accessibilityLiveRegion="polite" style={styles.text}>
        {error?.message ?? status?.backupError}
      </Text>
      {status && (
        <View>
          <Text selectable accessibilityLiveRegion="polite" style={styles.text}>
            {status.restore?.message}
          </Text>
          {status.snapshots.length === 0 && <Text style={styles.muted}>暂无备份</Text>}
        </View>
      )}
      {status?.snapshots.map((snapshot) => (
        <SnapshotRow
          key={snapshot.id}
          snapshot={snapshot}
          styles={styles}
          disabled={busy}
          confirming={selected === snapshot.id}
          select={onSelect}
          cancel={onCancel}
          restore={startRestore}
        />
      ))}
    </ScrollView>
  );
}
