import {
  useRpc,
  useTranslation,
  type PluginButtonContentProps,
  type PluginButtonRegistration,
  type PluginClientContext,
  type PluginSubscriptionHandle,
  type PluginText,
} from "@getpaseo/plugin/client";
import { useToast } from "@getpaseo/plugin/client/react-native";
import {
  SettingsAction,
  SettingsCard,
  SettingsRow,
  SettingsSection,
} from "@getpaseo/plugin/client/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useState } from "react";
import { ActivityIndicator, Text, View } from "react-native";
import {
  listScheduledRpc,
  rescheduleRpc,
  scheduledJobsSubscription,
  setEnabledRpc,
  type ScheduledJob,
} from "../shared/rpc";
import { clockLabel, dayAndClockLabel, refusalLabel, relativeLabel, waitingLabel } from "./format";
import { messages } from "./messages";

const BUMP_MS = 10 * 60_000;
const FALLBACK_POLL_MS = 15_000;
const SCREEN_ID = "scheduled";

function createResumePopover(openScreen: PluginClientContext["openScreen"]) {
  return function ResumeStatusPopover(props: PluginButtonContentProps) {
    if (props.context !== "agent") return null;
    return <AgentResumePopover {...props} agentId={props.agentId} openScreen={openScreen} />;
  };
}

