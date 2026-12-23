import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PluginHookContext } from "@getpaseo/plugin/server";
import { createOrchestrationEngine } from "./engine.js";
import { OrchestrationStore } from "./store.js";
import { collectTargetMentions, parseDirectFanoutPrompt } from "../shared/mentions.js";
import { orchRunTimelineCardSchema } from "../shared/contracts.js";
import { resolveChildModeWithinCeiling } from "./mode-ceiling.js";

type PaseoApi = PluginHookContext["paseo"];

const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "orch-test-"));
  roots.push(root);
  const store = new OrchestrationStore(root);
  const engine = createOrchestrationEngine({ store, askShortWaitMs: 0 });
  const send = vi.fn(async () => {});
  const archive = vi.fn(async () => {});
  const append = vi.fn(async ({ data }) => orchRunTimelineCardSchema.parse(data));
  const workers: string[] = [];
  const create = vi.fn(async () => {
    const id = "worker-" + workers.length;
    workers.push(id);
    return { id, workspaceId: "ws", send, archive };
  });
  const createWorkspace = vi.fn(async () => ({ id: "wt", directory: "/wt" }));
  const paseo = {
    config: {
      get: async () => ({
        config: {
          agentProfiles: [
            {
              name: "UI Work",
              id: "profile-id",
              provider: "codex",
              model: "custom",
              systemPrompt: "UI",
            },
          ],
        },
      }),
    },
    providers: { listModes: async () => ({ modes: [{ id: "auto" }, { id: "full-access" }] }) },
    agents: {
      ref: () => ({
        refresh: async () => ({
          agent: { workspaceId: "ws", cwd: "/repo", currentModeId: "auto" },
        }),
        timeline: { append },
        send,
        archive,
      }),
      create,
    },
    workspaces: { create: createWorkspace, ref: () => ({ agents: { create } }) },
  } as unknown as PaseoApi;
  const report = (index: number, outcome: "completed" | "failed" = "completed") =>
    engine.reportWorkerTask(paseo, {
      callerAgentId: workers[index]!,
      summary: "report " + index,
      outcome,
    });
  return { root, engine, paseo, create, workers, send, append, archive, createWorkspace, report };
}
const context = {
  title: "run",
  coordinatorAgentId: "parent",
  workspaceId: "ws",
  cwd: "/repo",
  defaultIsolation: "local" as const,
};
const task = (slug: string) => ({
  slug,
  title: slug,
  prompt: "implement " + slug,
  provider: "codex/sample",
});

