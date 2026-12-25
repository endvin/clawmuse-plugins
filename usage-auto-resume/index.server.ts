import type { PluginServerContext } from "@getpaseo/plugin/server";
import { discoverProviders } from "./server/providers";
import { createResumer } from "./server/resumer";
import { createJobStore } from "./server/store";
import { createQueueStore } from "./server/queue-store";
import type { PaseoApi } from "./server/paseo-types";
import {
  addQueuedMessageRpc,
  listProvidersRpc,
  listQueuesRpc,
  listScheduledRpc,
  pauseQueueRpc,
  removeQueuedMessageRpc,
  rescheduleRpc,
  resumeQueueRpc,
  scheduledJobsSubscription,
  setAllEnabledRpc,
  setEnabledRpc,
  type ScheduledJob,
} from "./shared/rpc";
import { providerSettings } from "./shared/settings";

const TICK_MS = 30_000;

export default function contribute(server: PluginServerContext & { readonly paseo?: PaseoApi }) {
  const settings = server.registerSettings(providerSettings);
  const watchers = new Set<{
    push: (event: { jobs: ScheduledJob[] }) => Promise<void>;
    paseo: Parameters<typeof discoverProviders>[0] & {
      agents: Parameters<ReturnType<typeof createResumer>["attach"]>[0]["agents"];
    };
  }>();
  let broadcastQueued = false;
  let broadcastRunning = false;
  const broadcastJobs = async () => {
    if (broadcastRunning) {
      broadcastQueued = true;
      return;
    }
    broadcastRunning = true;
    try {
      do {
        broadcastQueued = false;
        const active = [...watchers];
        if (!active.length) break;
        const jobs = await resumer.listScheduled(active[0]!.paseo);
        await Promise.allSettled(active.map((watcher) => watcher.push({ jobs })));
      } while (broadcastQueued);
    } catch (error) {
      console.error("[usage-auto-resume] could not push scheduled jobs update", String(error));
    } finally {
      broadcastRunning = false;
    }
  };
  const resumer = createResumer({
    store: createJobStore(),
    queueStore: createQueueStore(),
    service: server.paseo,
    readSettings: async () => {
      const current = await settings.read();
      if (current.status === "ready") return current.values;
      console.error(
        "[usage-auto-resume] settings unreadable; automatic resumes are waiting",
        current.error,
      );
      return null;
    },
    onJobsChanged: () => {
      if (watchers.size > 0) void broadcastJobs();
    },
    notify: async ({ title, body, key, agentId }) => {
      const send = server.notifications?.send;
      if (typeof send !== "function") return;
      await send({
        title,
        body,
        key,
        open: { type: "agent", agentId },
        data: { agentId },
      });
    },
  });
  const report = (error: unknown) =>
    console.error("[usage-auto-resume] hook failed", String(error));
  void resumer.start().catch(report);

  // Hooks return at once: detection reads the agent and usage, which must not hold up the daemon.
  const stops = [
    server.before("agent.session_open", ({ request }) => resumer.rememberSession(request)),
    settings.subscribe(() => void resumer.reconcileProviders().catch(report)),
    server.on("agent.turn_started", (event, { paseo }) => {
      void resumer.attach(paseo);
      void resumer.onTurnStarted(event.agent.id, event.turnId, paseo).catch(report);
    }),
    server.on("agent.turn_ended", (event, { paseo }) => {
      void resumer.attach(paseo);
      void resumer.onTurnEnded(event, paseo).catch(report);
    }),
    server.on("agent.archived", (event, { paseo }) => {
      void resumer.attach(paseo);
      void resumer.forget(event.agent.id).catch(report);
    }),
    server.on("agent.permission_requested", (_event, { paseo }) => void resumer.attach(paseo)),
    server.on("agent.created", (_event, { paseo }) => void resumer.attach(paseo)),
    // Idle runtime collection also emits closed. Preserve the reservation until
    // the due-time refresh can check the persisted agent, or archive cancels it.
    server.on("agent.closed", (_event, { paseo }) => void resumer.attach(paseo)),
  ];
  // On older hosts, opening the screen can start checks before the first hook.
  server.handle(listScheduledRpc, async (_input, { paseo }) => {
    void resumer.attach(paseo);
    return { jobs: await resumer.listScheduled(paseo) };
  });
  server.handle(scheduledJobsSubscription, (_input, { paseo, push, signal }) => {
    void resumer.attach(paseo);
    const watcher = { push, paseo };
    watchers.add(watcher);
    signal.addEventListener(
      "abort",
      () => {
        watchers.delete(watcher);
      },
      { once: true },
    );
    void resumer
      .listScheduled(paseo)
      .then((jobs) => (signal.aborted ? undefined : push({ jobs })))
      .catch(report);
  });
  server.handle(listProvidersRpc, async (_input, { paseo }) => {
    void resumer.attach(paseo);
    return { providers: await discoverProviders(paseo) };
  });
  server.handle(setEnabledRpc, async ({ agentId, dueAt, enabled }, { paseo }) => {
    void resumer.attach(paseo);
    return { changed: await resumer.setEnabled(agentId, dueAt, enabled) };
  });
  server.handle(setAllEnabledRpc, async ({ enabled, jobs }, { paseo }) => {
    void resumer.attach(paseo);
    return { changed: await resumer.setAllEnabled(enabled, jobs) };
  });
  server.handle(rescheduleRpc, async ({ agentId, dueAt, newDueAt }, { paseo }) => {
    void resumer.attach(paseo);
    return resumer.reschedule(agentId, dueAt, newDueAt);
  });
  server.handle(listQueuesRpc, async ({ agentId }, { paseo }) => {
    await resumer.attach(paseo);
    return { queues: await resumer.listQueues(paseo, agentId) };
  });
  server.handle(addQueuedMessageRpc, async ({ agentId, id, text }, { paseo }) => {
    await resumer.attach(paseo);
    return { queue: await resumer.addQueuedMessage(paseo, agentId, id, text) };
  });
  server.handle(removeQueuedMessageRpc, async ({ agentId, id }, { paseo }) => {
    await resumer.attach(paseo);
    return resumer.removeQueuedMessage(paseo, agentId, id);
  });
  server.handle(resumeQueueRpc, async ({ agentId, uncertain }, { paseo }) => {
    await resumer.attach(paseo);
    const queue = await resumer.resumeQueue(paseo, agentId, uncertain);
    void resumer.tick().catch(report);
    return { queue };
  });
  server.handle(pauseQueueRpc, async ({ agentId }, { paseo }) => {
    await resumer.attach(paseo);
    return { queue: await resumer.pauseQueue(paseo, agentId) };
  });
  const timer = setInterval(() => void resumer.tick().catch(report), TICK_MS);

  return () => {
    clearInterval(timer);
    watchers.clear();
    for (const stop of stops) stop();
  };
}
