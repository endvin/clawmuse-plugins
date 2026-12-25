import { randomUUID } from "node:crypto";
import type { AgentTimelineItem, PaseoAgent, PaseoApi } from "./paseo-types";
import type { PluginLifecycleEvents, PluginSessionOpenRequest } from "@getpaseo/plugin/server";
import { detectLimitStop } from "./limit";
import type { QueueReason, RescheduleResult, ScheduledJob } from "../shared/rpc";
import {
  RESUME_NOTICE_KIND,
  RESUME_NOTICE_VERSION,
  type ResumeNoticeData,
  type ResumeNoticeReason,
} from "../shared/timeline";
import type { JobStore, ResumeJob } from "./store";
import {
  captureLaunch,
  createSubscriptionReader,
  subscriptionModel,
  unknownCheck,
  type LaunchContext,
  type SubscriptionCheck,
  type SubscriptionReader,
} from "./subscription";
import { GRACE_MS, MIN_DELAY_MS, rescheduleWindow } from "../shared/schedule";
import {
  DEFAULT_PROVIDER_SETTINGS,
  isProviderOn,
  type ProviderSettings,
  type UsageSource,
} from "../shared/settings";
import { cliFor } from "./providers";
import { createMessageQueues } from "./queue";
import type { QueueStore } from "./queue-store";

export const CONTINUE_PROMPT =
  "The provider usage limit should now be reset. Continue the unfinished work from the previous turn. " +
  "Review the latest conversation, workspace state, and subagent/task status before acting. " +
  "Use the provider's existing subagent resume or messaging tools to continue each unfinished subagent that stopped because of the usage limit, " +
  "using its existing agent ID/name and prior instructions. Tell it to continue from its saved progress. " +
  "Do not duplicate completed work or interrupt running subagents, and honor any user cancellation or pause. " +
  "If an existing subagent cannot be resumed, report that blocker instead of silently abandoning its unfinished task.";

const UNKNOWN_RECHECK_MS = 15 * 60_000;
/**
 * Waits before each continue after a stop whose applicable windows were not used up, such as a
 * credits notice or a transient rate limit; the chain gives up after the last one.
 */
const RETRY_DELAYS_MS = [15, 30, 60].map((minutes) => minutes * 60_000);
/** Bounds actual automatic continues; read-only verification checks do not consume retries. */
const MAX_ATTEMPTS = 24;
/** Startup scan looks at agents active this recently; older stops are left to the user. */
const SCAN_WINDOW_MS = 12 * 3_600_000;
const SCAN_TIMELINE_ITEMS = 20;

export type ResumerApi = Pick<PaseoApi, "agents" | "config" | "providers">;
export interface ResumeNotification {
  title: string;
  body: string;
  key: string;
  agentId: string;
}
// COMPAT(plugin-turn-timeline): added in v0.13, remove after 2027-04-22.
// Older hosts and unit fixtures include `timeline` on the hook payload; v0.16+ omits it.
export type TurnEnded = PluginLifecycleEvents["agent.turn_ended"] & {
  readonly timeline?: readonly AgentTimelineItem[];
};

function log(message: string): void {
  console.log(`[usage-auto-resume] ${message}`);
}

function noticeForJob(job: ResumeJob, at: Date): ResumeNoticeData {
  const status =
    job.state === "sending"
      ? "continuing"
      : job.state === "sent"
        ? "continued"
        : !job.enabled
          ? "paused"
          : job.waiting
            ? "waiting"
            : "scheduled";
  return {
    status,
    provider: job.provider,
    resetAt: job.resetAt,
    dueAt: job.dueAt,
    waiting: status === "waiting" ? (job.waiting ?? null) : null,
    retryAttempt: job.retries > 0 ? job.retries : null,
    retryTotal: job.retries > 0 ? RETRY_DELAYS_MS.length : null,
    reason: null,
    updatedAt: at.toISOString(),
  };
}

function terminalNotice(
  job: Pick<ResumeJob, "provider" | "resetAt" | "retries"> & { dueAt: string | null },
  status: "skipped" | "canceled" | "stopped",
  reason: ResumeNoticeReason | null,
  at: Date,
): ResumeNoticeData {
  return {
    status,
    provider: job.provider,
    resetAt: job.resetAt,
    dueAt: job.dueAt,
    waiting: null,
    retryAttempt: job.retries > 0 ? job.retries : null,
    retryTotal: job.retries > 0 ? RETRY_DELAYS_MS.length : null,
    reason,
    updatedAt: at.toISOString(),
  };
}

function skipNoticeReason(reason: string): ResumeNoticeReason {
  if (reason === "a newer message reached the agent") return "new-turn";
  if (reason === "model changed") return "model-changed";
  if (reason.startsWith("provider changed")) return "provider-unsupported";
  return "agent-changed";
}

function formatNotificationClock(iso: string, now: Date): string {
  const date = new Date(iso);
  const pad = (value: number) => String(value).padStart(2, "0");
  const clock = `${pad(date.getHours())}:${pad(date.getMinutes())}`;
  const sameDay =
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate();
  if (sameDay) return clock;
  return `${date.getMonth() + 1}/${date.getDate()} ${clock}`;
}

function minuteIso(date: Date): string {
  return date.toISOString();
}