describe("orchestration", () => {
  it("rejects malformed graphs and unresolvable gate names before dispatch", async () => {
    const { engine, paseo, create } = await fixture();
    const run = (overrides: object) =>
      engine.createRun(paseo, { ...context, tasks: [{ ...task("a"), ...overrides }] });
    await expect(run({ dependsOn: ["a"] })).rejects.toThrow(/cycle/);
    await expect(run({ gatedBy: ["missing"] })).rejects.toThrow(/Unknown gate/);
    await expect(run({ dependsOn: ["missing"] })).rejects.toThrow(/unknown task/);
    expect(create).not.toHaveBeenCalled();
  });
  it("serializes conflicting paths, permits independent work, and gates dependent review", async () => {
    const { engine, paseo, workers, report, send, root, append } = await fixture();
    const input = {
      ...context,
      clientRequestId: "run-once",
      tasks: [
        { ...task("a"), paths: ["src"] },
        { ...task("b"), paths: ["src/main"] },
        task("c"),
        { ...task("review"), readOnly: true, dependsOn: ["a", "b", "c"], gatedBy: ["human"] },
      ],
      gates: [{ slug: "human", title: "Review", question: "Proceed?" }],
    };
    const [{ snapshot }, duplicate] = await Promise.all([
      engine.createRun(paseo, input),
      engine.createRun(paseo, input),
    ]);
    expect(snapshot.run.id).toBe(duplicate.snapshot.run.id);
    expect(snapshot.tasks.map((t) => t.status)).toEqual([
      "dispatched",
      "blocked",
      "dispatched",
      "pending",
    ]);
    expect(workers).toHaveLength(2);
    await expect(engine.createRun(paseo, { ...input, title: "changed" })).rejects.toThrow(
      /conflict/,
    );
    const index = snapshot.dispatches.findIndex((d) => d.taskId === snapshot.tasks[0]!.id);
    const first = workers.indexOf(snapshot.dispatches[index]!.agentId!);
    await report(first);
    expect(workers).toHaveLength(3);
    await Promise.all([report(1 - first), report(2)]);
    const runId = snapshot.run.id;
    const decision = { runId, gateId: "human", decision: "approve" as const };
    await expect(
      engine.decideGate(paseo, { ...decision, callerRole: "coordinator" }),
    ).rejects.toThrow(/human_only/);
    const approved = await engine.decideGate(paseo, { ...decision, callerRole: "human" });
    expect(approved.snapshot.dispatches.at(-1)?.modeId).toBe("read-only");
    expect(send).toHaveBeenCalledWith(expect.stringContaining("report 2"), expect.anything());
    const done = await report(3);
    expect(done.snapshot.run.status).toBe("completed");
    expect(append).toHaveBeenLastCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ status: "completed" }) }),
    );
    expect(await new OrchestrationStore(root).getSnapshot(runId)).toEqual(done.snapshot);
  });
  it("does not fall back to local edits on worktree failure or unknown profiles", async () => {
    const { engine, paseo, createWorkspace, create } = await fixture();
    createWorkspace.mockRejectedValue(new Error("no git"));
    const { snapshot } = await engine.createRun(paseo, {
      ...context,
      maxConcurrency: 1,
      tasks: [
        { ...task("a"), isolation: "worktree", maxAttempts: 2 },
        { ...task("b"), profileName: "missing" },
      ],
    });
    expect(create).not.toHaveBeenCalled();
    expect(createWorkspace).toHaveBeenCalledTimes(2);
    expect(snapshot.run.status).toBe("failed");
    expect(snapshot.tasks[1]?.latestError).toMatch(/profile/);
  });
  it("prevents superseded workers from overwriting a retry or reviving a canceled run", async () => {
    const { engine, paseo, report, workers } = await fixture();
    const { snapshot } = await engine.createRun(paseo, {
      ...context,
      tasks: [{ ...task("a"), maxAttempts: 2 }],
    });
    await report(0, "failed");
    expect(workers).toHaveLength(2);
    await expect(report(0)).rejects.toThrow();
    await engine.controlRun(paseo, { runId: snapshot.run.id, action: "cancel" });
    await expect(report(1)).rejects.toThrow();
  });
  it("blocks for questions, resumes once and respects pause", async () => {
    const { engine, paseo, workers, report } = await fixture();
    const { snapshot } = await engine.createRun(paseo, {
      ...context,
      tasks: [task("a"), { ...task("b"), dependsOn: ["a"] }],
    });
    const runId = snapshot.run.id;
    const ask = await engine.askWorkerMail(paseo, {
      callerAgentId: workers[0]!,
      question: "scope?",
    });
    const reply = { runId, askMailId: ask.askMail.id, from: "human" as const, body: "src" };
    await engine.replyMail(paseo, reply);
    await expect(engine.replyMail(paseo, reply)).rejects.toThrow();
    await engine.controlRun(paseo, { runId, action: "pause" });
    await report(0);
    expect(workers).toHaveLength(1);
    await engine.controlRun(paseo, { runId, action: "resume" });
    expect(workers).toHaveLength(2);
  });
  it("resolves profiles and fan-out modifiers without re-dispatching repeated prompts", async () => {
    const { engine, paseo, create, createWorkspace } = await fixture();
    const request = {
      agentId: "parent",
      clientMessageId: "msg",
      text: ">> profile:ui-work，model:codex/test+ro 检查",
    };
    await engine.handleAgentPromptBefore(request, paseo);
    await engine.handleAgentPromptBefore(request, paseo);
    expect(create).toHaveBeenCalledTimes(2);
    expect(createWorkspace).toHaveBeenCalledTimes(1);
    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({
        config: expect.objectContaining({ provider: "codex/custom", systemPrompt: "UI" }),
      }),
    );
    expect(
      collectTargetMentions(
        "先让 (model:claude/minimax/M4[1m]+worktree) 处理，再找 agent:abcd。",
      ).map((m) => m.target),
    ).toEqual(["claude/minimax/M4[1m]", "abcd"]);
    expect(parseDirectFanoutPrompt(">> explain model:codex/example")).toBeNull();
  });
  it("withdraws approvals on cancel and rejects late decisions", async () => {
    const { engine, paseo, workers } = await fixture();
    const { snapshot } = await engine.createRun(paseo, { ...context, tasks: [task("a")] });
    const { gate } = await engine.requestWorkerGate(paseo, {
      callerAgentId: workers[0]!,
      title: "Publish",
      question: "Proceed?",
    });
    const runId = snapshot.run.id;
    const canceled = await engine.controlRun(paseo, { runId, action: "cancel" });
    expect(canceled.snapshot.gates[0]?.status).toBe("canceled");
    await expect(
      engine.decideGate(paseo, {
        runId,
        gateId: gate.id,
        decision: "approve",
        callerRole: "human",
      }),
    ).rejects.toThrow(/pending/);
  });
  it("rejects unsupported or elevated worker modes", () => {
    const modes = [{ id: "full-access" }, { id: "default" }];
    expect(() =>
      resolveChildModeWithinCeiling({
        availableModes: modes,
        parentModeId: "default",
        requestedModeId: "full-access",
      }),
    ).toThrow();
    expect(() =>
      resolveChildModeWithinCeiling({
        availableModes: modes,
        parentModeId: "default",
        readOnly: true,
      }),
    ).toThrow();
  });
});