function AgentResumePopover({
  agentId,
  theme,
  host,
  close,
  openScreen,
}: PluginButtonContentProps & {
  agentId: string;
  openScreen: PluginClientContext["openScreen"];
}) {
  const { t } = useTranslation(messages);
  const toast = useToast();
  const queryClient = useQueryClient();
  const listScheduled = useRpc(listScheduledRpc);
  const setEnabled = useRpc(setEnabledRpc);
  const reschedule = useRpc(rescheduleRpc);
  const [now, setNow] = useState(() => Date.now());
  const jobsKey = useMemo(() => ["usage-auto-resume", "jobs", host.id], [host.id]);

  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 15_000);
    return () => clearInterval(timer);
  }, []);

  const query = useQuery({
    queryKey: jobsKey,
    queryFn: async () => (await listScheduled({})).jobs,
    refetchInterval: 10_000,
  });

  const job = query.data?.find((entry) => entry.agentId === agentId) ?? null;

  const toggle = useMutation({
    mutationFn: async (target: ScheduledJob) => {
      const next = !target.enabled;
      const { changed } = await setEnabled({
        agentId: target.agentId,
        dueAt: target.dueAt,
        enabled: next,
      });
      if (!changed) throw new Error(t("toggleStale"));
      return next;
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
    mutationFn: async (target: ScheduledJob) => {
      const newDueAt = new Date(
        Math.max(Date.parse(target.dueAt), Date.now()) + BUMP_MS,
      ).toISOString();
      const result = await reschedule({
        agentId: target.agentId,
        dueAt: target.dueAt,
        newDueAt,
      });
      if (!result.changed) throw new Error(refusalLabel(t, target, result));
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

  const busy = toggle.isPending || bump.isPending || !!job?.sending;

  const styles = useMemo(
    () => ({
      container: { gap: 14 },
      hint: { color: theme.colors.foregroundMuted, fontSize: 13, lineHeight: 20 },
    }),
    [theme],
  );

  const handleToggle = useCallback(() => {
    if (job) toggle.mutate(job);
  }, [job, toggle]);

  const handleBump = useCallback(() => {
    if (job) bump.mutate(job);
  }, [bump, job]);

  const handleOpenAll = useCallback(() => {
    close();
    openScreen({ screenId: SCREEN_ID });
  }, [close, openScreen]);

  let statusText: string | null = null;
  if (job) {
    if (job.sending) statusText = t("statusContinuing");
    else if (!job.enabled) statusText = t("statusSkipped");
    else {
      statusText =
        waitingLabel(t, job) ??
        t("resumePopoverDue", {
          due: dayAndClockLabel(t, job.dueAt, now),
          relative: relativeLabel(t, job.dueAt, now),
        });
    }
  }

  let resetText: string | undefined;
  if (job?.resetAt) {
    resetText = t("resumePopoverReset", { reset: dayAndClockLabel(t, job.resetAt, now) });
  } else if (job && !job.sending) {
    resetText = t("resetUnknown");
  }

  let body;
  if (query.isPending) {
    body = <ActivityIndicator color={theme.colors.foregroundMuted} />;
  } else if (job) {
    body = (
      <SettingsCard>
        <SettingsRow label={statusText ?? ""} hint={resetText} />
        <SettingsAction
          label={job.enabled ? t("noticeActionPause") : t("noticeActionResume")}
          hint={
            job.enabled
              ? t("noticeBodyPaused", { due: dayAndClockLabel(t, job.dueAt, now) })
              : t("noticeBodyScheduledNoReset", {
                  due: dayAndClockLabel(t, job.dueAt, now),
                  relative: relativeLabel(t, job.dueAt, now),
                })
          }
          actionLabel={job.enabled ? t("noticeActionPause") : t("noticeActionResume")}
          disabled={busy}
          onPress={handleToggle}
        />
        <SettingsAction
          label={t("noticeActionBumpTen")}
          hint={t("editHintContinues", {
            time: relativeLabel(
              t,
              new Date(Math.max(Date.parse(job.dueAt), now) + BUMP_MS).toISOString(),
              now,
            ),
          })}
          actionLabel={t("noticeActionBumpTen")}
          disabled={busy}
          onPress={handleBump}
        />
      </SettingsCard>
    );
  } else {
    body = <Text style={styles.hint}>{t("resumePopoverNone")}</Text>;
  }

  return (
    <View style={styles.container}>
      <SettingsSection title={t("resumePopoverSection")}>{body}</SettingsSection>

      <SettingsCard>
        <SettingsAction
          label={t("resumePopoverOpenAll")}
          hint={t("resumePopoverOpenAllHint")}
          actionLabel={t("noticeActionManage")}
          onPress={handleOpenAll}
        />
      </SettingsCard>
    </View>
  );
}

function pillTimeLabel(iso: string): string {
  const date = new Date(iso);
  const now = new Date();
  const clock = clockLabel(iso);
  if (
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate()
  ) {
    return clock;
  }
  return `${date.getMonth() + 1}/${date.getDate()} ${clock}`;
}

function pillPresentation(job: ScheduledJob) {
  if (job.sending) {
    return {
      icon: "AlarmClockCheck",
      label: messages.message("resumePillContinuing"),
    };
  }
  if (!job.enabled) {
    return {
      icon: "AlarmClockOff",
      label: messages.message("resumePillPaused"),
    };
  }
  if (job.waiting) {
    return {
      icon: "Clock",
      label: messages.message("resumePillWaiting", { time: pillTimeLabel(job.dueAt) }),
    };
  }
  return {
    icon: "AlarmClock",
    label: messages.message("resumePillScheduled", { time: pillTimeLabel(job.dueAt) }),
  };
}

/**
 * Registers a contextual composer pill ONLY on agents with an active scheduled/waiting/paused
 * auto-resume reservation, so users see live confirmation right above the composer.
 */
export function registerResumePills(client: PluginClientContext) {
  const workspaces = new Map<string, string>();
  const jobs = new Map<string, ScheduledJob>();
  const pills = new Map<
    string,
    { workspaceId: string; registration: PluginButtonRegistration<PluginText> }
  >();
  const Popover = createResumePopover(client.openScreen);
  const lifetime = new AbortController();
  let stopped = false;
  let agentRetry: ReturnType<typeof setTimeout> | undefined;
  let pollTimer: ReturnType<typeof setInterval> | undefined;
  let jobsSubscription: PluginSubscriptionHandle | null = null;

  const removePill = (agentId: string) => {
    pills.get(agentId)?.registration.remove();
    pills.delete(agentId);
  };

  const syncAgent = (agentId: string) => {
    if (stopped) return;
    const workspaceId = workspaces.get(agentId);
    const job = jobs.get(agentId);
    if (!workspaceId || !job) {
      removePill(agentId);
      return;
    }
    const presentation = pillPresentation(job);
    const existing = pills.get(agentId);
    if (existing && existing.workspaceId === workspaceId) {
      existing.registration.update({
        icon: presentation.icon,
        label: presentation.label,
      });
      return;
    }
    removePill(agentId);
    const registration = client.addComposerPill({
      id: "auto-resume-status",
      workspaceId,
      agentId,
      button: {
        title: messages.message("resumePillTitle"),
        label: presentation.label,
        icon: presentation.icon,
        behavior: { kind: "popover", Content: Popover },
      },
    });
    pills.set(agentId, { workspaceId, registration });
  };

  const applyJobs = (nextJobs: readonly ScheduledJob[]) => {
    if (stopped) return;
    const prevIds = new Set(jobs.keys());
    jobs.clear();
    for (const job of nextJobs) {
      jobs.set(job.agentId, job);
      prevIds.add(job.agentId);
    }
    for (const agentId of prevIds) syncAgent(agentId);
  };

  const startPollingFallback = () => {
    if (stopped || pollTimer) return;
    const poll = () => {
      void client
        .rpc(listScheduledRpc, {})
        .then(({ jobs: listed }) => applyJobs(listed))
        .catch(() => undefined);
    };
    poll();
    pollTimer = setInterval(poll, FALLBACK_POLL_MS);
  };

  const watchJobs = () => {
    if (stopped) return;
    if (typeof client.subscribe !== "function") {
      startPollingFallback();
      return;
    }
    try {
      jobsSubscription = client.subscribe(
        scheduledJobsSubscription,
        {},
        ({ jobs: listed }) => applyJobs(listed),
        {
          signal: lifetime.signal,
          onClosed: () => {
            if (!stopped) startPollingFallback();
          },
        },
      );
      void jobsSubscription.ready.catch(() => {
        if (!stopped) startPollingFallback();
      });
    } catch {
      startPollingFallback();
    }
  };

  const observeAgents = () => {
    void client.paseo.agents
      .list({ subscribe: {}, signal: lifetime.signal })
      .then(({ subscription }) => {
        if (stopped) return undefined;
        subscription.subscribe({
          snapshot: ({ entries }) => {
            if (stopped) return;
            const seen = new Set<string>();
            for (const { agent } of entries) {
              if (!agent.workspaceId || agent.archivedAt) {
                workspaces.delete(agent.id);
              } else {
                workspaces.set(agent.id, agent.workspaceId);
                seen.add(agent.id);
              }
            }
            for (const agentId of workspaces.keys()) {
              if (!seen.has(agentId)) workspaces.delete(agentId);
            }
            for (const agentId of new Set([...pills.keys(), ...jobs.keys()])) {
              syncAgent(agentId);
            }
          },
          update: (message) => {
            if (message.type !== "agent_update") return;
            const update = message.payload;
            if (update.kind === "remove") {
              workspaces.delete(update.agentId);
              syncAgent(update.agentId);
              return;
            }
            const { agent } = update;
            if (!agent.workspaceId || agent.archivedAt) {
              workspaces.delete(agent.id);
            } else {
              workspaces.set(agent.id, agent.workspaceId);
            }
            syncAgent(agent.id);
          },
        });
        return undefined;
      })
      .catch((error: unknown) => {
        if (stopped) return;
        console.error("Could not observe agents for auto-resume status pill", error);
        agentRetry = setTimeout(observeAgents, 5_000);
      });
  };

  observeAgents();
  watchJobs();

  return () => {
    stopped = true;
    lifetime.abort();
    clearTimeout(agentRetry);
    if (pollTimer) clearInterval(pollTimer);
    jobsSubscription?.();
    for (const { registration } of pills.values()) registration.remove();
    pills.clear();
    workspaces.clear();
    jobs.clear();
  };
}