function exhaustedReset(check: SubscriptionCheck, at: Date): Date | null {
  const times = (check.windows ?? [])
    .filter((w) => w.usedPct >= 100)
    .map((w) => (w.resetAt ? Date.parse(w.resetAt) : NaN));
  // Every applicable exhausted window must have a known future reset.
  return times.length && times.every((time) => Number.isFinite(time) && time > at.getTime())
    ? new Date(Math.max(...times))
    : null;
}

/**
 * Without a reset in the notice, the applicable usage windows decide when to continue.
 * Credits and spending notices are limit stops like any other.
 */
type Plan =
  | { kind: "reset"; resetAt: Date }
  | { kind: "retry" }
  | { kind: "check"; waiting: "auth" | "usage" };

function planFor(check: SubscriptionCheck, at: Date): Plan {
  if (check.auth !== "subscription") return { kind: "check", waiting: "auth" };
  if (check.status === "limited") {
    const resetAt = exhaustedReset(check, at);
    return resetAt ? { kind: "reset", resetAt } : { kind: "check", waiting: "usage" };
  }
  if (check.status !== "ready") return { kind: "check", waiting: "usage" };
  return { kind: "retry" };
}

function dueFor(resetAt: Date | null, now: Date): string {
  if (!resetAt) return new Date(now.getTime() + UNKNOWN_RECHECK_MS).toISOString();
  return new Date(
    Math.max(resetAt.getTime() + GRACE_MS, now.getTime() + MIN_DELAY_MS),
  ).toISOString();
}

/** Why a due job must not continue the agent, or null when it is safe to send. */
function skipReason(job: ResumeJob, agent: PaseoAgent | null): string | null {
  if (!agent) return "agent no longer exists";
  if (agent.archivedAt) return "agent is archived";
  if (agent.provider !== job.provider) return `provider changed to ${agent.provider}`;
  if (job.model !== undefined && subscriptionModel(agent) !== job.model) return "model changed";
  if ((agent.lastUserMessageAt ?? null) !== job.baseline)
    return "a newer message reached the agent";
  // A collected runtime is closed but its saved agent is resumable by send().
  if (
    agent.activeTurn ||
    (agent.status !== "idle" && agent.status !== "error" && agent.status !== "closed")
  ) {
    return `agent is ${agent.status}`;
  }
  if (agent.pendingPermissions.length > 0 || agent.attentionReason === "permission") {
    return "agent is waiting for permission or input";
  }
  return null;
}

/**
 * Detects usage-limit stops, keeps one durable resume job per agent, and continues the same
 * agent once its limit resets.
 */
