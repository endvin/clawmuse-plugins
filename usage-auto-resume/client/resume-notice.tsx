import {
  useRpc,
  useTranslation,
  type PluginClientContext,
  type PluginTimelineItemProps,
} from "@getpaseo/plugin/client";
import { Icon, useToast } from "@getpaseo/plugin/client/react-native";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useState } from "react";
import { ActivityIndicator, Pressable, Text, View } from "react-native";
import { rescheduleRpc, setEnabledRpc } from "../shared/rpc";
import {
  RESUME_NOTICE_KIND,
  RESUME_NOTICE_VERSION,
  ResumeNoticeDataSchema,
  type ResumeNoticeData,
} from "../shared/timeline";
import {
  clockLabel,
  dayAndClockLabel,
  noticeReasonLabel,
  providerLabel,
  refusalLabel,
  relativeLabel,
  type T,
} from "./format";
import { messages } from "./messages";

const BUMP_MS = 10 * 60_000;
const TICK_MS = 15_000;
const SCREEN_ID = "scheduled";

function useNow(active: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), TICK_MS);
    return () => clearInterval(timer);
  }, [active]);
  return now;
}

function noticeIcon(data: ResumeNoticeData): string {
  switch (data.status) {
    case "scheduled":
      return "AlarmClock";
    case "waiting":
      return "Clock";
    case "paused":
      return "AlarmClockOff";
    case "continuing":
      return "AlarmClockCheck";
    case "continued":
      return "CircleCheck";
    case "skipped":
      return "CirclePause";
    case "canceled":
      return "CircleX";
    case "stopped":
      return "TriangleAlert";
  }
}

function noticeAccent(
  data: ResumeNoticeData,
  colors: PluginTimelineItemProps["theme"]["colors"],
): string {
  switch (data.status) {
    case "scheduled":
    case "continuing":
      return colors.accent;
    case "waiting":
    case "paused":
      return colors.statusWarning;
    case "continued":
      return colors.statusSuccess;
    case "stopped":
      return colors.statusDanger;
    case "skipped":
    case "canceled":
      return colors.foregroundMuted;
  }
}

function noticeTitle(t: T, data: ResumeNoticeData): string {
  switch (data.status) {
    case "scheduled":
      return t("noticeTitleScheduled");
    case "waiting":
      return data.waiting === "auth" ? t("noticeTitleWaitingAuth") : t("noticeTitleWaitingUsage");
    case "paused":
      return t("noticeTitlePaused");
    case "continuing":
      return t("noticeTitleContinuing");
    case "continued":
      return t("noticeTitleContinued");
    case "skipped":
      return t("noticeTitleSkipped");
    case "canceled":
      return t("noticeTitleCanceled");
    case "stopped":
      return t("noticeTitleStopped");
  }
}

function noticeBadge(t: T, data: ResumeNoticeData, now: number): string | null {
  switch (data.status) {
    case "scheduled":
    case "waiting":
      return data.dueAt ? relativeLabel(t, data.dueAt, now) : null;
    case "paused":
      return t("noticeBadgePaused");
    case "continuing":
      return t("noticeBadgeContinuing");
    case "continued":
      return t("noticeBadgeContinued");
    case "skipped":
      return t("noticeBadgeSkipped");
    case "canceled":
      return t("noticeBadgeCanceled");
    case "stopped":
      return t("noticeBadgeStopped");
  }
}

function scheduledBody(t: T, data: ResumeNoticeData, now: number): string {
  if (!data.dueAt) return t("noticeTitleScheduled");
  const due = dayAndClockLabel(t, data.dueAt, now);
  const relative = relativeLabel(t, data.dueAt, now);
  if (data.resetAt) {
    return t("noticeBodyScheduledWithReset", {
      reset: dayAndClockLabel(t, data.resetAt, now),
      due,
      relative,
    });
  }
  if (data.retryAttempt && data.retryTotal) {
    return t("noticeBodyScheduledRetry", {
      due,
      relative,
      attempt: data.retryAttempt,
      total: data.retryTotal,
    });
  }
  return t("noticeBodyScheduledNoReset", { due, relative });
}

function waitingBody(t: T, data: ResumeNoticeData, now: number): string {
  if (!data.dueAt) return noticeTitle(t, data);
  const due = dayAndClockLabel(t, data.dueAt, now);
  const relative = relativeLabel(t, data.dueAt, now);
  return data.waiting === "auth"
    ? t("noticeBodyWaitingAuth", { due, relative })
    : t("noticeBodyWaitingUsage", { due, relative });
}

