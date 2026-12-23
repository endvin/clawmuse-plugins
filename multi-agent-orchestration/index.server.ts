import { homedir } from "node:os";
import { join } from "node:path";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import {
  controlRunRpc,
  createRunRpc,
  decideGateRpc,
  delegateTargetsRpc,
  getRunRpc,
  listRunsRpc,
  mutateTaskRpc,
  replyMailRpc,
  sendMailRpc,
  subscribeOrchUpdatesRpc,
} from "./shared/contracts.js";
import { createOrchestrationEngine } from "./server/engine.js";
import { OrchestrationStore } from "./server/store.js";

export default function contribute(server: PluginServerContext) {
  const rootDir = join(
    process.env.PASEO_HOME || join(homedir(), ".paseo"),
    "multi-agent-orchestration",
  );
  const store = new OrchestrationStore(rootDir);
  const reportError = (error: unknown) => console.error("[multi-agent-orchestration]", error);

  const engine = createOrchestrationEngine({
    store,
    notifications: server.notifications,
    reportError,
  });

  const stops = [
    server.addHook("agent.open.before", ({ request }) => engine.handleAgentOpenBefore(request)),
    server.addHook("agent.prompt.before", ({ request }, { paseo }) =>
      engine.handleAgentPromptBefore(request, paseo),
    ),
    server.addHook("agent.permission.before", async (event, { paseo }) => {
      void engine.handleAgentPermissionBefore(event, paseo).catch(reportError);
    }),
    server.addHook("agent.permission.after", async (event, { paseo }) => {
      void engine.handleAgentPermissionAfter(event, paseo).catch(reportError);
    }),
    server.addHook("agent.turn.after", async (event, { paseo }) => {
      void engine.handleAgentTurnAfter(event, paseo).catch(reportError);
    }),
    server.addHook("agent.archive.after", async (event, { paseo }) => {
      void engine.handleAgentArchiveAfter(event, paseo).catch(reportError);
    }),
  ];

  server.handle(listRunsRpc, async (input) => ({
    runs: await engine.listRuns(input),
  }));

  server.handle(getRunRpc, async ({ runId }) => ({
    snapshot: await engine.getRunSnapshot(runId),
  }));

  server.handle(createRunRpc, (input, { paseo }) => engine.createRun(paseo, input));

  server.handle(delegateTargetsRpc, (input, { paseo }) => engine.delegateTargets(paseo, input));

  server.handle(controlRunRpc, (input, { paseo }) => engine.controlRun(paseo, input));

  server.handle(mutateTaskRpc, (input, { paseo }) => engine.mutateTasks(paseo, input));

  server.handle(decideGateRpc, (input, { paseo }) =>
    engine.decideGate(paseo, {
      ...input,
      callerRole: "human",
    }),
  );

  server.handle(sendMailRpc, (input, { paseo }) =>
    engine.sendMail(paseo, {
      ...input,
      from: "human",
    }),
  );

  server.handle(replyMailRpc, (input, { paseo }) =>
    engine.replyMail(paseo, {
      ...input,
      from: "human",
    }),
  );

  server.handle(subscribeOrchUpdatesRpc, async (input, { push, signal }) => {
    const publishCurrent = async () => {
      const runs = await engine.listRuns({
        workspaceId: input.workspaceId,
      });
      const targetRunId = runs.find((run) => run.id === input.runId)?.id ?? runs[0]?.id;
      const activeSnapshot = targetRunId ? await engine.getRunSnapshot(targetRunId) : null;
      await push({ runs, activeSnapshot });
    };

    let dirty = true;
    let publishing = false;
    async function flush() {
      if (publishing) return;
      publishing = true;
      try {
        while (dirty && !signal.aborted) {
          dirty = false;
          await publishCurrent();
        }
      } finally {
        publishing = false;
      }
    }
    const unsubscribe = engine.subscribeUpdates(() => {
      dirty = true;
      void flush().catch(reportError);
    });
    try {
      await flush();
      await new Promise<void>((resolve) => {
        if (signal.aborted) {
          resolve();
          return;
        }
        signal.addEventListener("abort", () => resolve(), { once: true });
      });
    } finally {
      unsubscribe();
    }
  });

  return () => {
    for (const stop of stops) stop();
    engine.dispose();
  };
}