export function createResumer(options: {
  store: JobStore;
  queueStore?: QueueStore;
  now?: () => Date;
  /** Null means unreadable settings: wait instead of enabling the public defaults. */
  readSettings?: () => Promise<ProviderSettings | null>;
  readSubscription?: SubscriptionReader;
  /** Hosts with caller-scoped RPCs provide this plugin client for background work. */
  service?: ResumerApi;
  /** Invoked whenever scheduled jobs change so live subscribers can push fresh state. */
  onJobsChanged?: () => void;
  /** Optional host notification sink for live limit schedules and terminal failures. */
  notify?: (input: ResumeNotification) => Promise<void> | void;
}) {
  const { store, onJobsChanged, notify } = options;
  const now = options.now ?? (() => new Date());
  const readSettings = options.readSettings ?? (async () => DEFAULT_PROVIDER_SETTINGS);
  let paseo: ResumerApi | null = null;
  let attaching: Promise<void> | null = null;
  let recovering: Promise<void> | null = null;
  let ticking = false;
  const launches = new Map<string, LaunchContext>();
  const agentTasks = new Map<string, Promise<unknown>>();
  const emitJobsChanged = () => {
    try {
      onJobsChanged?.();
    } catch {
      // Subscriber notifications are best-effort.
    }
  };
  const sendNotification = async (input: ResumeNotification): Promise<void> => {
    if (!notify) return;
    try {
      await notify(input);
    } catch (error) {
      log(`could not send notification for ${input.agentId}: ${String(error)}`);
    }
  };
  const publishNotice = async (
    api: ResumerApi | null,
    agentId: string,
    noticeId: string | undefined,
    data: ResumeNoticeData,
  ): Promise<void> => {
    if (!api || !noticeId) return;
    const timeline = (
      api.agents.ref(agentId) as
        | {
            timeline?: {
              append?: (item: {
                type: "plugin";
                id: string;
                kind: string;
                version: number;
                data: ResumeNoticeData;
              }) => Promise<unknown>;
            };
          }
        | undefined
    )?.timeline;
    if (typeof timeline?.append !== "function") return;
    try {
      await timeline.append({
        type: "plugin",
        id: noticeId,
        kind: RESUME_NOTICE_KIND,
        version: RESUME_NOTICE_VERSION,
        data,
      });
    } catch (error) {
      log(`could not publish timeline notice for ${agentId}: ${String(error)}`);
    }
  };
  function withAgent<T>(agentId: string, work: () => Promise<T>): Promise<T> {
    const previous = agentTasks.get(agentId) ?? Promise.resolve();
    const next = previous.then(work, work);
    agentTasks.set(agentId, next);
    void next
      .finally(() => {
        if (agentTasks.get(agentId) === next) agentTasks.delete(agentId);
      })
      .catch(() => undefined);
    return next;
  }
  const readSubscription = options.readSubscription ?? createSubscriptionReader();
  const inspect = async (
    api: ResumerApi,
    agent: PaseoAgent,
    source: UsageSource,
    at: Date,
    launch?: LaunchContext,
    mode?: "identity" | "usage",
  ) => {
    try {
      return await readSubscription(api, agent, source, at, launch, mode);
    } catch {
      return unknownCheck();
    }
  };
  const queues = options.queueStore
    ? createMessageQueues({
        store: options.queueStore,
        jobs: store,
        now,
        loadAgent,
        timeline: timelineTail,
        check: async (api, agent) => {
          const settings = await readSettings();
          const source = settings && (await resumableSource(api, agent.provider, settings));
          if (!source) return null;
          const job = (await store.list()).find((entry) => entry.agentId === agent.id);
          return inspect(api, agent, source, now(), launches.get(agent.id) ?? job?.launch);
        },
        schedule: async (api, agent, immediate) => {
          const settings = await readSettings();
          const source = settings && (await resumableSource(api, agent.provider, settings));
          if (!source) return;
          await schedule(api, agent, source, null, now(), { onlyIfNone: false, notifyUser: false });
          if (immediate) {
            let moved: ResumeJob | null = null;
            await store.update(agent.id, (job) => {
              if (job?.state === "pending" && !job.waiting && !job.resetAt) {
                moved = { ...job, dueAt: now().toISOString() };
                return moved;
              }
              return undefined;
            });
            if (moved) {
              const target = moved as ResumeJob;
              await publishNotice(api, agent.id, target.noticeId, noticeForJob(target, now()));
              emitJobsChanged();
            }
          }
        },
      })
    : null;

  function rememberSession(request: PluginSessionOpenRequest): void {
    if (request.purpose === "interactive") launches.set(request.agentId, captureLaunch(request));
  }

  async function loadAgent(api: ResumerApi, agentId: string): Promise<PaseoAgent | null> {
    return (await api.agents.ref(agentId).refresh())?.agent ?? null;
  }

  /** The CLI behind a provider that is turned on, or null when its agents are not resumed. */
  async function resumableSource(
    api: ResumerApi,
    provider: string,
    settings: ProviderSettings,
  ): Promise<UsageSource | null> {
    if (!isProviderOn(provider, settings)) return null;
    return cliFor((await api.config.get()).config, provider);
  }

  async function onTurnEnded(event: TurnEnded, api: ResumerApi): Promise<void> {
    const { agent } = event;
    if (event.outcome.kind === "canceled") {
      await queues?.pause(agent.id, "canceled");
      let canceled: ResumeJob | null = null;
      await store.update(agent.id, (current) => {
        if (current?.state === "pending") canceled = current;
        return null;
      });
      if (canceled) {
        const prev = canceled as ResumeJob;
        await publishNotice(
          api,
          agent.id,
          prev.noticeId,
          terminalNotice(prev, "canceled", "new-turn", now()),
        );
        emitJobsChanged();
      }
      return;
    }
    const settings = await readSettings();
    const source = settings && (await resumableSource(api, agent.provider, settings));
    if (!source) {
      await queues?.pause(agent.id, "auto-resume-off");
      return;
    }
    const observedAt = now();
    // COMPAT(plugin-turn-timeline): added in v0.13, remove after 2027-04-22.
    // Older hosts and unit fixtures still include the completed turn; v0.16+ omits it.
    const timeline = event.timeline?.length
      ? [...event.timeline]
      : await timelineTail(api, agent.id);
    const last = timeline.at(-1);
    if (
      event.outcome.kind === "completed" &&
      last?.type === "plugin" &&
      last.kind === RESUME_NOTICE_KIND &&
      last.id === (await pendingClaudeNotification(api, agent.id, event.turnId))?.noticeId
    )
      return;
    if (await queues?.handled(agent.id, event.turnId, timeline)) return;
    const stop = detectLimitStop(event.outcome, timeline, observedAt);
    if (!stop) {
      // The agent finished a turn on its own terms; nothing is waiting and retries start over.
      let canceled: ResumeJob | null = null;
      await store.update(agent.id, (current) => {
        if (current?.state === "pending") canceled = current;
        return null;
      });
      if (canceled) {
        const prev = canceled as ResumeJob;
        await publishNotice(
          api,
          agent.id,
          prev.noticeId,
          terminalNotice(prev, "canceled", "new-turn", observedAt),
        );
        emitJobsChanged();
      }
      await queues?.ended(api, agent.id, event.turnId, event.outcome, timeline);
      await queues?.drive(api, agent.id);
      return;
    }
    const snapshot = await loadAgent(api, agent.id);
    if (!snapshot) return;
    await schedule(api, snapshot, source, stop.resetAt, observedAt, {
      onlyIfNone: false,
      notifyUser: true,
    });
    await queues?.limited(api, agent.id, event.turnId, timeline);
  }

  async function schedule(
    api: ResumerApi,
    agent: PaseoAgent,
    source: UsageSource,
    stated: Date | null,
    observedAt: Date,
    options: { onlyIfNone: boolean; notifyUser?: boolean },
  ): Promise<void> {
    const previous = (await store.list()).find((job) => job.agentId === agent.id);
    if (options.onlyIfNone && previous) return;
    const launch = launches.get(agent.id) ?? previous?.launch;
    const at = now();
    // A notice supplies the schedule; only bind identity here, leaving usage until delivery.
    const check = await inspect(api, agent, source, at, launch, stated ? "identity" : "usage");
    if (check.auth === "api") {
      await forget(agent.id);
      return;
    }
    const plan: Plan = stated ? { kind: "reset", resetAt: stated } : planFor(check, at);
    const settings = await readSettings();
    if (!settings || !isProviderOn(agent.provider, settings)) return;
    const resetAt = plan.kind === "reset" ? plan.resetAt : null;
    const key = resetAt ? minuteIso(resetAt) : null;
    const waiting = plan.kind === "check" ? plan.waiting : undefined;
    type ScheduleOutcome =
      | { kind: "unchanged" }
      | { kind: "scheduled"; job: ResumeJob; isNew: boolean }
      | { kind: "stopped"; noticeId: string; reason: ResumeNoticeReason; retries: number };
    const box: { outcome: ScheduleOutcome } = { outcome: { kind: "unchanged" } };
    await store.update(agent.id, (current) => {
      if (options.onlyIfNone && current) return undefined;
      if (current?.state === "pending" && current.resetAt === key && current.waiting === waiting)
        return undefined;
      const reuseNoticeId = current?.state === "pending" ? current.noticeId : undefined;
      const noticeId = reuseNoticeId ?? `auto-resume-${randomUUID()}`;
      const attempts =
        current && current.state !== "pending" ? current.attempts + 1 : (current?.attempts ?? 0);
      if (attempts >= MAX_ATTEMPTS) {
        log(`gave up on ${agent.id} after ${attempts} automatic continues hit a limit again`);
        box.outcome = {
          kind: "stopped",
          noticeId,
          reason: "max-attempts",
          retries: current?.retries ?? 0,
        };
        return null;
      }
      const retries = plan.kind === "retry" ? (current?.retries ?? 0) : 0;
      if (retries >= RETRY_DELAYS_MS.length) {
        log(
          `gave up on ${agent.id}: ${retries} continues stopped again while its usage windows were not used up`,
        );
        box.outcome = { kind: "stopped", noticeId, reason: "retries-exhausted", retries };
        return null;
      }
      const job: ResumeJob = {
        agentId: agent.id,
        provider: agent.provider,
        resetAt: key,
        dueAt:
          plan.kind === "retry"
            ? new Date(at.getTime() + RETRY_DELAYS_MS[retries]!).toISOString()
            : dueFor(plan.kind === "reset" ? plan.resetAt : null, at),
        baseline: agent.lastUserMessageAt ?? null,
        attempts,
        retries: plan.kind === "retry" ? retries + 1 : 0,
        state: "pending",
        noticeId,
        enabled: true,
        waiting,
        identity: check.identity,
        model: subscriptionModel(agent),
        launch,
      };
      log(
        `scheduled ${agent.id} (${agent.provider}) for ${job.dueAt}; ${plan.kind === "retry" ? `retry ${job.retries} of ${RETRY_DELAYS_MS.length}` : `reset ${key ?? "unknown"}`}`,
      );
      box.outcome = { kind: "scheduled", job, isNew: !reuseNoticeId };
      return job;
    });
    const { outcome } = box;
    if (outcome.kind === "unchanged") return;
    emitJobsChanged();
    const title = agent.title?.trim() || "Auto Resume";
    if (outcome.kind === "stopped") {
      await publishNotice(
        api,
        agent.id,
        outcome.noticeId,
        terminalNotice(
          { provider: agent.provider, resetAt: key, dueAt: null, retries: outcome.retries },
          "stopped",
          outcome.reason,
          at,
        ),
      );
      if (options.notifyUser) {
        await sendNotification({
          title,
          body: "Auto-resume stopped after repeated usage limits.",
          key: `auto-resume-stopped:${agent.id}:${outcome.noticeId}`,
          agentId: agent.id,
        });
      }
      return;
    }
    await publishNotice(api, agent.id, outcome.job.noticeId, noticeForJob(outcome.job, at));
    if (options.notifyUser && outcome.isNew) {
      const when = formatNotificationClock(outcome.job.dueAt, at);
      const body = outcome.job.waiting
        ? `Usage limit reached. Will recheck at ${when} and resume automatically.`
        : `Usage limit reached. Will resume automatically at ${when}.`;
      await sendNotification({
        title,
        body,
        key: `auto-resume-scheduled:${agent.id}:${outcome.job.noticeId}`,
        agentId: agent.id,
      });
    }
  }

  async function timelineTail(api: ResumerApi, agentId: string): Promise<AgentTimelineItem[]> {
    const page = await api.agents
      .ref(agentId)
      .timeline.refetch({ direction: "tail", limit: SCAN_TIMELINE_ITEMS });
    if (page.error) throw new Error("Could not read the agent's latest turn.");
    return [...page.entries]
      .sort((left, right) => left.seqStart - right.seqStart)
      .map((entry) => entry.item);
  }

  /**
   * Finds agents that a limit stopped while this plugin was not running (before install, or
   * during a reload), whose turn_ended was therefore never seen. Codex failures leave the
   * agent in `error` with the notice as `lastError`; Claude ends idle with a closing notice.
   */
  async function scan(api: ResumerApi): Promise<void> {
    const settings = await readSettings();
    if (!settings) return;
    const { config } = await api.config.get();
    // Visibility does not opt an agent out of recovery. Older host SDKs ignore this field.
    const filter = {
      statuses: ["idle", "error"] satisfies PaseoAgent["status"][],
      includeBackground: true,
    };
    const query: NonNullable<Parameters<ResumerApi["agents"]["list"]>[0]> = {
      filter,
      sort: [{ key: "updated_at", direction: "desc" }],
      page: { limit: 200 },
    };
    const { entries } = await api.agents.list(query).catch((error: unknown) => {
      // A newer SDK connected to an older daemon explicitly rejects inclusive discovery.
      if (
        !(error instanceof Error) ||
        error.message !== "Update the host to use background workspaces."
      )
        throw error;
      return api.agents.list({ ...query, filter: { statuses: filter.statuses } });
    });
    const since = now().getTime() - SCAN_WINDOW_MS;
    for (const { agent } of entries) {
      const source = isProviderOn(agent.provider, settings) ? cliFor(config, agent.provider) : null;
      if (!source || agent.archivedAt) continue;
      if (Date.parse(agent.updatedAt) < since) continue;
      if (
        agent.activeTurn ||
        agent.pendingPermissions.length > 0 ||
        agent.attentionReason === "permission"
      )
        continue;
      const observedAt = new Date(agent.updatedAt);
      let stop = null;
      if (agent.status === "error" && agent.lastError) {
        stop = detectLimitStop(
          { kind: "failed", error: { message: agent.lastError } },
          [],
          observedAt,
        );
      } else if (source === "claude" || source === "antigravity") {
        stop = detectLimitStop(
          { kind: "completed" },
          await timelineTail(api, agent.id),
          observedAt,
        );
      }
      if (stop)
        await withAgent(agent.id, () =>
          schedule(api, agent, source, stop.resetAt, observedAt, {
            onlyIfNone: true,
            notifyUser: false,
          }),
        );
    }
  }

  // Claude opens an autonomous turn for a subagent notification even when quota
  // prevents it from producing any output. Defer cancellation until we see the result.
  async function pendingClaudeNotification(
    api: ResumerApi,
    agentId: string,
    turnId: string | null,
  ): Promise<ResumeJob | null> {
    if (!turnId?.startsWith("autonomous-turn-")) return null;
    const job = (await store.list()).find((entry) => entry.agentId === agentId);
    if (job?.state !== "pending" || job.provider !== "claude") return null;
    const agent = await loadAgent(api, agentId);
    return agent?.provider === job.provider && (agent.lastUserMessageAt ?? null) === job.baseline
      ? job
      : null;
  }

  async function onTurnStarted(
    agentId: string,
    turnId: string | null = null,
    api: ResumerApi | null = paseo,
  ): Promise<void> {
    if (api && (await pendingClaudeNotification(api, agentId, turnId))) return;
    if (api) await queues?.started(api, agentId, turnId);
    let canceled: ResumeJob | null = null;
    await store.update(agentId, (job) => {
      if (job?.state !== "pending") return undefined;
      canceled = job;
      log(`canceled ${agentId}: a turn started before the scheduled continue`);
      return null;
    });
    if (canceled) {
      const prev = canceled as ResumeJob;
      await publishNotice(
        api ?? paseo,
        agentId,
        prev.noticeId,
        terminalNotice(prev, "canceled", "new-turn", now()),
      );
      emitJobsChanged();
    }
  }

  async function forget(agentId: string): Promise<void> {
    launches.delete(agentId);
    let canceled: ResumeJob | null = null;
    await store.update(agentId, (current) => {
      if (current?.state === "pending") canceled = current;
      return null;
    });
    if (canceled) {
      const prev = canceled as ResumeJob;
      await publishNotice(
        paseo,
        agentId,
        prev.noticeId,
        terminalNotice(prev, "canceled", "agent-changed", now()),
      );
      emitJobsChanged();
    }
    await queues?.pause(agentId, "agent-gone");
  }

  const isSameJob = (left: ResumeJob | null, right: ResumeJob) =>
    left !== null &&
    left.state === right.state &&
    left.dueAt === right.dueAt &&
    left.resetAt === right.resetAt &&
    left.identity === right.identity &&
    left.model === right.model &&
    left.retries === right.retries &&
    left.waiting === right.waiting &&
    left.baseline === right.baseline;

  async function fire(job: ResumeJob, api: ResumerApi, at: Date): Promise<void> {
    const queue = await queues?.get(job.agentId);
    if (queue?.messages.length && queue.status === "paused") return;
    const settings = await readSettings();
    if (!settings) return;
    if (!isProviderOn(job.provider, settings)) {
      await forgetTurnedOff(job);
      return;
    }
    const source = cliFor((await api.config.get()).config, job.provider);
    if (!source) {
      log(`canceled ${job.agentId}: ${job.provider} no longer runs Claude, Codex, or Antigravity`);
      let removed = false;
      await store.update(job.agentId, (current) => {
        if (!isSameJob(current, job)) return undefined;
        removed = true;
        return null;
      });
      if (removed) {
        await publishNotice(
          api,
          job.agentId,
          job.noticeId,
          terminalNotice(job, "canceled", "provider-unsupported", at),
        );
        emitJobsChanged();
      }
      await queues?.pause(job.agentId, "provider-unsupported");
      return;
    }
    if (!job.enabled) {
      log(`skipped ${job.agentId}: turned off in Auto Resume`);
      let removed = false;
      await store.update(job.agentId, (current) => {
        if (!isSameJob(current, job)) return undefined;
        removed = true;
        return null;
      });
      if (removed) {
        await publishNotice(
          api,
          job.agentId,
          job.noticeId,
          terminalNotice(job, "skipped", null, at),
        );
        emitJobsChanged();
      }
      await queues?.pause(job.agentId, "provider-off");
      return;
    }
    const agent = await loadAgent(api, job.agentId);
    const reason = skipReason(job, agent);
    if (reason) {
      log(`canceled ${job.agentId}: ${reason}`);
      let removed = false;
      await store.update(job.agentId, (current) => {
        if (!isSameJob(current, job)) return undefined;
        removed = true;
        return null;
      });
      if (removed) {
        if (agent) {
          await publishNotice(
            api,
            job.agentId,
            job.noticeId,
            terminalNotice(job, "canceled", skipNoticeReason(reason), at),
          );
        }
        emitJobsChanged();
      }
      await queues?.pause(job.agentId, "context-changed");
      return;
    }
    const check = await inspect(api, agent!, source, at, launches.get(job.agentId) ?? job.launch);
    if (
      check.auth === "api" ||
      (job.identity && check.identity && job.identity !== check.identity)
    ) {
      let removed = false;
      await store.update(job.agentId, (current) => {
        if (!isSameJob(current, job)) return undefined;
        removed = true;
        return null;
      });
      if (removed) {
        await publishNotice(
          api,
          job.agentId,
          job.noticeId,
          terminalNotice(job, "canceled", "account-changed", at),
        );
        emitJobsChanged();
      }
      await queues?.pause(job.agentId, "account-changed");
      log(`canceled ${job.agentId}: authentication, account or model changed`);
      return;
    }
    // A used-up window, or a stated reset still ahead, holds the continue until it renews.
    const held =
      check.auth !== "subscription"
        ? null
        : check.status === "limited"
          ? exhaustedReset(check, at)
          : job.resetAt && Date.parse(job.resetAt) > at.getTime()
            ? new Date(job.resetAt)
            : null;
    const ready = check.auth === "subscription" && check.status === "ready" && !held;
    if (!ready) {
      let deferred: ResumeJob | null = null;
      await store.update(job.agentId, (current) => {
        if (!current || !isSameJob(current, job) || !current.enabled) return undefined;
        deferred = {
          ...current,
          resetAt: held ? minuteIso(held) : current.resetAt,
          dueAt: dueFor(held, at),
          waiting: held ? undefined : check.auth !== "subscription" ? "auth" : "usage",
          identity: current.identity ?? check.identity,
          retries: held ? 0 : current.retries,
        };
        return deferred;
      });
      if (deferred) {
        const next = deferred as ResumeJob;
        await publishNotice(api, job.agentId, next.noticeId, noticeForJob(next, at));
        emitJobsChanged();
      }
      return;
    }
    // Claim before sending so a crash mid-send never delivers a second continue. The current
    // row decides: the job may have been turned off while the agent was being checked.
    const currentSettings = await readSettings();
    if (!currentSettings) return;
    if (!isProviderOn(job.provider, currentSettings)) {
      await forgetTurnedOff(job);
      return;
    }
    const finalAgent = await loadAgent(api, job.agentId);
    const finalReason = skipReason(job, finalAgent);
    if (finalReason) {
      let removed = false;
      await store.update(job.agentId, (current) => {
        if (!isSameJob(current, job)) return undefined;
        removed = true;
        return null;
      });
      if (removed) {
        if (finalAgent) {
          await publishNotice(
            api,
            job.agentId,
            job.noticeId,
            terminalNotice(job, "canceled", skipNoticeReason(finalReason), at),
          );
        }
        emitJobsChanged();
      }
      await queues?.pause(job.agentId, "agent-changed");
      return;
    }
    const claimed = await store.update(job.agentId, (current) =>
      current && isSameJob(current, job) && current.enabled
        ? {
            ...current,
            identity: check.identity,
            waiting: undefined,
            state: "sending",
            messageId: randomUUID(),
          }
        : undefined,
    );
    if (claimed?.state !== "sending") return;
    if (queues && !(await queues.beforeContinue(claimed, claimed.messageId!, finalAgent!))) {
      await store.update(job.agentId, (current) =>
        current?.state === "sending" && current.messageId === claimed.messageId ? null : undefined,
      );
      await publishNotice(
        api,
        job.agentId,
        claimed.noticeId,
        terminalNotice(claimed, "canceled", "agent-changed", at),
      );
      emitJobsChanged();
      return;
    }
    await publishNotice(api, job.agentId, claimed.noticeId, noticeForJob(claimed, at));
    emitJobsChanged();
    try {
      await api.agents
        .ref(job.agentId)
        .send(CONTINUE_PROMPT, { messageId: claimed.messageId, activeTurnBehavior: "steer" });
      await queues?.accepted(api, job.agentId);
      const sentJob = await store.update(job.agentId, (current) =>
        current?.state === "sending" ? { ...current, state: "sent" } : undefined,
      );
      if (sentJob) {
        await publishNotice(api, job.agentId, sentJob.noticeId, noticeForJob(sentJob, now()));
      }
      emitJobsChanged();
      log(`continued ${job.agentId}`);
    } catch (error) {
      await store.update(job.agentId, (current) =>
        current?.state === "sending" ? null : undefined,
      );
      await publishNotice(
        api,
        job.agentId,
        claimed.noticeId,
        terminalNotice(claimed, "stopped", "delivery-failed", now()),
      );
      emitJobsChanged();
      await queues?.pause(job.agentId, "continue-delivery-unknown");
      await sendNotification({
        title: finalAgent?.title?.trim() || "Auto Resume",
        body: "Could not deliver the automatic continue prompt.",
        key: `auto-resume-failed:${job.agentId}:${claimed.noticeId ?? claimed.dueAt}`,
        agentId: job.agentId,
      });
      console.error(`[usage-auto-resume] could not continue ${job.agentId}`, String(error));
    }
  }

  async function forgetTurnedOff(job: ResumeJob): Promise<void> {
    let removed = false;
    await store.update(job.agentId, (current) => {
      if (!isSameJob(current, job)) return undefined;
      removed = true;
      return null;
    });
    if (removed) {
      await publishNotice(
        paseo,
        job.agentId,
        job.noticeId,
        terminalNotice(job, "canceled", "provider-off", now()),
      );
      emitJobsChanged();
    }
    log(`canceled ${job.agentId}: automatic resume is turned off for ${job.provider}`);
    await queues?.pause(job.agentId, "provider-off");
  }

  /** Turning a provider off also retires the reservations it already has. */
  async function reconcileProviders(): Promise<void> {
    const settings = await readSettings();
    if (!settings) return;
    for (const job of await store.list()) {
      if (job.state === "pending" && !isProviderOn(job.provider, settings))
        await forgetTurnedOff(job);
    }
    for (const queue of (await options.queueStore?.list()) ?? []) {
      if (!isProviderOn(queue.provider, settings))
        await queues?.pause(queue.agentId, "provider-off");
    }
  }

  async function tick(): Promise<void> {
    const api = paseo;
    if (!api || ticking) return;
    ticking = true;
    try {
      const at = now();
      for (const job of await store.list()) {
        if (job.state !== "pending" || Date.parse(job.dueAt) > at.getTime()) continue;
        await withAgent(job.agentId, () => fire(job, api, at)).catch((error) =>
          console.error(
            `[usage-auto-resume] resume check failed for ${job.agentId}`,
            String(error),
          ),
        );
      }
      for (const queue of (await options.queueStore?.list()) ?? []) {
        await withAgent(queue.agentId, () => queues!.drive(api, queue.agentId));
      }
    } finally {
      ticking = false;
    }
  }

  // Scoped clients disconnect when the RPC returns. Only older hosts share the same
  // long-lived client across handlers and omit it from the server context.
  function attach(api: ResumerApi): Promise<void> {
    const background = options.service ?? api;
    paseo = background;
    if (attaching) return attaching;
    attaching = recover()
      .then(reconcileProviders)
      .then(() => scan(background))
      .catch((error) => console.error("[usage-auto-resume] startup scan failed", String(error)))
      .then(tick);
    return attaching;
  }

  /** A job left mid-send by a crash may already have been delivered, so it is dropped. */
  function recover(): Promise<void> {
    recovering ??= recoverOnce();
    return recovering;
  }

  async function recoverOnce(): Promise<void> {
    await queues?.recover();
    for (const job of await store.list()) {
      if (job.state !== "sending") continue;
      let dropped: ResumeJob | null = null;
      await store.update(job.agentId, (current) => {
        if (current?.state !== "sending") return undefined;
        dropped = current;
        return null;
      });
      if (dropped) {
        const prev = dropped as ResumeJob;
        await publishNotice(
          paseo,
          job.agentId,
          prev.noticeId,
          terminalNotice(prev, "stopped", "interrupted", now()),
        );
        emitJobsChanged();
      }
      // A crash can happen after claiming the job but before claiming the queue in its
      // separate file. Keep those messages reviewable even outside the startup scan window.
      await queues?.pause(job.agentId, "resume-delivery-unknown");
      log(`dropped interrupted continue for ${job.agentId}`);
    }
  }

  /** Jobs still ahead, with the agent's title and project for display. */
  async function listScheduled(api: ResumerApi): Promise<ScheduledJob[]> {
    const jobs = (await store.list()).filter(
      (job) => job.state === "pending" || job.state === "sending",
    );
    const rows = await Promise.all(
      jobs.map(async (job): Promise<ScheduledJob> => {
        const loaded = await api.agents
          .ref(job.agentId)
          .refresh()
          .catch(() => null);
        return {
          agentId: job.agentId,
          provider: job.provider,
          title: loaded?.agent.title?.trim() || null,
          projectName: loaded?.project?.projectName ?? null,
          workspaceName: loaded?.project?.workspaceName ?? null,
          resetAt: job.resetAt,
          dueAt: job.dueAt,
          enabled: job.enabled,
          sending: job.state === "sending",
          waiting: job.waiting,
        };
      }),
    );
    return rows.sort((left, right) => left.dueAt.localeCompare(right.dueAt));
  }

  /** Turns one pending job on or off; `dueAt` pins the job the screen showed. */
  async function setEnabled(agentId: string, dueAt: string, enabled: boolean): Promise<boolean> {
    let updated: ResumeJob | null = null;
    await store.update(agentId, (current) => {
      if (current?.state !== "pending" || current.dueAt !== dueAt) return undefined;
      log(`${enabled ? "turned on" : "turned off"} ${agentId}`);
      updated = { ...current, enabled };
      return updated;
    });
    if (updated) {
      const target = updated as ResumeJob;
      await publishNotice(paseo, agentId, target.noticeId, noticeForJob(target, now()));
      emitJobsChanged();
      return true;
    }
    return false;
  }

  /**
   * Turns the jobs the screen showed on or off and counts the ones that flipped. Jobs scheduled
   * after the screen loaded are not in `jobs`, and one being sent is no longer pending.
   */
  async function setAllEnabled(
    enabled: boolean,
    jobs: ReadonlyArray<{ agentId: string; dueAt: string }>,
  ): Promise<number> {
    const flipped: ResumeJob[] = [];
    for (const { agentId, dueAt } of jobs) {
      await store.update(agentId, (current) => {
        if (current?.state !== "pending" || current.dueAt !== dueAt || current.enabled === enabled)
          return undefined;
        log(`${enabled ? "turned on" : "turned off"} ${agentId}`);
        const next = { ...current, enabled };
        flipped.push(next);
        return next;
      });
    }
    if (flipped.length) {
      const at = now();
      await Promise.all(
        flipped.map((job) =>
          publishNotice(paseo, job.agentId, job.noticeId, noticeForJob(job, at)),
        ),
      );
      emitJobsChanged();
    }
    return flipped.length;
  }

  /**
   * Moves one pending job to `newDueAt` and turns it on, like changing an alarm's time;
   * `dueAt` pins the job the screen showed.
   */
  async function reschedule(
    agentId: string,
    dueAt: string,
    newDueAt: string,
  ): Promise<RescheduleResult> {
    let result: RescheduleResult = { changed: false, reason: "changed" };
    let moved: ResumeJob | null = null;
    const at = now();
    const target = new Date(newDueAt);
    await store.update(agentId, (current) => {
      if (current?.state === "sending" && current.dueAt === dueAt)
        result = { changed: false, reason: "sending" };
      if (current?.state !== "pending" || current.dueAt !== dueAt) return undefined;
      const { earliest, latest } = rescheduleWindow(current.resetAt, at.getTime());
      if (target.getTime() < earliest) {
        result = {
          changed: false,
          reason: "too-early",
          earliest: new Date(earliest).toISOString(),
        };
        return undefined;
      }
      if (target.getTime() > latest) {
        result = { changed: false, reason: "too-late" };
        return undefined;
      }
      const next = target.toISOString();
      result = { changed: true, dueAt: next };
      log(
        `rescheduled ${agentId} for ${next} (was ${current.dueAt}${current.enabled ? "" : "; turned on"})`,
      );
      moved = { ...current, dueAt: next, enabled: true };
      return moved;
    });
    if (moved) {
      const updated = moved as ResumeJob;
      await publishNotice(paseo, agentId, updated.noticeId, noticeForJob(updated, at));
      emitJobsChanged();
    }
    return result;
  }

  return {
    rememberSession,
    start: () => (options.service ? attach(options.service) : recover()),
    attach,
    onTurnEnded: (event: TurnEnded, api: ResumerApi) =>
      withAgent(event.agent.id, () => onTurnEnded(event, api)),
    onTurnStarted: (agentId: string, turnId: string | null = null, api?: ResumerApi) =>
      withAgent(agentId, () => onTurnStarted(agentId, turnId, api)),
    forget: (agentId: string) => withAgent(agentId, () => forget(agentId)),
    tick,
    recover,
    scan,
    listScheduled,
    setEnabled,
    setAllEnabled,
    reschedule,
    reconcileProviders,
    holdQueue: (agentId: string, reason: QueueReason) =>
      withAgent(agentId, async () => {
        await queues?.pause(agentId, reason);
      }),
    listQueues: (api: ResumerApi, agentId?: string) =>
      queues ? queues.list(api, agentId) : Promise.resolve([]),
    addQueuedMessage: (api: ResumerApi, agentId: string, id: string, text: string) =>
      withAgent(agentId, () => {
        if (!queues) throw new Error("The follow-up queue is unavailable.");
        return queues.add(api, agentId, id, text);
      }),
    removeQueuedMessage: (api: ResumerApi, agentId: string, id: string) =>
      withAgent(agentId, () => {
        if (!queues) throw new Error("The follow-up queue is unavailable.");
        return queues.remove(api, agentId, id);
      }),
    resumeQueue: (api: ResumerApi, agentId: string, uncertain?: "retry" | "skip") =>
      withAgent(agentId, () => {
        if (!queues) throw new Error("The follow-up queue is unavailable.");
        return queues.resume(api, agentId, uncertain);
      }),
    pauseQueue: (api: ResumerApi, agentId: string) =>
      withAgent(agentId, async () => {
        if (!queues) throw new Error("The follow-up queue is unavailable.");
        const queue = await queues.pauseByUser(api, agentId);
        const current = (await store.list()).find((entry) => entry.agentId === agentId);
        if (current?.state === "pending" && !current.enabled) {
          await publishNotice(api, agentId, current.noticeId, noticeForJob(current, now()));
          emitJobsChanged();
        }
        return queue;
      }),
  };
}