function noticeBody(t: T, data: ResumeNoticeData, now: number): string {
  switch (data.status) {
    case "scheduled":
      return scheduledBody(t, data, now);
    case "waiting":
      return waitingBody(t, data, now);
    case "paused":
      return data.dueAt
        ? t("noticeBodyPaused", { due: dayAndClockLabel(t, data.dueAt, now) })
        : t("noticeTitlePaused");
    case "continuing":
      return t("noticeBodyContinuing");
    case "continued":
      return t("noticeBodyContinued", { time: clockLabel(data.updatedAt) });
    case "skipped":
      return t("noticeBodySkipped");
    case "canceled":
    case "stopped":
      return noticeReasonLabel(t, data.reason);
  }
}

export function registerResumeNoticeRenderer(client: PluginClientContext) {
  function ResumeNoticeCard({
    agentId,
    item,
    theme,
    host,
    layout,
  }: PluginTimelineItemProps<ResumeNoticeData>) {
    const { t } = useTranslation(messages);
    const toast = useToast();
    const queryClient = useQueryClient();
    const setEnabled = useRpc(setEnabledRpc);
    const reschedule = useRpc(rescheduleRpc);
    const data = item.data;
    const isActive =
      data.status === "scheduled" || data.status === "waiting" || data.status === "paused";
    const needsTick = data.status === "scheduled" || data.status === "waiting";
    const now = useNow(needsTick);
    const accent = noticeAccent(data, theme.colors);
    const jobsKey = useMemo(() => ["usage-auto-resume", "jobs", host.id], [host.id]);

    const toggle = useMutation({
      mutationFn: async (enabled: boolean) => {
        if (!data.dueAt) throw new Error(t("toggleStale"));
        const { changed } = await setEnabled({ agentId, dueAt: data.dueAt, enabled });
        if (!changed) throw new Error(t("toggleStale"));
        return enabled;
      },
      onSuccess: (enabled) => {
        toast.show(enabled ? t("noticeToggleToastOn") : t("noticeToggleToastOff"));
      },
      onError: (error) => {
        toast.error(error instanceof Error ? error.message : t("updateScheduleFailed"));
      },
      onSettled: () => queryClient.invalidateQueries({ queryKey: jobsKey }),
    });

    const bump = useMutation({
      mutationFn: async () => {
        if (!data.dueAt) throw new Error(t("editChanged"));
        const newDueAt = new Date(
          Math.max(Date.parse(data.dueAt), Date.now()) + BUMP_MS,
        ).toISOString();
        const result = await reschedule({ agentId, dueAt: data.dueAt, newDueAt });
        if (!result.changed) {
          const fakeJob = {
            agentId,
            provider: data.provider,
            title: null,
            projectName: null,
            workspaceName: null,
            resetAt: data.resetAt,
            dueAt: data.dueAt,
            enabled: data.status !== "paused",
            sending: false,
            waiting: data.waiting ?? undefined,
          };
          throw new Error(refusalLabel(t, fakeJob, result));
        }
        return result.dueAt;
      },
      onSuccess: (nextDueAt) => {
        toast.show(t("noticeBumpToast", { time: clockLabel(nextDueAt) }));
      },
      onError: (error) => {
        toast.error(error instanceof Error ? error.message : t("updateScheduleFailed"));
      },
      onSettled: () => queryClient.invalidateQueries({ queryKey: jobsKey }),
    });

    const busy = toggle.isPending || bump.isPending;

    const styles = useMemo(
      () => ({
        card: {
          backgroundColor: theme.colors.surface1,
          borderWidth: 1,
          borderColor: theme.colors.border,
          borderLeftWidth: 3,
          borderLeftColor: accent,
          borderRadius: 10,
          paddingVertical: layout.compact ? 11 : 12,
          paddingHorizontal: layout.compact ? 12 : 14,
          gap: 8,
        },
        header: {
          flexDirection: "row" as const,
          alignItems: "center" as const,
          gap: 8,
        },
        titleGroup: {
          flex: 1,
          flexDirection: "row" as const,
          alignItems: "center" as const,
          gap: 7,
          minWidth: 0,
        },
        title: {
          color: theme.colors.foreground,
          fontSize: 14,
          fontWeight: "600" as const,
          flexShrink: 1,
        },
        badge: {
          backgroundColor: theme.colors.surface2,
          borderRadius: 999,
          paddingHorizontal: 8,
          paddingVertical: 3,
        },
        badgeText: {
          color: needsTick ? accent : theme.colors.foregroundMuted,
          fontSize: 12,
          fontWeight: "500" as const,
          fontVariant: ["tabular-nums" as const],
        },
        body: {
          color: theme.colors.foregroundMuted,
          fontSize: 13,
          lineHeight: 19,
        },
        footer: {
          flexDirection: "row" as const,
          flexWrap: "wrap" as const,
          alignItems: "center" as const,
          justifyContent: "space-between" as const,
          gap: 8,
          marginTop: 2,
        },
        actions: {
          flexDirection: "row" as const,
          flexWrap: "wrap" as const,
          alignItems: "center" as const,
          gap: 8,
        },
        button: {
          flexDirection: "row" as const,
          alignItems: "center" as const,
          gap: 5,
          borderWidth: 1,
          borderColor: theme.colors.border,
          backgroundColor: theme.colors.surface0,
          borderRadius: 7,
          paddingHorizontal: 10,
          paddingVertical: 5,
        },
        buttonPressed: {
          backgroundColor: theme.colors.surface2,
        },
        buttonDisabled: {
          opacity: 0.45,
        },
        buttonText: {
          color: theme.colors.foreground,
          fontSize: 12,
          fontWeight: "500" as const,
          fontVariant: ["tabular-nums" as const],
        },
        meta: {
          color: theme.colors.foregroundMuted,
          fontSize: 11,
        },
      }),
      [accent, layout.compact, needsTick, theme],
    );

    const badge = noticeBadge(t, data, now);
    const paused = data.status === "paused";
    const handleToggle = useCallback(() => {
      toggle.mutate(paused);
    }, [paused, toggle]);
    const handleBump = useCallback(() => {
      bump.mutate();
    }, [bump]);
    const handleManage = useCallback(() => {
      client.openScreen({ screenId: SCREEN_ID });
    }, []);
    const actionButtonStyle = useCallback(
      ({ pressed }: { pressed: boolean }) => [
        styles.button,
        pressed ? styles.buttonPressed : null,
        busy ? styles.buttonDisabled : null,
      ],
      [busy, styles.button, styles.buttonDisabled, styles.buttonPressed],
    );
    const manageButtonStyle = useCallback(
      ({ pressed }: { pressed: boolean }) => [styles.button, pressed ? styles.buttonPressed : null],
      [styles.button, styles.buttonPressed],
    );

    return (
      <View style={styles.card}>
        <View style={styles.header}>
          <View style={styles.titleGroup}>
            {data.status === "continuing" ? (
              <ActivityIndicator size="small" color={accent} />
            ) : (
              <Icon name={noticeIcon(data)} size={16} color={accent} />
            )}
            <Text style={styles.title} numberOfLines={1}>
              {noticeTitle(t, data)}
            </Text>
          </View>
          {badge ? (
            <View style={styles.badge}>
              <Text style={styles.badgeText}>{badge}</Text>
            </View>
          ) : null}
        </View>

        <Text style={styles.body}>{noticeBody(t, data, now)}</Text>

        {isActive && data.dueAt ? (
          <View style={styles.footer}>
            <View style={styles.actions}>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={paused ? t("noticeActionResume") : t("noticeActionPause")}
                disabled={busy}
                onPress={handleToggle}
                style={actionButtonStyle}
              >
                <Icon name={paused ? "Play" : "Pause"} size={12} color={theme.colors.foreground} />
                <Text style={styles.buttonText}>
                  {paused ? t("noticeActionResume") : t("noticeActionPause")}
                </Text>
              </Pressable>

              <Pressable
                accessibilityRole="button"
                accessibilityLabel={t("noticeActionBumpTen")}
                disabled={busy}
                onPress={handleBump}
                style={actionButtonStyle}
              >
                <Text style={styles.buttonText}>{t("noticeActionBumpTen")}</Text>
              </Pressable>

              <Pressable
                accessibilityRole="button"
                accessibilityLabel={t("noticeActionManage")}
                onPress={handleManage}
                style={manageButtonStyle}
              >
                <Icon name="SquareArrowOutUpRight" size={12} color={theme.colors.foregroundMuted} />
                <Text style={styles.buttonText}>{t("noticeActionManage")}</Text>
              </Pressable>
            </View>

            <Text style={styles.meta}>
              {t("noticeMetaProvider", { provider: providerLabel(data.provider) })}
            </Text>
          </View>
        ) : null}
      </View>
    );
  }

  if (typeof client.addTimelineRenderer !== "function") {
    return () => undefined;
  }

  return client.addTimelineRenderer({
    kind: RESUME_NOTICE_KIND,
    version: RESUME_NOTICE_VERSION,
    schema: ResumeNoticeDataSchema,
    Component: ResumeNoticeCard,
  });
}
