import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import type { PaseoAgent } from "@getpaseo/client";
import type { AgentTimelineItem } from "@getpaseo/protocol/agent-types";
import type { PluginTurnOutcome } from "@getpaseo/plugin/server";
import {
  CONTINUE_PROMPT,
  createResumer,
  type TurnEnded,
  type ResumeNotification,
  type ResumerApi,
} from "./resumer";
import { createJobStore, type JobStore } from "./store";
import { createQueueStore } from "./queue-store";
import { QueueSchema } from "../shared/rpc";
import {
  RESUME_NOTICE_KIND,
  RESUME_NOTICE_VERSION,
  ResumeNoticeDataSchema,
  type ResumeNoticeData,
} from "../shared/timeline";
import { DEFAULT_PROVIDER_SETTINGS, type ProviderSettings } from "../shared/settings";
import { accountEmail } from "./usage";
import {
  createSubscriptionReader,
  unknownCheck,
  type SubscriptionCheck,
  type SubscriptionReader,
} from "./subscription";

const START = new Date("2026-10-06T03:00:00.000Z");
const MINUTE = 60_000;
const CODEX_LIMIT = "You've hit your usage limit. Upgrade to Pro or try again in 2 hours.";
const CLAUDE_LIMIT = "You've hit your limit · resets 3pm (Asia/Seoul)";
const MAIN_EMAIL = "main@example.com";
const SUB_EMAIL = "sub@example.com";
const CODEX_EMAIL = "codex@example.com";
const ANTIGRAVITY_EMAIL = "antigravity@example.com";
const ANTIGRAVITY_LIMIT =
  'Cloud Code Assist API error (429): {"error":{"code":429,"message":"Individual quota reached. Resets in 2h.","status":"RESOURCE_EXHAUSTED"}}';

let dir: string;
let store: JobStore;
let clock: Date;
const savedCodexHome = process.env.CODEX_HOME;

const jwt = (claims: Record<string, unknown>) =>
  ["header", Buffer.from(JSON.stringify(claims)).toString("base64url"), "signature"].join(".");

/** Writes the files each CLI keeps its signed-in account in, as the agents' homes. */
async function signIn(home: string, file: string, contents: unknown) {
  await mkdir(home, { recursive: true });
  await writeFile(join(home, file), JSON.stringify(contents));
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "usage-auto-resume-"));
  store = createJobStore(join(dir, "jobs.json"));
  clock = START;
  await signIn(join(dir, "claude"), ".claude.json", { oauthAccount: { emailAddress: MAIN_EMAIL } });
  await signIn(join(dir, "claude-sub"), ".claude.json", {
    oauthAccount: { emailAddress: SUB_EMAIL },
  });
  await signIn(join(dir, "codex"), "auth.json", {
    tokens: { id_token: jwt({ email: CODEX_EMAIL }), access_token: "opaque" },
  });
  process.env.CODEX_HOME = join(dir, "codex");
});

afterEach(async () => {
  if (savedCodexHome === undefined) delete process.env.CODEX_HOME;
  else process.env.CODEX_HOME = savedCodexHome;
  await rm(dir, { recursive: true, force: true });
});

const advance = (ms: number) => {
  clock = new Date(clock.getTime() + ms);
};

interface FakeOptions {
  readSubscription?: SubscriptionReader;
  timelines?: Record<string, AgentTimelineItem[]>;
  backgroundAgents?: string[];
  /** A newer SDK can reject inclusive discovery against an older host. */
  backgroundUnsupported?: boolean;
  listError?: Error;
  usage?: Array<{
    providerId: string;
    displayName: string;
    status?: string;
    windows: Array<Record<string, unknown>>;
  }>;
  /** Runs while usage is being read, as a concurrent change would. */
  duringListUsage?: () => Promise<void>;
  claudeConfigDir?: string;
  claudeAliasEnv?: Record<string, string>;
  readSettings?: () => Promise<ProviderSettings | null>;
  appendError?: Error;
  omitTimelineAppend?: boolean;
  sendError?: Error;
}

/** Daemon stand-in: agent snapshots by ID, recorded sends, and no way to create agents. */
function fakePaseo(agents: Map<string, Partial<PaseoAgent>>, options: FakeOptions = {}) {
  const sent: Array<{ agentId: string; text: string }> = [];
  const notices: Array<{
    agentId: string;
    id: string;
    kind: string;
    version: number;
    data: ResumeNoticeData;
  }> = [];
  const listCalls: Array<{ filter?: { statuses?: string[]; includeBackground?: boolean } }> = [];
  let usageReads = 0;
  const snapshot = (agentId: string, agent: Partial<PaseoAgent>) =>
    ({
      id: agentId,
      status: "idle",
      updatedAt: "2026-10-06T02:30:00.000Z",
      lastUserMessageAt: "2026-10-06T02:00:00.000Z",
      pendingPermissions: [],
      attentionReason: null,
      archivedAt: null,
      activeTurn: null,
      ...agent,
    }) as PaseoAgent;
  const api = {
    agents: {
      list: async (query: { filter?: { statuses?: string[]; includeBackground?: boolean } }) => {
        listCalls.push(query);
        if (options.listError) throw options.listError;
        if (query.filter?.includeBackground && options.backgroundUnsupported) {
          throw new Error("Update the host to use background workspaces.");
        }
        return {
          entries: [...agents]
            .filter(
              ([agentId]) =>
                query.filter?.includeBackground || !options.backgroundAgents?.includes(agentId),
            )
            .map(([agentId, agent]) => ({ agent: snapshot(agentId, agent), project: null }))
            .filter((entry) => query.filter?.statuses?.includes(entry.agent.status) ?? true),
          pageInfo: { nextCursor: null, prevCursor: null, hasMore: false },
        };
      },
      ref: (agentId: string) => ({
        refresh: async () => {
          const agent = agents.get(agentId);
          return agent ? { agent: snapshot(agentId, agent), project: null } : null;
        },
        send: async (text: string) => {
          if (options.sendError) throw options.sendError;
          sent.push({ agentId, text });
        },
        timeline: {
          refetch: async () => ({
            error: null,
            entries: (options.timelines?.[agentId] ?? []).map((item, seqStart) => ({
              item,
              seqStart,
            })),
          }),
          ...(options.omitTimelineAppend
            ? {}
            : {
                append: async (item: {
                  type: "plugin";
                  id: string;
                  kind: string;
                  version: number;
                  data: ResumeNoticeData;
                }) => {
                  if (options.appendError) throw options.appendError;
                  notices.push({
                    agentId,
                    id: item.id,
                    kind: item.kind,
                    version: item.version,
                    data: ResumeNoticeDataSchema.parse(item.data),
                  });
                  return { seq: notices.length, epoch: "e1" };
                },
              }),
        },
      }),
      create: () => {
        throw new Error("auto-resume must never create agents");
      },
    },
    config: {
      get: async () => ({
        requestId: "r",
        config: {
          providers: {
            "claude-main": {
              extends: "claude",
              env: options.claudeAliasEnv ?? {
                CLAUDE_CONFIG_DIR: options.claudeConfigDir ?? join(dir, "claude"),
              },
            },
            claude: {
              env: { CLAUDE_CONFIG_DIR: options.claudeConfigDir ?? join(dir, "claude") },
            },
            "claude-sub": {
              extends: "claude",
              env: { CLAUDE_CONFIG_DIR: join(dir, "claude-sub") },
            },
            "codex-reserve": { extends: "codex" },
            "antigravity-fast": { extends: "antigravity" },
          },
        },
      }),
    },
    providers: {
      listUsage: async () => {
        usageReads += 1;
        await options.duringListUsage?.();
        return {
          requestId: "r",
          fetchedAt: clock.toISOString(),
          providers: (options.usage ?? []).map((entry) => ({
            status: "available",
            planLabel: null,
            ...entry,
          })),
        };
      },
    },
  } as unknown as ResumerApi;
  const readSubscription: SubscriptionReader =
    options.readSubscription ??
    (async (_api, agent, source, _at, _launch, mode) => {
      if (source === "antigravity")
        return { auth: "subscription", status: "ready", identity: "fake-agy-account-model" };
      const email = await accountEmail((await api.config.get()).config, agent.provider, source);
      if (!email) return unknownCheck();
      const identity = `${source}:${email}`;
      if (mode === "identity") return { auth: "subscription", status: "unknown", identity };
      if (options.usage === undefined && !options.duringListUsage)
        return { auth: "subscription", status: "ready", identity };
      const result = await api.providers.listUsage();
      const entry = result.providers.find(
        (e) =>
          e.providerId === source &&
          e.displayName.toLowerCase().endsWith(` (${email.toLowerCase()})`),
      );
      if (!entry || entry.status !== "available" || !entry.windows.length)
        return { auth: "subscription", status: "unknown", identity };
      const windows = entry.windows.map((w) => ({
        id: w.id,
        usedPct: w.usedPct ?? 100 - (w.remainingPct ?? 0),
        resetAt: w.resetsAt ?? null,
      }));
      return {
        auth: "subscription",
        status: windows.some((w) => w.usedPct >= 100) ? "limited" : "ready",
        identity,
        windows,
      };
    });
  return { api, sent, notices, listCalls, readSubscription, usageReads: () => usageReads };
}

function turnEnded(
  agentId: string,
  provider: string,
  outcome: PluginTurnOutcome,
  timeline: AgentTimelineItem[] = [{ type: "user_message", text: "Implement the feature" }],
): TurnEnded {
  return {
    agent: {
      id: agentId,
      workspaceId: "wks",
      parentAgentId: null,
      background: false,
      metadata: {},
      provider,
      cwd: "/repo",
      title: null,
    },
    turnId: "turn-1",
    outcome,
    timeline,
  };
}

const failed = (message: string): PluginTurnOutcome => ({ kind: "failed", error: { message } });
const claudeNotice = (text: string): AgentTimelineItem[] => [
  { type: "user_message", text: "Implement the feature" },
  {
    type: "tool_call",
    callId: "c1",
    name: "Bash",
    status: "completed",
    detail: { type: "unknown" },
  } as unknown as AgentTimelineItem,
  { type: "assistant_message", text },
];

async function setup(agents: Record<string, Partial<PaseoAgent>>, options?: FakeOptions) {
  const map = new Map(Object.entries(agents));
  const fake = fakePaseo(map, options);
  const resumer = createResumer({
    store,
    now: () => clock,
    readSettings: options?.readSettings,
    readSubscription: fake.readSubscription,
  });
  await resumer.attach(fake.api);
  return { ...fake, agents: map, resumer };
}

test("Codex 5h limit: schedules reset + 2 minutes and continues the same agent", async () => {
  const { api, sent, resumer } = await setup({ a1: { provider: "codex" } });
  await resumer.onTurnEnded(turnEnded("a1", "codex", failed(CODEX_LIMIT)), api);

  const [job] = await store.list();
  assert.equal(job?.resetAt, "2026-10-06T05:00:00.000Z");
  assert.equal(job?.dueAt, "2026-10-06T05:02:00.000Z");

  advance(2 * 60 * MINUTE + MINUTE);
  await resumer.tick();
  assert.deepEqual(sent, [], "not before reset + 2 minutes");

  advance(MINUTE);
  await resumer.tick();
  assert.deepEqual(sent, [{ agentId: "a1", text: CONTINUE_PROMPT }]);
  assert.equal((await store.list())[0]?.state, "sent");

  await resumer.tick();
  assert.equal(sent.length, 1, "one continue per limit stop");
});

test("claude limit: continues after the reset in the notice", async () => {
  const { api, sent, resumer } = await setup({ m1: { provider: "claude" } });
  await resumer.onTurnEnded(
    turnEnded("m1", "claude", { kind: "completed" }, claudeNotice(CLAUDE_LIMIT)),
    api,
  );

  assert.equal((await store.list())[0]?.dueAt, "2026-10-06T06:02:00.000Z");
  clock = new Date("2026-10-06T06:02:00.000Z");
  await resumer.tick();
  assert.deepEqual(sent, [{ agentId: "m1", text: CONTINUE_PROMPT }]);
});

test("a long answer followed by a separate Claude limit notice schedules and resumes once", async () => {
  const { api, sent, resumer } = await setup({ m1: { provider: "claude" } });
  await resumer.onTurnEnded(
    turnEnded("m1", "claude", { kind: "completed" }, [
      { type: "user_message", text: "Continue the research" },
      {
        type: "assistant_message",
        text: "Research is still running. ".padEnd(834, "."),
        messageId: "answer",
      },
      { type: "assistant_message", text: CLAUDE_LIMIT, messageId: "limit" },
    ]),
    api,
  );
  assert.equal((await store.list())[0]?.dueAt, "2026-10-06T06:02:00.000Z");
  clock = new Date("2026-10-06T06:02:00.000Z");
  await resumer.tick();
  await resumer.tick();
  assert.equal(sent.length, 1);
  assert.match(sent[0]!.text, /resume or messaging tools/i);
  assert.match(sent[0]!.text, /unfinished subagent.*usage limit/i);
  assert.match(sent[0]!.text, /existing.*(?:ID|name)/i);
  assert.match(sent[0]!.text, /completed work.*running subagents/i);
});

test("startup scan also detects a separate limit notice after a long Claude answer", async () => {
  await setup(
    { m1: { provider: "claude" } },
    {
      timelines: {
        m1: [
          { type: "user_message", text: "Continue the research" },
          {
            type: "assistant_message",
            text: "Research is still running. ".padEnd(834, "."),
            messageId: "answer",
          },
          { type: "assistant_message", text: CLAUDE_LIMIT, messageId: "limit" },
        ],
      },
    },
  );
  assert.equal((await store.list())[0]?.dueAt, "2026-10-06T06:02:00.000Z");
});

test("a structured limit code uses the existing usage-window fallback", async () => {
  const { api, resumer } = await setup(
    { m1: { provider: "claude" } },
    {
      usage: [
        {
          providerId: "claude",
          displayName: `Claude (${MAIN_EMAIL})`,
          windows: [
            {
              id: "five_hour",
              label: "Session",
              usedPct: 100,
              resetsAt: "2026-10-06T04:00:00.000Z",
            },
          ],
        },
      ],
    },
  );
  await resumer.onTurnEnded(
    turnEnded("m1", "claude", {
      kind: "failed",
      error: { code: "rate_limit_exceeded", message: "Request rejected" },
    }),
    api,
  );
  assert.equal((await store.list())[0]?.dueAt, "2026-10-06T04:02:00.000Z");
});

test("every provider built on Claude, Codex, or Antigravity resumes by default; other CLIs never do", async () => {
  const { api, sent, resumer } = await setup({
    s1: { provider: "claude-sub" },
    m1: { provider: "claude-main" },
    r1: { provider: "codex-reserve" },
    o1: { provider: "opencode" },
  });
  await resumer.onTurnEnded(
    turnEnded("m1", "claude-main", { kind: "completed" }, claudeNotice(CLAUDE_LIMIT)),
    api,
  );
  await resumer.onTurnEnded(
    turnEnded("s1", "claude-sub", { kind: "completed" }, claudeNotice(CLAUDE_LIMIT)),
    api,
  );
  await resumer.onTurnEnded(turnEnded("r1", "codex-reserve", failed(CODEX_LIMIT)), api);
  await resumer.onTurnEnded(turnEnded("o1", "opencode", failed(CODEX_LIMIT)), api);

  assert.deepEqual((await store.list()).map((job) => job.agentId).sort(), ["m1", "r1", "s1"]);
  advance(24 * 60 * MINUTE);
  await resumer.tick();
  assert.deepEqual(sent.map((message) => message.agentId).sort(), ["m1", "r1", "s1"]);
});

test("a provider turned off is not scheduled, even when another provider shares its account", async () => {
  const { api, sent, resumer } = await setup(
    { c1: { provider: "codex" }, r1: { provider: "codex-reserve" } },
    {
      readSettings: async () => ({ disabledProviders: ["codex-reserve"] }),
    },
  );
  await resumer.onTurnEnded(turnEnded("c1", "codex", failed(CODEX_LIMIT)), api);
  await resumer.onTurnEnded(turnEnded("r1", "codex-reserve", failed(CODEX_LIMIT)), api);
  assert.deepEqual(
    (await store.list()).map((job) => job.agentId),
    ["c1"],
  );
  advance(24 * 60 * MINUTE);
  await resumer.tick();
  assert.deepEqual(
    sent.map((message) => message.agentId),
    ["c1"],
  );
});

test("the same failure is scheduled once", async () => {
  const { api, sent, resumer } = await setup({ a1: { provider: "codex" } });
  const event = turnEnded("a1", "codex", failed(CODEX_LIMIT));
  await Promise.all([resumer.onTurnEnded(event, api), resumer.onTurnEnded(event, api)]);
  await resumer.onTurnEnded(event, api);

  const jobs = await store.list();
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0]?.dueAt, "2026-10-06T05:02:00.000Z");

  advance(3 * 60 * MINUTE);
  await Promise.all([resumer.tick(), resumer.tick()]);
  assert.equal(sent.length, 1);
});

test("a manual resume before the schedule cancels it", async () => {
  const { api, sent, resumer } = await setup({ a1: { provider: "codex" } });
  await resumer.onTurnEnded(turnEnded("a1", "codex", failed(CODEX_LIMIT)), api);

  advance(30 * MINUTE);
  await resumer.onTurnStarted("a1");
  assert.deepEqual(await store.list(), []);

  advance(3 * 60 * MINUTE);
  await resumer.tick();
  assert.deepEqual(sent, []);
});

test("a newer message seen only at fire time cancels the schedule", async () => {
  const { api, sent, resumer, agents } = await setup({ a1: { provider: "codex" } });
  await resumer.onTurnEnded(turnEnded("a1", "codex", failed(CODEX_LIMIT)), api);

  // The turn_started hook was missed (e.g. plugin reload); the snapshot still shows the message.
  agents.set("a1", { provider: "codex", lastUserMessageAt: "2026-10-06T04:00:00.000Z" });
  advance(3 * 60 * MINUTE);
  await resumer.tick();
  assert.deepEqual(sent, []);
  assert.deepEqual(await store.list(), []);
});

test("an agent waiting for permission or running is left alone", async () => {
  for (const state of [
    { pendingPermissions: [{ id: "p1" }] },
    { attentionReason: "permission" },
    { status: "running" },
  ] as Array<Partial<PaseoAgent>>) {
    const { api, sent, resumer, agents } = await setup({ a1: { provider: "codex" } });
    await resumer.onTurnEnded(turnEnded("a1", "codex", failed(CODEX_LIMIT)), api);
    agents.set("a1", { provider: "codex", ...state });
    advance(3 * 60 * MINUTE);
    await resumer.tick();
    assert.deepEqual(sent, [], JSON.stringify(state));
    clock = START;
  }
});

test("context-limit and ordinary errors are not scheduled", async () => {
  const { api, resumer } = await setup({ a1: { provider: "codex" }, m1: { provider: "claude" } });
  await resumer.onTurnEnded(
    turnEnded(
      "a1",
      "codex",
      failed("Codex ran out of room in the model's context window. Start a new thread."),
    ),
    api,
  );
  await resumer.onTurnEnded(
    turnEnded("m1", "claude", failed("prompt is too long: 212000 tokens > 200000 maximum")),
    api,
  );
  await resumer.onTurnEnded(turnEnded("m1", "claude", failed("Claude run failed")), api);
  await resumer.onTurnEnded(
    turnEnded("a1", "codex", { kind: "canceled", reason: "interrupted" }),
    api,
  );
  assert.deepEqual(await store.list(), []);
});

test("without a reset in the notice, the account's 5-hour usage window is used", async () => {
  const usage = [
    {
      providerId: "claude",
      displayName: `Claude (${MAIN_EMAIL})`,
      windows: [
        { id: "five_hour", label: "5-hour", usedPct: 100, resetsAt: "2026-10-06T04:30:12.345Z" },
        { id: "seven_day", label: "Weekly", usedPct: 40, resetsAt: "2026-10-09T00:00:00.000Z" },
      ],
    },
  ];
  const { api, sent, resumer } = await setup({ m1: { provider: "claude" } }, { usage });
  await resumer.onTurnEnded(turnEnded("m1", "claude", failed("Claude usage limit reached")), api);
  assert.equal((await store.list())[0]?.dueAt, "2026-10-06T04:32:12.345Z");

  clock = new Date("2026-10-06T04:32:12.345Z");
  usage[0]!.windows[0]!.usedPct = 0;
  await resumer.tick();
  assert.equal(sent.length, 1);
});

test("only the usage entry of the agent's own account is used", async () => {
  // Paseo lists every account it has seen; another agent's account may come first.
  const usage = [
    {
      providerId: "claude",
      displayName: `Claude (${SUB_EMAIL})`,
      windows: [
        { id: "five_hour", label: "Session", usedPct: 100, resetsAt: "2026-10-06T04:00:00.000Z" },
      ],
    },
    {
      providerId: "claude",
      displayName: `Claude (${MAIN_EMAIL.toUpperCase()})`,
      windows: [
        { id: "five_hour", label: "Session", usedPct: 100, resetsAt: "2026-10-06T04:30:00.000Z" },
      ],
    },
    {
      providerId: "codex",
      displayName: "Codex (opencode@example.com)",
      windows: [
        { id: "five_hour", label: "5-hour", usedPct: 100, resetsAt: "2026-10-06T03:40:00.000Z" },
      ],
    },
    {
      providerId: "codex",
      displayName: `Codex (${CODEX_EMAIL})`,
      windows: [
        { id: "five_hour", label: "5-hour", usedPct: 100, resetsAt: "2026-10-06T04:50:00.000Z" },
      ],
    },
  ];
  const { api, resumer } = await setup(
    { m1: { provider: "claude" }, a1: { provider: "codex" } },
    { usage },
  );
  await resumer.onTurnEnded(turnEnded("m1", "claude", failed("Claude usage limit reached")), api);
  await resumer.onTurnEnded(turnEnded("a1", "codex", failed("Rate limit exceeded")), api);
  const jobs = Object.fromEntries((await store.list()).map((job) => [job.agentId, job.resetAt]));
  assert.deepEqual(jobs, { m1: "2026-10-06T04:30:00.000Z", a1: "2026-10-06T04:50:00.000Z" });
});

test("an account that cannot be identified falls back to the 15-minute recheck", async () => {
  const usage = [
    {
      providerId: "claude",
      displayName: `Claude (${MAIN_EMAIL})`,
      windows: [
        { id: "five_hour", label: "5-hour", usedPct: 100, resetsAt: "2026-10-06T04:30:00.000Z" },
      ],
    },
  ];
  const { api, resumer } = await setup(
    { m1: { provider: "claude" } },
    { usage, claudeConfigDir: join(dir, "signed-out") },
  );
  await resumer.onTurnEnded(turnEnded("m1", "claude", failed("Claude usage limit reached")), api);
  const [job] = await store.list();
  assert.equal(job?.resetAt, null);
  assert.equal(job?.dueAt, "2026-10-06T03:15:00.000Z", "unknown reset rechecks in 15 minutes");
});

test("an unknown reset rechecks in 15 minutes and follows a window that appeared", async () => {
  const usage: FakeOptions["usage"] = [];
  const { api, sent, resumer } = await setup({ a1: { provider: "codex" } }, { usage });
  await resumer.onTurnEnded(turnEnded("a1", "codex", failed("Rate limit exceeded")), api);
  assert.equal((await store.list())[0]?.dueAt, "2026-10-06T03:15:00.000Z");

  usage.push({
    providerId: "codex",
    displayName: `Codex (${CODEX_EMAIL})`,
    windows: [
      { id: "primary", label: "Session", usedPct: 100, resetsAt: "2026-10-06T05:00:00.000Z" },
    ],
  });
  advance(15 * MINUTE);
  await resumer.tick();
  assert.deepEqual(sent, []);
  assert.equal((await store.list())[0]?.dueAt, "2026-10-06T05:02:00.000Z");

  clock = new Date("2026-10-06T05:02:00.000Z");
  usage[0]!.windows[0]!.usedPct = 0;
  await resumer.tick();
  assert.equal(sent.length, 1);
});

test("the schedule survives a restart and runs once a hook supplies the API", async () => {
  const first = await setup({ a1: { provider: "codex" } });
  await first.resumer.onTurnEnded(turnEnded("a1", "codex", failed(CODEX_LIMIT)), first.api);

  advance(5 * 60 * MINUTE);
  const restarted = createResumer({
    store: createJobStore(join(dir, "jobs.json")),
    now: () => clock,
    readSubscription: first.readSubscription,
  });
  await restarted.start();
  await restarted.tick();
  assert.deepEqual(first.sent, [], "no API before a hook");

  await restarted.attach(first.api);
  assert.deepEqual(first.sent, [{ agentId: "a1", text: CONTINUE_PROMPT }]);
});

test("a plugin client resumes an overdue job on startup without hooks or screen requests", async () => {
  const first = await setup({ a1: { provider: "codex" } });
  await first.resumer.onTurnEnded(turnEnded("a1", "codex", failed(CODEX_LIMIT)), first.api);
  advance(5 * 60 * MINUTE);
  const restarted = createResumer({
    store: createJobStore(join(dir, "jobs.json")),
    now: () => clock,
    readSubscription: first.readSubscription,
    service: first.api,
  });
  await restarted.start();
  assert.deepEqual(first.sent, [{ agentId: "a1", text: CONTINUE_PROMPT }]);
});

test("a caller-scoped API never replaces the plugin's own client for background checks", async () => {
  const own = fakePaseo(new Map([["a1", { provider: "codex" }]]));
  const resumer = createResumer({
    store,
    now: () => clock,
    readSubscription: own.readSubscription,
    service: own.api,
  });
  await resumer.start();
  await resumer.onTurnEnded(turnEnded("a1", "codex", failed(CODEX_LIMIT)), own.api);

  advance(5 * 60 * MINUTE);
  const caller = fakePaseo(new Map());
  await resumer.attach(caller.api);
  caller.api.config.get = async () => {
    throw new Error("Transport not connected");
  };
  await resumer.tick();
  await resumer.tick();

  assert.equal(own.listCalls.length, 1);
  assert.deepEqual(own.sent, [{ agentId: "a1", text: CONTINUE_PROMPT }]);
  assert.equal((await store.list())[0]?.state, "sent");
});

test("a continue that hits the limit again is rescheduled, a normal turn clears the job", async () => {
  const { api, sent, resumer } = await setup({ a1: { provider: "codex" } });
  await resumer.onTurnEnded(turnEnded("a1", "codex", failed(CODEX_LIMIT)), api);
  advance(3 * 60 * MINUTE);
  await resumer.tick();
  assert.equal(sent.length, 1);

  await resumer.onTurnEnded(turnEnded("a1", "codex", failed(CODEX_LIMIT)), api);
  const [job] = await store.list();
  assert.equal(job?.state, "pending");
  assert.equal(job?.attempts, 1);

  await resumer.onTurnEnded(turnEnded("a1", "codex", { kind: "completed" }), api);
  assert.deepEqual(await store.list(), []);
});

test("startup scan schedules a Codex agent that hit its limit before the plugin ran", async () => {
  const updatedAt = "2026-10-06T07:06:29.999Z";
  clock = new Date("2026-10-06T07:10:00.000Z");
  const notice =
    "You’ve hit your usage limit. Upgrade to Pro (https://chatgpt.com/explore/pro), visit https://chatgpt.com/codex/settings/usage to purchase more credits or try again at 6:51 PM.";
  const { sent, resumer } = await setup({
    c1: { provider: "codex", status: "error", lastError: notice, updatedAt },
  });

  const expected = new Date(updatedAt);
  expected.setHours(18, 51, 0, 0);
  if (expected.getTime() <= Date.parse(updatedAt)) expected.setDate(expected.getDate() + 1);
  const [job] = await store.list();
  assert.equal(job?.resetAt, expected.toISOString());
  assert.equal(job?.dueAt, new Date(expected.getTime() + 2 * MINUTE).toISOString());

  clock = new Date(expected.getTime() + 2 * MINUTE);
  await resumer.tick();
  assert.deepEqual(sent, [{ agentId: "c1", text: CONTINUE_PROMPT }]);
});

test("startup scan finds a Claude closing notice and ignores everything else", async () => {
  clock = new Date("2026-10-06T03:10:00.000Z");
  const recent = "2026-10-06T03:05:00.000Z";
  await setup(
    {
      m1: { provider: "claude", status: "idle", updatedAt: recent },
      s1: { provider: "claude-sub", status: "error", lastError: CODEX_LIMIT, updatedAt: recent },
      e1: { provider: "codex", status: "error", lastError: "Codex turn failed", updatedAt: recent },
      o1: {
        provider: "codex",
        status: "error",
        lastError: CODEX_LIMIT,
        updatedAt: "2026-10-05T15:05:00.000Z",
      },
      i1: {
        provider: "codex",
        status: "error",
        lastError: CODEX_LIMIT,
        updatedAt: "2026-10-05T15:15:00.000Z",
      },
      p1: {
        provider: "codex",
        status: "error",
        lastError: CODEX_LIMIT,
        updatedAt: recent,
        attentionReason: "permission",
      },
    },
    {
      timelines: { m1: claudeNotice(CLAUDE_LIMIT), s1: claudeNotice(CLAUDE_LIMIT) },
      readSettings: async () => ({ disabledProviders: ["claude-sub"] }),
    },
  );
  const jobs = await store.list();
  // s1's provider is turned off. o1 stopped 12h05m before the scan, i1 11h55m before: only the 12-hour window counts.
  assert.deepEqual(
    jobs.map((job) => job.agentId),
    ["m1", "i1"],
  );
  assert.equal(jobs[0]?.dueAt, "2026-10-06T06:02:00.000Z");
});

test("startup scan recovers unseen limit stops in background workspaces and sends to the existing agents", async () => {
  clock = new Date("2026-10-06T03:10:00.000Z");
  const updatedAt = "2026-10-06T03:05:00.000Z";
  const { sent, resumer } = await setup(
    {
      c1: { provider: "codex", status: "error", lastError: CODEX_LIMIT, updatedAt },
      m1: { provider: "claude", status: "idle", updatedAt },
      off: { provider: "claude-sub", status: "error", lastError: CLAUDE_LIMIT, updatedAt },
    },
    {
      backgroundAgents: ["c1", "m1", "off"],
      timelines: { m1: claudeNotice(CLAUDE_LIMIT) },
      readSettings: async () => ({ disabledProviders: ["claude-sub"] }),
    },
  );
  assert.deepEqual((await store.list()).map((job) => job.agentId).sort(), ["c1", "m1"]);
  clock = new Date("2026-10-06T06:02:00.000Z");
  await resumer.tick();
  await resumer.tick();
  assert.deepEqual(sent.map((message) => message.agentId).sort(), ["c1", "m1"]);
  assert.ok(sent.every((message) => message.text === CONTINUE_PROMPT));
});

test("startup scan falls back to normal discovery when an older host rejects background discovery", async () => {
  const { listCalls } = await setup(
    {
      c1: { provider: "codex", status: "error", lastError: CODEX_LIMIT },
    },
    { backgroundUnsupported: true },
  );
  assert.equal(listCalls.length, 2);
  assert.equal(listCalls[0]?.filter?.includeBackground, true);
  assert.equal(listCalls[1]?.filter?.includeBackground, undefined);
  assert.deepEqual(
    (await store.list()).map((job) => job.agentId),
    ["c1"],
  );
});

test("startup scan does not hide unrelated discovery failures by retrying a narrower list", async () => {
  const { listCalls } = await setup(
    {
      c1: { provider: "codex", status: "error", lastError: CODEX_LIMIT },
    },
    { listError: new Error("Connection lost") },
  );
  assert.equal(listCalls.length, 1);
  assert.deepEqual(await store.list(), []);
});

test("startup scan keeps a job that already exists", async () => {
  clock = new Date("2026-10-06T03:10:00.000Z");
  await store.update("c1", () => ({
    agentId: "c1",
    provider: "codex",
    resetAt: null,
    dueAt: "2026-10-06T03:20:00.000Z",
    baseline: null,
    attempts: 3,
    state: "pending",
    enabled: true,
    retries: 0,
  }));
  await setup({
    c1: {
      provider: "codex",
      status: "error",
      lastError: CODEX_LIMIT,
      updatedAt: "2026-10-06T03:05:00.000Z",
    },
  });
  const [job] = await store.list();
  assert.equal(job?.attempts, 3);
  assert.equal(job?.dueAt, "2026-10-06T03:20:00.000Z");
});

test("a job turned off is skipped at its time and leaves the list", async () => {
  const { api, sent, resumer } = await setup({ a1: { provider: "codex", title: "Fix login" } });
  await resumer.onTurnEnded(turnEnded("a1", "codex", failed(CODEX_LIMIT)), api);
  const [shown] = await resumer.listScheduled(api);
  assert.equal(shown?.title, "Fix login");
  assert.equal(shown?.enabled, true, "scheduled jobs start turned on");

  assert.equal(await resumer.setEnabled("a1", shown!.dueAt, false), true);
  assert.equal((await resumer.listScheduled(api))[0]?.enabled, false);

  advance(3 * 60 * MINUTE);
  await resumer.tick();
  assert.deepEqual(sent, []);
  assert.deepEqual(await resumer.listScheduled(api), []);
});

test("a job turned back on before its time still continues", async () => {
  const { api, sent, resumer } = await setup({ a1: { provider: "codex" } });
  await resumer.onTurnEnded(turnEnded("a1", "codex", failed(CODEX_LIMIT)), api);
  const dueAt = (await store.list())[0]!.dueAt;
  await resumer.setEnabled("a1", dueAt, false);
  await resumer.setEnabled("a1", dueAt, true);
  advance(3 * 60 * MINUTE);
  await resumer.tick();
  assert.equal(sent.length, 1);
});

test("a turned-off job is still canceled by a manual message", async () => {
  const { api, resumer } = await setup({ a1: { provider: "codex" } });
  await resumer.onTurnEnded(turnEnded("a1", "codex", failed(CODEX_LIMIT)), api);
  await resumer.setEnabled("a1", (await store.list())[0]!.dueAt, false);
  await resumer.onTurnStarted("a1");
  assert.deepEqual(await resumer.listScheduled(api), []);
});

test("toggling a job that ran or changed reports no change", async () => {
  const { api, resumer } = await setup({ a1: { provider: "codex" } });
  await resumer.onTurnEnded(turnEnded("a1", "codex", failed(CODEX_LIMIT)), api);
  const dueAt = (await store.list())[0]!.dueAt;
  assert.equal(
    await resumer.setEnabled("a1", "2026-10-06T09:00:00.000Z", false),
    false,
    "stale dueAt",
  );
  advance(3 * 60 * MINUTE);
  await resumer.tick();
  assert.equal(await resumer.setEnabled("a1", dueAt, false), false, "already sent");
  assert.equal(await resumer.setEnabled("missing", dueAt, false), false);
});

test("jobs saved before the toggle existed load as turned on", async () => {
  const { writeFile } = await import("node:fs/promises");
  const legacy = {
    agentId: "a1",
    provider: "codex",
    resetAt: null,
    dueAt: "2026-10-06T03:15:00.000Z",
    baseline: null,
    attempts: 0,
    state: "pending",
  };
  await writeFile(join(dir, "jobs.json"), JSON.stringify({ version: 1, jobs: [legacy] }));
  assert.equal((await store.list())[0]?.enabled, true);
});

/** This host resumes Claude only through Claude Main. */
const LOCAL_PROVIDERS: ProviderSettings = { disabledProviders: ["claude", "claude-sub"] };
const CLAUDE_MAIN_OFF: ProviderSettings = { disabledProviders: ["claude-main"] };

test("with only Claude Main on, only it resumes, using its own account windows", async () => {
  const usage = [
    {
      providerId: "claude",
      displayName: `Claude (${SUB_EMAIL})`,
      windows: [{ id: "five_hour", usedPct: 100, resetsAt: "2026-10-06T04:00:00.000Z" }],
    },
    {
      providerId: "claude",
      displayName: `Claude (${MAIN_EMAIL})`,
      windows: [{ id: "seven_day", usedPct: 100, resetsAt: "2026-10-09T00:00:00.000Z" }],
    },
  ];
  const { api, sent, resumer } = await setup(
    {
      m1: { provider: "claude-main" },
      c1: { provider: "claude" },
      s1: { provider: "claude-sub" },
    },
    {
      readSettings: async () => LOCAL_PROVIDERS,
      usage,
    },
  );
  for (const [id, provider] of [
    ["m1", "claude-main"],
    ["c1", "claude"],
    ["s1", "claude-sub"],
  ]) {
    await resumer.onTurnEnded(turnEnded(id!, provider!, failed("Usage limit reached")), api);
  }
  const [job] = await store.list();
  assert.equal((await store.list()).length, 1);
  assert.equal(job?.agentId, "m1");
  assert.equal(job?.dueAt, "2026-10-09T00:02:00.000Z");
  advance(Date.parse(job!.dueAt) - clock.getTime());
  usage[1]!.windows[0]!.usedPct = 0;
  await resumer.tick();
  assert.deepEqual(
    sent.map((message) => message.agentId),
    ["m1"],
  );
});

test("startup recovery understands Claude Main's closing notice", async () => {
  await setup(
    { m1: { provider: "claude-main" } },
    {
      readSettings: async () => LOCAL_PROVIDERS,
      timelines: { m1: claudeNotice(CLAUDE_LIMIT) },
    },
  );
  assert.equal((await store.list())[0]?.dueAt, "2026-10-06T06:02:00.000Z");
});

test("turning a provider off cancels its pending reservations, including ones turned off in the list", async () => {
  let selection = DEFAULT_PROVIDER_SETTINGS;
  const { api, sent, resumer } = await setup(
    { m1: { provider: "claude-main" }, m2: { provider: "claude-main" }, c1: { provider: "codex" } },
    { readSettings: async () => selection },
  );
  await resumer.onTurnEnded(turnEnded("m1", "claude-main", failed(CLAUDE_LIMIT)), api);
  await resumer.onTurnEnded(turnEnded("m2", "claude-main", failed(CLAUDE_LIMIT)), api);
  await resumer.onTurnEnded(turnEnded("c1", "codex", failed(CODEX_LIMIT)), api);
  const m2 = (await store.list()).find((job) => job.agentId === "m2")!;
  assert.equal(await resumer.setEnabled("m2", m2.dueAt, false), true);
  selection = CLAUDE_MAIN_OFF;
  await resumer.reconcileProviders();
  assert.deepEqual(
    (await store.list()).map((job) => job.agentId),
    ["c1"],
  );
  selection = DEFAULT_PROVIDER_SETTINGS;
  advance(24 * 60 * MINUTE);
  await resumer.tick();
  assert.deepEqual(
    sent.map((message) => message.agentId),
    ["c1"],
  );
});

test("turning a provider back on restores nothing; its next limit stop is scheduled", async () => {
  let selection = CLAUDE_MAIN_OFF;
  const { api, resumer } = await setup(
    { m1: { provider: "claude-main" } },
    { readSettings: async () => selection },
  );
  await resumer.onTurnEnded(turnEnded("m1", "claude-main", failed(CLAUDE_LIMIT)), api);
  assert.deepEqual(await store.list(), []);
  selection = DEFAULT_PROVIDER_SETTINGS;
  await resumer.reconcileProviders();
  assert.deepEqual(await store.list(), []);
  await resumer.onTurnEnded(turnEnded("m1", "claude-main", failed(CLAUDE_LIMIT)), api);
  assert.equal((await store.list())[0]?.agentId, "m1");
});

test("a reservation whose provider no longer runs a supported CLI is canceled at its time", async () => {
  const { api, sent, resumer } = await setup({ r1: { provider: "codex-reserve" } });
  await resumer.onTurnEnded(turnEnded("r1", "codex-reserve", failed(CODEX_LIMIT)), api);
  const config = api.config.get;
  api.config.get = async () => {
    const current = await config();
    return {
      ...current,
      config: {
        ...current.config,
        providers: { ...current.config.providers, "codex-reserve": { extends: "opencode" } },
      },
    } as Awaited<ReturnType<typeof config>>;
  };
  advance(24 * 60 * MINUTE);
  await resumer.tick();
  assert.deepEqual(sent, []);
  assert.deepEqual(await store.list(), []);
});

test("saving with a provider turned off cancels its reservations", async () => {
  let selection = LOCAL_PROVIDERS;
  const { api, sent, resumer } = await setup(
    { m1: { provider: "claude-main" } },
    { readSettings: async () => selection },
  );
  await resumer.onTurnEnded(turnEnded("m1", "claude-main", failed(CLAUDE_LIMIT)), api);
  selection = CLAUDE_MAIN_OFF;
  await resumer.reconcileProviders();
  assert.deepEqual(await store.list(), []);
  advance(24 * 60 * MINUTE);
  await resumer.tick();
  assert.deepEqual(sent, []);
});

test("delivery checks the latest settings even when a settings notification was missed", async () => {
  let selection = LOCAL_PROVIDERS;
  const { api, sent, resumer } = await setup(
    { m1: { provider: "claude-main" } },
    { readSettings: async () => selection },
  );
  await resumer.onTurnEnded(turnEnded("m1", "claude-main", failed(CLAUDE_LIMIT)), api);
  selection = CLAUDE_MAIN_OFF;
  advance(3 * 60 * MINUTE + 2 * MINUTE);
  await resumer.tick();
  assert.deepEqual(sent, []);
  assert.deepEqual(await store.list(), []);
});

test("unreadable settings pause saved jobs and never fall back to the defaults", async () => {
  let selection: ProviderSettings | null = LOCAL_PROVIDERS;
  const { api, sent, resumer } = await setup(
    { m1: { provider: "claude-main" }, c1: { provider: "claude" } },
    { readSettings: async () => selection },
  );
  await resumer.onTurnEnded(turnEnded("m1", "claude-main", failed(CLAUDE_LIMIT)), api);
  selection = null;
  await resumer.onTurnEnded(turnEnded("c1", "claude", failed(CLAUDE_LIMIT)), api);
  await resumer.reconcileProviders();
  advance(3 * 60 * MINUTE + 2 * MINUTE);
  await resumer.tick();
  assert.equal(sent.length, 0);
  assert.equal((await store.list())[0]?.agentId, "m1");
  selection = LOCAL_PROVIDERS;
  await resumer.tick();
  assert.deepEqual(
    sent.map((message) => message.agentId),
    ["m1"],
  );
});

test("the provider's switch is checked again if it changes while the due agent is loaded", async () => {
  let selection = LOCAL_PROVIDERS;
  const { api, sent, resumer } = await setup(
    { m1: { provider: "claude-main" } },
    { readSettings: async () => selection },
  );
  await resumer.onTurnEnded(turnEnded("m1", "claude-main", failed(CLAUDE_LIMIT)), api);
  const originalRef = api.agents.ref;
  api.agents.ref = (id) => {
    const handle = originalRef(id);
    return Object.assign(handle, {
      refresh: async () => {
        selection = CLAUDE_MAIN_OFF;
        return {
          agent: {
            id,
            provider: "claude-main",
            status: "idle",
            lastUserMessageAt: "2026-10-06T02:00:00.000Z",
            pendingPermissions: [],
          },
          project: null,
        };
      },
    });
  };
  advance(3 * 60 * MINUTE + 2 * MINUTE);
  await resumer.tick();
  assert.deepEqual(sent, []);
  assert.deepEqual(await store.list(), []);
});

test("a provider built on Claude inherits its CLI home unless it overrides it", async () => {
  const { api, resumer } = await setup(
    { m1: { provider: "claude-main" } },
    {
      readSettings: async () => LOCAL_PROVIDERS,
      claudeAliasEnv: {},
      usage: [
        {
          providerId: "claude",
          displayName: `Claude (${MAIN_EMAIL})`,
          windows: [{ id: "five_hour", usedPct: 100, resetsAt: "2026-10-06T04:00:00.000Z" }],
        },
      ],
    },
  );
  await resumer.onTurnEnded(turnEnded("m1", "claude-main", failed("Usage limit reached")), api);
  assert.equal((await store.list())[0]?.resetAt, "2026-10-06T04:00:00.000Z");
});

test("a provider's own CLI home takes precedence over the base home", async () => {
  const { api, resumer } = await setup(
    { m1: { provider: "claude-main" } },
    {
      readSettings: async () => LOCAL_PROVIDERS,
      claudeAliasEnv: { CLAUDE_CONFIG_DIR: join(dir, "claude-sub") },
      usage: [
        {
          providerId: "claude",
          displayName: `Claude (${MAIN_EMAIL})`,
          windows: [{ id: "five_hour", usedPct: 100, resetsAt: "2026-10-06T04:00:00.000Z" }],
        },
        {
          providerId: "claude",
          displayName: `Claude (${SUB_EMAIL})`,
          windows: [{ id: "five_hour", usedPct: 100, resetsAt: "2026-10-06T04:30:00.000Z" }],
        },
      ],
    },
  );
  await resumer.onTurnEnded(turnEnded("m1", "claude-main", failed("Usage limit reached")), api);
  assert.equal((await store.list())[0]?.resetAt, "2026-10-06T04:30:00.000Z");
});

test("Antigravity 5h limit: schedules reset + 2 minutes and continues the same agent", async () => {
  const { api, sent, resumer } = await setup({ g1: { provider: "antigravity" } });
  await resumer.onTurnEnded(turnEnded("g1", "antigravity", failed(ANTIGRAVITY_LIMIT)), api);
  const [job] = await store.list();
  assert.equal(job?.dueAt, "2026-10-06T05:02:00.000Z");
  assert.equal(job?.resetAt, "2026-10-06T05:00:00.000Z");

  advance(2 * 60 * MINUTE);
  await resumer.tick();
  assert.deepEqual(sent, []);

  advance(2 * MINUTE);
  await resumer.tick();
  assert.deepEqual(sent, [{ agentId: "g1", text: CONTINUE_PROMPT }]);
});

test("Antigravity limit without a reset in the notice retries the continue in 15 minutes", async () => {
  const usage = [
    {
      providerId: "antigravity",
      displayName: `Antigravity (${ANTIGRAVITY_EMAIL})`,
      windows: [
        { id: "gemini-5h", label: "Session", usedPct: 100, resetsAt: "2026-10-06T04:30:00.000Z" },
      ],
    },
  ];
  const { api, resumer } = await setup({ g1: { provider: "antigravity" } }, { usage });
  await resumer.onTurnEnded(
    turnEnded("g1", "antigravity", failed("RESOURCE_EXHAUSTED: Quota exceeded")),
    api,
  );
  const [job] = await store.list();
  assert.equal(job?.resetAt, null);
  assert.equal(job?.dueAt, "2026-10-06T03:15:00.000Z");
  assert.equal(job?.retries, 1);
});

test("Antigravity continues at the notice's reset even though agy reports no account", async () => {
  const readSubscription = createSubscriptionReader({
    run: async () => {
      throw new Error("must not run agy");
    },
  });
  const { api, sent, resumer } = await setup(
    { g1: { provider: "antigravity" } },
    { readSubscription },
  );
  await resumer.onTurnEnded(turnEnded("g1", "antigravity", failed(ANTIGRAVITY_LIMIT)), api);
  const [job] = await store.list();
  assert.equal(job?.dueAt, "2026-10-06T05:02:00.000Z");
  assert.equal(job?.waiting, undefined);
  clock = new Date("2026-10-06T05:02:00.000Z");
  await resumer.tick();
  assert.deepEqual(sent, [{ agentId: "g1", text: CONTINUE_PROMPT }]);
});

test("startup scan schedules an Antigravity agent that hit its limit before the plugin ran", async () => {
  const { api, resumer } = await setup({
    g1: {
      provider: "antigravity",
      status: "error",
      lastError: ANTIGRAVITY_LIMIT,
      updatedAt: "2026-10-06T02:50:00.000Z",
    },
  });
  await resumer.attach(api);
  const [job] = await store.list();
  assert.equal(job?.agentId, "g1");
  assert.equal(job?.provider, "antigravity");
  assert.equal(job?.resetAt, "2026-10-06T04:50:00.000Z");
});

test("an Antigravity provider can be turned off while another built on it resumes", async () => {
  const customSettings: ProviderSettings = { disabledProviders: ["antigravity"] };
  const { api, resumer } = await setup(
    {
      g1: { provider: "antigravity-fast" },
      g2: { provider: "antigravity" },
    },
    { readSettings: async () => customSettings },
  );
  await resumer.onTurnEnded(turnEnded("g1", "antigravity-fast", failed("Resource exhausted")), api);
  await resumer.onTurnEnded(turnEnded("g2", "antigravity", failed("Resource exhausted")), api);

  const jobs = await store.list();
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0]?.agentId, "g1");
  assert.equal(jobs[0]?.provider, "antigravity-fast");
});

test("a weekly window still used up at send time postpones the continue to its reset", async () => {
  const usage: FakeOptions["usage"] = [
    {
      providerId: "claude",
      displayName: `Claude (${MAIN_EMAIL})`,
      windows: [
        { id: "five_hour", label: "Session", usedPct: 10, resetsAt: "2026-10-06T08:00:00.000Z" },
        { id: "seven_day", label: "Weekly", usedPct: 90, resetsAt: "2026-10-09T00:00:00.000Z" },
      ],
    },
  ];
  const { api, sent, resumer } = await setup({ m1: { provider: "claude" } }, { usage });
  await resumer.onTurnEnded(
    turnEnded("m1", "claude", { kind: "completed" }, claudeNotice(CLAUDE_LIMIT)),
    api,
  );
  assert.equal(
    (await store.list())[0]?.dueAt,
    "2026-10-06T06:02:00.000Z",
    "the notice decides the first time",
  );
  usage[0]!.windows[1]!.usedPct = 100;

  clock = new Date("2026-10-06T06:02:00.000Z");
  await resumer.tick();
  assert.deepEqual(sent, []);
  const [job] = await store.list();
  assert.equal(job?.resetAt, "2026-10-09T00:00:00.000Z");
  assert.equal(job?.dueAt, "2026-10-09T00:02:00.000Z");
  assert.equal(job?.attempts, 0, "a postponement is not a retry");
  assert.equal(job?.enabled, true);
  assert.equal(job?.state, "pending");

  usage[0]!.windows[1]!.usedPct = 0;
  clock = new Date("2026-10-09T00:02:00.000Z");
  await resumer.tick();
  await resumer.tick();
  assert.deepEqual(sent, [{ agentId: "m1", text: CONTINUE_PROMPT }]);
});

test("a Codex 5-hour window still used up at send time postpones the continue to its reset", async () => {
  const usage: FakeOptions["usage"] = [
    {
      providerId: "codex",
      displayName: `Codex (${CODEX_EMAIL})`,
      windows: [
        { id: "five_hour", label: "5-hour", usedPct: 100, resetsAt: "2026-10-06T07:30:00.000Z" },
      ],
    },
  ];
  const { api, sent, resumer } = await setup({ a1: { provider: "codex" } }, { usage });
  await resumer.onTurnEnded(turnEnded("a1", "codex", failed(CODEX_LIMIT)), api);

  clock = new Date("2026-10-06T05:02:00.000Z");
  await resumer.tick();
  assert.deepEqual(sent, []);
  const [job] = await store.list();
  assert.equal(job?.resetAt, "2026-10-06T07:30:00.000Z");
  assert.equal(job?.dueAt, "2026-10-06T07:32:00.000Z");

  clock = new Date("2026-10-06T07:32:00.000Z");
  usage[0]!.windows[0]!.usedPct = 0;
  await resumer.tick();
  assert.equal(sent.length, 1, "the window has renewed by its own reset");
});

test("a 5-hour window that renews later but is not used up does not hold the continue", async () => {
  const usage = [
    {
      providerId: "codex",
      displayName: `Codex (${CODEX_EMAIL})`,
      windows: [
        { id: "five_hour", label: "5-hour", usedPct: 99, resetsAt: "2026-10-06T09:00:00.000Z" },
      ],
    },
  ];
  const { api, sent, resumer } = await setup({ a1: { provider: "codex" } }, { usage });
  await resumer.onTurnEnded(turnEnded("a1", "codex", failed(CODEX_LIMIT)), api);
  clock = new Date("2026-10-06T05:02:00.000Z");
  await resumer.tick();
  assert.equal(sent.length, 1);
});

test("missing, unavailable and other-account usage hold the continue", async () => {
  const exhausted = [
    { id: "five_hour", label: "5-hour", usedPct: 100, resetsAt: "2026-10-06T09:00:00.000Z" },
  ];
  for (const [name, usage] of [
    ["no entries", []],
    [
      "unavailable",
      [
        {
          providerId: "codex",
          displayName: `Codex (${CODEX_EMAIL})`,
          status: "unavailable",
          windows: exhausted,
        },
      ],
    ],
    [
      "another account",
      [{ providerId: "codex", displayName: "Codex (opencode@example.com)", windows: exhausted }],
    ],
  ] as Array<[string, FakeOptions["usage"]]>) {
    clock = START;
    const { api, sent, resumer } = await setup({ a1: { provider: "codex" } }, { usage });
    await resumer.onTurnEnded(turnEnded("a1", "codex", failed(CODEX_LIMIT)), api);
    clock = new Date("2026-10-06T05:02:00.000Z");
    await resumer.tick();
    assert.equal(sent.length, 0, name);
    assert.equal((await store.list())[0]?.waiting, "usage");
    await store.update("a1", () => null);
  }
});

test("an Antigravity continue is sent without reading usage", async () => {
  const usage = [
    {
      providerId: "antigravity",
      displayName: `Antigravity (${ANTIGRAVITY_EMAIL})`,
      windows: [
        { id: "gemini-5h", label: "Session", usedPct: 100, resetsAt: "2026-10-06T09:00:00.000Z" },
      ],
    },
  ];
  const { api, sent, resumer, usageReads } = await setup(
    { g1: { provider: "antigravity" } },
    { usage },
  );
  await resumer.onTurnEnded(turnEnded("g1", "antigravity", failed(ANTIGRAVITY_LIMIT)), api);
  clock = new Date("2026-10-06T05:02:00.000Z");
  await resumer.tick();
  assert.equal(sent.length, 1);
  assert.equal(usageReads(), 0);
});

test("a job turned off or replaced while usage is read is neither postponed nor sent", async () => {
  const usage = [
    {
      providerId: "codex",
      displayName: `Codex (${CODEX_EMAIL})`,
      windows: [
        { id: "five_hour", label: "5-hour", usedPct: 10, resetsAt: "2026-10-06T07:30:00.000Z" },
      ],
    },
  ];
  const replacement = {
    agentId: "a1",
    provider: "codex",
    resetAt: "2026-10-06T08:00:00.000Z",
    dueAt: "2026-10-06T08:02:00.000Z",
    baseline: "2026-10-06T02:00:00.000Z",
    attempts: 0,
    state: "pending" as const,
    enabled: true,
    retries: 0,
  };
  for (const [name, change] of [
    [
      "turned off",
      async (resumer: ReturnType<typeof createResumer>) => {
        await resumer.setEnabled("a1", "2026-10-06T05:02:00.000Z", false);
      },
    ],
    [
      "replaced",
      async () => {
        await store.update("a1", () => replacement);
      },
    ],
  ] as Array<[string, (resumer: ReturnType<typeof createResumer>) => Promise<void>]>) {
    clock = START;
    let concurrent: (() => Promise<void>) | undefined;
    const { api, sent, resumer } = await setup(
      { a1: { provider: "codex" } },
      {
        usage,
        duringListUsage: async () => {
          const run = concurrent;
          concurrent = undefined;
          await run?.();
        },
      },
    );
    usage[0]!.windows[0]!.usedPct = 10;
    await resumer.onTurnEnded(turnEnded("a1", "codex", failed(CODEX_LIMIT)), api);
    usage[0]!.windows[0]!.usedPct = 100;
    concurrent = () => change(resumer);
    clock = new Date("2026-10-06T05:02:00.000Z");
    await resumer.tick();
    assert.deepEqual(sent, [], name);
    const [job] = await store.list();
    assert.notEqual(job?.dueAt, "2026-10-06T07:32:00.000Z", name);
    await store.update("a1", () => null);
  }
});

test("rescheduling moves only the due time and turns the job on", async () => {
  const { api, resumer } = await setup({ a1: { provider: "codex" } });
  await resumer.onTurnEnded(turnEnded("a1", "codex", failed(CODEX_LIMIT)), api);
  await resumer.setEnabled("a1", "2026-10-06T05:02:00.000Z", false);
  const before = (await store.list())[0]!;

  const result = await resumer.reschedule(
    "a1",
    "2026-10-06T05:02:00.000Z",
    "2026-10-06T07:00:00.000Z",
  );

  assert.deepEqual(result, { changed: true, dueAt: "2026-10-06T07:00:00.000Z" });
  assert.deepEqual((await store.list())[0], {
    ...before,
    dueAt: "2026-10-06T07:00:00.000Z",
    enabled: true,
  });
});

test("a rescheduled job continues once, at its new time", async () => {
  const { api, sent, resumer } = await setup({ a1: { provider: "codex" } });
  await resumer.onTurnEnded(turnEnded("a1", "codex", failed(CODEX_LIMIT)), api);
  await resumer.reschedule("a1", "2026-10-06T05:02:00.000Z", "2026-10-06T05:30:00.000Z");

  clock = new Date("2026-10-06T05:29:00.000Z");
  await resumer.tick();
  assert.deepEqual(sent, [], "not at the old time");

  clock = new Date("2026-10-06T05:30:00.000Z");
  await resumer.tick();
  await resumer.tick();
  assert.deepEqual(sent, [{ agentId: "a1", text: CONTINUE_PROMPT }]);
});

test("rescheduling before the reset or more than a week out is refused with the reason", async () => {
  const { api, resumer } = await setup({ a1: { provider: "codex" } });
  await resumer.onTurnEnded(turnEnded("a1", "codex", failed(CODEX_LIMIT)), api);
  const dueAt = "2026-10-06T05:02:00.000Z";

  assert.deepEqual(await resumer.reschedule("a1", dueAt, "2026-10-06T05:01:00.000Z"), {
    changed: false,
    reason: "too-early",
    earliest: "2026-10-06T05:02:00.000Z",
  });
  assert.deepEqual(await resumer.reschedule("a1", dueAt, "2026-10-13T04:01:00.000Z"), {
    changed: false,
    reason: "too-late",
  });
  assert.equal((await store.list())[0]?.dueAt, dueAt, "a refused time leaves the job alone");

  assert.equal(
    (await resumer.reschedule("a1", dueAt, "2026-10-13T04:00:00.000Z")).changed,
    true,
    "7 days + 1 hour is allowed",
  );
});

test("without a known reset, the earliest new time is a minute from now", async () => {
  const { resumer } = await setup({});
  await store.update("a1", () => ({
    agentId: "a1",
    provider: "codex",
    resetAt: null,
    dueAt: "2026-10-06T03:15:00.000Z",
    baseline: null,
    attempts: 0,
    state: "pending",
    enabled: true,
    retries: 0,
  }));

  assert.deepEqual(
    await resumer.reschedule("a1", "2026-10-06T03:15:00.000Z", "2026-10-06T03:00:30.000Z"),
    {
      changed: false,
      reason: "too-early",
      earliest: "2026-10-06T03:01:00.000Z",
    },
  );
  assert.equal(
    (await resumer.reschedule("a1", "2026-10-06T03:15:00.000Z", "2026-10-06T03:01:00.000Z"))
      .changed,
    true,
  );
});

test("rescheduling a job that moved, ran, or is being sent reports why nothing changed", async () => {
  const { api, resumer } = await setup({ a1: { provider: "codex" } });
  await resumer.onTurnEnded(turnEnded("a1", "codex", failed(CODEX_LIMIT)), api);
  const shown = "2026-10-06T05:02:00.000Z";
  const plusTen = "2026-10-06T05:12:00.000Z";

  assert.equal((await resumer.reschedule("a1", shown, plusTen)).changed, true);
  assert.deepEqual(
    await resumer.reschedule("a1", shown, plusTen),
    { changed: false, reason: "changed" },
    "a second +10m from the same screen",
  );
  assert.deepEqual(await resumer.reschedule("missing", shown, plusTen), {
    changed: false,
    reason: "changed",
  });

  await store.update("a1", (job) => job && { ...job, state: "sending" });
  assert.deepEqual(await resumer.reschedule("a1", plusTen, "2026-10-06T05:22:00.000Z"), {
    changed: false,
    reason: "sending",
  });

  await store.update("a1", (job) => job && { ...job, state: "sent" });
  assert.deepEqual(await resumer.reschedule("a1", plusTen, "2026-10-06T05:22:00.000Z"), {
    changed: false,
    reason: "changed",
  });
});

test("after rescheduling, the toggle follows the new time", async () => {
  const { api, sent, resumer } = await setup({ a1: { provider: "codex" } });
  await resumer.onTurnEnded(turnEnded("a1", "codex", failed(CODEX_LIMIT)), api);
  await resumer.reschedule("a1", "2026-10-06T05:02:00.000Z", "2026-10-06T05:30:00.000Z");

  assert.equal(
    await resumer.setEnabled("a1", "2026-10-06T05:02:00.000Z", false),
    false,
    "old time",
  );
  assert.equal(await resumer.setEnabled("a1", "2026-10-06T05:30:00.000Z", false), true);

  clock = new Date("2026-10-06T05:30:00.000Z");
  await resumer.tick();
  assert.deepEqual(sent, []);
});

test("turning all off or on changes only the pending jobs the screen showed", async () => {
  const { api, resumer } = await setup({
    a1: { provider: "codex" },
    a2: { provider: "codex" },
    a3: { provider: "codex" },
  });
  await resumer.onTurnEnded(turnEnded("a1", "codex", failed(CODEX_LIMIT)), api);
  await resumer.onTurnEnded(turnEnded("a2", "codex", failed(CODEX_LIMIT)), api);
  const shown = (await resumer.listScheduled(api)).map(({ agentId, dueAt }) => ({
    agentId,
    dueAt,
  }));
  await store.update("a2", (job) => job && { ...job, state: "sending" });
  await resumer.onTurnEnded(turnEnded("a3", "codex", failed(CODEX_LIMIT)), api);

  assert.equal(await resumer.setAllEnabled(false, shown), 1);
  const enabled = async () =>
    Object.fromEntries((await store.list()).map((job) => [job.agentId, job.enabled]));
  assert.deepEqual(
    await enabled(),
    { a1: false, a2: true, a3: true },
    "a sending job and one scheduled after the screen loaded stay on",
  );

  assert.equal(await resumer.setAllEnabled(true, shown), 1);
  assert.deepEqual(await enabled(), { a1: true, a2: true, a3: true });
});

test("a usage lookup failure never authorizes an automatic continue", async () => {
  const { api, sent, resumer } = await setup(
    { a1: { provider: "codex" } },
    {
      duringListUsage: async () => {
        throw new Error("usage service offline");
      },
    },
  );
  await resumer.onTurnEnded(turnEnded("a1", "codex", failed(CODEX_LIMIT)), api);
  advance(3 * 60 * MINUTE);
  await resumer.tick();
  assert.deepEqual(sent, []);
  assert.equal((await store.list())[0]?.state, "pending");
});

test("API auth never schedules even an explicit provider limit code", async () => {
  const { api, resumer } = await setup(
    { a1: { provider: "codex" } },
    {
      readSubscription: async () => ({ auth: "api", status: "unknown" }),
    },
  );
  await resumer.onTurnEnded(
    turnEnded("a1", "codex", {
      kind: "failed",
      error: { code: "usage_limit_reached", message: CODEX_LIMIT },
    }),
    api,
  );
  assert.deepEqual(await store.list(), []);
});

test("a stop whose windows are not used up retries after 15, 30 and 60 minutes, then gives up", async () => {
  const { api, resumer, sent } = await setup(
    { a1: { provider: "codex" } },
    {
      readSubscription: async () => ({
        auth: "subscription",
        status: "ready",
        identity: "account-model",
      }),
    },
  );
  const stop = () =>
    resumer.onTurnEnded(
      turnEnded(
        "a1",
        "codex",
        failed(
          "Your workspace is out of credits. Ask your workspace owner to refill in order to continue.",
        ),
      ),
      api,
    );
  await stop();
  for (const minutes of [15, 30, 60]) {
    const [job] = await store.list();
    assert.equal(job?.dueAt, new Date(clock.getTime() + minutes * MINUTE).toISOString());
    assert.equal(job?.waiting, undefined, "a retry is a planned continue, not a status check");
    advance(minutes * MINUTE);
    await resumer.tick();
    await stop();
  }
  assert.equal(sent.length, 3);
  assert.deepEqual(await store.list(), [], "a fourth stop with free windows gives up");
});

test("a used-up window after a retry waits for its reset and starts the retries over", async () => {
  let check: SubscriptionCheck = {
    auth: "subscription",
    status: "ready",
    identity: "account-model",
  };
  const { api, resumer, sent } = await setup(
    { a1: { provider: "codex" } },
    { readSubscription: async () => check },
  );
  await resumer.onTurnEnded(turnEnded("a1", "codex", failed("Rate limit exceeded")), api);
  advance(15 * MINUTE);
  await resumer.tick();
  check = {
    ...check,
    status: "limited",
    windows: [{ id: "primary_window", usedPct: 100, resetAt: "2026-10-06T06:00:00.000Z" }],
  };
  await resumer.onTurnEnded(turnEnded("a1", "codex", failed("Rate limit exceeded")), api);
  const [job] = await store.list();
  assert.equal(job?.dueAt, "2026-10-06T06:02:00.000Z");
  assert.equal(job?.retries, 0);
  assert.equal(sent.length, 1);
});

test("a notice schedules its reset despite unknown auth, but cannot authorize delivery", async () => {
  const { api, resumer, sent } = await setup(
    { a1: { provider: "codex" } },
    { readSubscription: async () => unknownCheck() },
  );
  await resumer.onTurnEnded(turnEnded("a1", "codex", failed(CODEX_LIMIT)), api);
  assert.equal((await store.list())[0]?.resetAt, "2026-10-06T05:00:00.000Z", "shown, not trusted");
  assert.equal((await store.list())[0]?.dueAt, "2026-10-06T05:02:00.000Z");
  assert.equal((await store.list())[0]?.waiting, undefined);
  advance(4 * 60 * MINUTE);
  await resumer.tick();
  assert.deepEqual(sent, []);
  assert.equal((await store.list())[0]?.attempts, 0, "status checks are not model retries");
});

test("a notice's reset stays evidence while auth is unknown, and continues once auth is verified ready", async () => {
  let check: SubscriptionCheck = unknownCheck();
  const { api, resumer, sent } = await setup(
    { a1: { provider: "codex" } },
    { readSubscription: async () => check },
  );
  await resumer.onTurnEnded(turnEnded("a1", "codex", failed(CODEX_LIMIT)), api);
  advance(3 * 60 * MINUTE);
  check = { auth: "subscription", status: "ready", identity: "account-model" };
  await resumer.tick();
  assert.deepEqual(sent, [{ agentId: "a1", text: CONTINUE_PROMPT }]);
});

test("a reservation saved by v1.2.0 continues after upgrading once its account is verified ready", async () => {
  const legacy = {
    agentId: "a1",
    provider: "codex",
    resetAt: "2026-10-06T02:50:00.000Z",
    dueAt: "2026-10-06T02:52:00.000Z",
    baseline: "2026-10-06T02:00:00.000Z",
    attempts: 0,
    state: "pending",
    enabled: true,
  };
  await writeFile(join(dir, "jobs.json"), JSON.stringify({ version: 1, jobs: [legacy] }));
  const { resumer, sent } = await setup(
    { a1: { provider: "codex" } },
    {
      readSubscription: async () => ({
        auth: "subscription",
        status: "ready",
        identity: "account-model",
      }),
    },
  );
  await resumer.tick();
  assert.deepEqual(sent, [{ agentId: "a1", text: CONTINUE_PROMPT }]);
});

test("a credits notice waits for the used-up window to reset, not for credits", async () => {
  let check: SubscriptionCheck = {
    auth: "subscription",
    status: "limited",
    identity: "workspace-model",
    windows: [{ id: "primary_window", usedPct: 100, resetAt: "2026-10-06T04:00:00Z" }],
  };
  const { api, resumer, sent } = await setup(
    { a1: { provider: "codex" } },
    { readSubscription: async () => check },
  );
  await resumer.onTurnEnded(
    turnEnded(
      "a1",
      "codex",
      failed(
        "Your workspace is out of credits. Ask your workspace owner to refill in order to continue.",
      ),
    ),
    api,
  );
  const [job] = await store.list();
  assert.equal(job?.dueAt, "2026-10-06T04:02:00.000Z");
  assert.equal(job?.waiting, undefined);
  clock = new Date("2026-10-06T04:02:00Z");
  check = {
    ...check,
    status: "ready",
    windows: [{ id: "primary_window", usedPct: 0, resetAt: "2026-10-06T09:00:00Z" }],
  };
  await resumer.tick();
  assert.deepEqual(sent, [{ agentId: "a1", text: CONTINUE_PROMPT }]);
});

test("a job saved while waiting for credits loads as waiting for usage", async () => {
  const saved = {
    agentId: "a1",
    provider: "codex",
    resetAt: null,
    dueAt: "2026-10-06T03:15:00.000Z",
    baseline: null,
    attempts: 0,
    state: "pending",
    enabled: true,
    reason: "credits",
    waiting: "credits",
    renewable: false,
  };
  await writeFile(join(dir, "jobs.json"), JSON.stringify({ version: 1, jobs: [saved] }));
  const [job] = await store.list();
  assert.equal(job?.waiting, "usage");
  assert.equal(job?.retries, 0);
});

test("changing workspace or model identity cancels a pending reservation", async () => {
  let identity = "original-workspace-model";
  const { api, resumer, sent } = await setup(
    { a1: { provider: "codex" } },
    {
      readSubscription: async () => ({ auth: "subscription", status: "ready", identity }),
    },
  );
  await resumer.onTurnEnded(turnEnded("a1", "codex", failed(CODEX_LIMIT)), api);
  identity = "same-email-different-workspace-model";
  advance(3 * 60 * MINUTE);
  await resumer.tick();
  assert.deepEqual(sent, []);
  assert.deepEqual(await store.list(), []);
});

test("Business raw response goes through auth, exact-model reset, persisted restart and recovery once", async () => {
  const home = join(dir, "codex");
  await signIn(home, "auth.json", {
    auth_mode: "chatgpt",
    tokens: { access_token: "private-access-token", account_id: "business-workspace" },
  });
  let available = false;
  const readSubscription = createSubscriptionReader({
    codex: async () => ({
      account: { account: { type: "chatgpt" } },
      config: { config: { model_provider: "openai" } },
    }),
    fetch: async () =>
      new Response(
        JSON.stringify({
          account_id: "business-workspace",
          rate_limit_reached_type: { type: "workspace_member_credits_depleted" },
          spend_control: { reached: false },
          credits: { has_credits: false },
          rate_limit: { primary_window: { used_percent: 100, reset_at: 1792160062 } },
          model_usage: {
            "gpt-6-astra": {
              available,
              available_at: "2026-10-06T04:00:22Z",
              credits_would_enable: true,
            },
          },
        }),
      ),
  });
  const { api, resumer, sent } = await setup(
    { a1: { provider: "codex", model: "gpt-6-astra" } },
    { readSubscription },
  );
  resumer.rememberSession({
    title: null,
    background: false,
    metadata: {},
    labels: {},
    tools: [],
    mcpServers: {},
    agentId: "a1",
    workspaceId: null,
    provider: "codex",
    cwd: "/repo",
    reason: "create",
    purpose: "interactive",
    env: { CODEX_HOME: home },
  });
  await resumer.onTurnEnded(
    turnEnded(
      "a1",
      "codex",
      failed(
        "Your workspace is out of credits. Ask your workspace owner to refill in order to continue.",
      ),
    ),
    api,
  );
  const [job] = await store.list();
  assert.equal(job?.resetAt, "2026-10-06T04:00:22.000Z");
  assert.equal(job?.dueAt, "2026-10-06T04:02:22.000Z");
  assert.doesNotMatch(JSON.stringify(job), /private-access-token/);
  const restarted = createResumer({ store, now: () => clock, readSubscription });
  clock = new Date("2026-10-06T04:02:22Z");
  await restarted.attach(api);
  assert.deepEqual(sent, [], "timestamp passing is not recovery");
  available = true;
  advance(15 * MINUTE);
  await restarted.tick();
  await restarted.tick();
  assert.equal(sent.length, 1);
});

/** Real persistent stores; the transport adapter records the same IDs the daemon persists. */
async function queuedAgent(options: FakeOptions = {}) {
  const agents = new Map<string, Partial<PaseoAgent>>([["a1", { provider: "codex" }]]);
  const timelines: Record<string, AgentTimelineItem[]> = { a1: [] };
  const fake = fakePaseo(agents, { ...options, timelines });
  const queueStore = createQueueStore(join(dir, "queues.json"));
  const originalRef = fake.api.agents.ref.bind(fake.api.agents);
  const deliveries: Array<{ text: string; messageId: string; turnId: string }> = [];
  let failSend = false;
  fake.api.agents.ref = (agentOrId) => {
    const agentId = typeof agentOrId === "string" ? agentOrId : agentOrId.id;
    const ref = originalRef(agentId);
    return {
      ...ref,
      send: async (text, sendOptions) => {
        assert.equal(
          sendOptions?.activeTurnBehavior,
          "steer",
          "automatic sends cannot interrupt an active turn",
        );
        assert.ok(sendOptions?.messageId);
        const turnId = `queue-turn-${deliveries.length + 1}`;
        deliveries.push({ text, messageId: sendOptions.messageId, turnId });
        timelines[agentId]!.push({ type: "user_message", text, messageId: sendOptions.messageId });
        agents.set(agentId, {
          ...agents.get(agentId),
          status: "running",
          lastUserMessageAt: new Date(clock.getTime() + deliveries.length).toISOString(),
        });
        await ref.send(text, sendOptions);
        if (failSend) throw new Error("Acknowledgement disconnected after delivery");
      },
    };
  };
  const create = () =>
    createResumer({
      store: createJobStore(join(dir, "jobs.json")),
      queueStore: createQueueStore(join(dir, "queues.json")),
      now: () => clock,
      readSubscription: fake.readSubscription,
      readSettings: options.readSettings,
    });
  let resumer = create();
  await resumer.attach(fake.api);
  const initial = {
    ...turnEnded("a1", "codex", failed(CODEX_LIMIT)),
    turnId: "initial-limited-turn",
  };
  await resumer.onTurnEnded(initial, fake.api);
  const add = (id: string, text: string) => resumer.addQueuedMessage(fake.api, "a1", id, text);
  const finish = async (outcome: PluginTurnOutcome = { kind: "completed" }) => {
    const delivery = deliveries.at(-1)!;
    agents.set("a1", { ...agents.get("a1"), status: "idle" });
    timelines.a1!.push({
      type: "assistant_message",
      text: outcome.kind === "completed" ? "Done." : "Stopped.",
    });
    // New Paseo versions intentionally pass an empty event timeline.
    const event = { ...turnEnded("a1", "codex", outcome, []), turnId: delivery.turnId };
    await resumer.onTurnEnded(event, fake.api);
    return event;
  };
  return {
    ...fake,
    agents,
    timelines,
    queueStore,
    deliveries,
    add,
    finish,
    get resumer() {
      return resumer;
    },
    failSend: (value: boolean) => {
      failSend = value;
    },
    restart: async () => {
      resumer = create();
      await resumer.recover();
      await resumer.attach(fake.api);
    },
  };
}

test("persistent queue waits for continue completion, then completes each message in FIFO order", async () => {
  const fixture = await queuedAgent();
  await Promise.all([
    fixture.add("first", "First addition"),
    fixture.add("second", "Second addition"),
    fixture.add("first", "First addition"),
  ]);
  assert.deepEqual(
    (await fixture.queueStore.list())[0]!.messages.map((message) => message.text),
    ["First addition", "Second addition"],
  );
  advance(3 * 60 * MINUTE);
  await Promise.all([fixture.resumer.tick(), fixture.resumer.tick()]);
  assert.deepEqual(
    fixture.sent.map((entry) => entry.text),
    [CONTINUE_PROMPT],
  );
  await fixture.resumer.onTurnStarted("a1", fixture.deliveries[0]!.turnId, fixture.api);
  await fixture.resumer.tick();
  assert.equal(
    fixture.sent.length,
    1,
    "waiting for continue's actual end, not send acknowledgement",
  );
  const continued = await fixture.finish();
  assert.deepEqual(
    fixture.sent.map((entry) => entry.text),
    [CONTINUE_PROMPT, "First addition"],
  );
  await fixture.resumer.onTurnEnded(continued, fixture.api);
  assert.equal(
    (await fixture.queueStore.list())[0]!.status,
    "running",
    "duplicate completion cannot pause the next turn",
  );
  await fixture.finish();
  assert.deepEqual(
    fixture.sent.map((entry) => entry.text),
    [CONTINUE_PROMPT, "First addition", "Second addition"],
  );
  await fixture.finish();
  assert.deepEqual(await fixture.resumer.listQueues(fixture.api), []);
  await fixture.add("first", "First addition");
  assert.deepEqual(
    await fixture.resumer.listQueues(fixture.api),
    [],
    "retry after completion is still idempotent",
  );
});

test("queue survives a restart while waiting without the phone and resumes only after quota", async () => {
  const fixture = await queuedAgent();
  await fixture.add("first", "Remember this after quota");
  await fixture.restart();
  assert.equal(fixture.sent.length, 0);
  assert.equal(
    (await fixture.resumer.listQueues(fixture.api))[0]!.messages[0]!.text,
    "Remember this after quota",
  );
  advance(3 * 60 * MINUTE);
  await fixture.resumer.tick();
  await fixture.finish();
  assert.deepEqual(
    fixture.sent.map((entry) => entry.text),
    [CONTINUE_PROMPT, "Remember this after quota"],
  );
});

test("a queued turn hitting quota resumes that work before advancing to its next message", async () => {
  const fixture = await queuedAgent();
  await fixture.add("first", "First addition");
  await fixture.add("second", "Second addition");
  advance(3 * 60 * MINUTE);
  await fixture.resumer.tick();
  await fixture.finish();
  await fixture.finish(failed(CODEX_LIMIT));
  assert.equal((await fixture.resumer.listQueues(fixture.api))[0]!.status, "waiting");
  await fixture.resumer.tick();
  assert.equal(fixture.sent.length, 2);
  advance(3 * 60 * MINUTE);
  await fixture.resumer.tick();
  assert.deepEqual(
    fixture.sent.map((entry) => entry.text),
    [CONTINUE_PROMPT, "First addition", CONTINUE_PROMPT],
  );
  await fixture.finish();
  assert.deepEqual(
    fixture.sent.map((entry) => entry.text),
    [CONTINUE_PROMPT, "First addition", CONTINUE_PROMPT, "Second addition"],
  );
});

test("an ambiguous send keeps the text and requires an explicit retry or skip", async () => {
  const fixture = await queuedAgent();
  await fixture.add("first", "Keep this even if disconnected");
  advance(3 * 60 * MINUTE);
  await fixture.resumer.tick();
  fixture.failSend(true);
  await fixture.finish();
  const [queue] = await fixture.resumer.listQueues(fixture.api);
  assert.equal(queue!.status, "paused");
  assert.equal(queue!.uncertainMessageId, "first");
  fixture.agents.set("a1", { ...fixture.agents.get("a1"), status: "idle" });
  await assert.rejects(fixture.resumer.resumeQueue(fixture.api, "a1"), /retry.*skip/i);
  await fixture.restart();
  await fixture.resumer.tick();
  assert.equal(fixture.sent.length, 2, "restart cannot resend ambiguous work automatically");
  fixture.failSend(false);
  await fixture.resumer.resumeQueue(fixture.api, "a1", "retry");
  await fixture.resumer.tick();
  await fixture.finish();
  assert.deepEqual(
    fixture.sent.map((entry) => entry.text),
    [
      CONTINUE_PROMPT,
      "Keep this even if disconnected",
      CONTINUE_PROMPT,
      "Keep this even if disconnected",
    ],
  );
  assert.notEqual(
    fixture.deliveries[1]!.messageId,
    fixture.deliveries[3]!.messageId,
    "explicit retry cannot reuse an already accepted delivery ID",
  );
});

test("restart during a known running message pauses instead of guessing its completion", async () => {
  const fixture = await queuedAgent();
  await fixture.add("first", "First addition");
  await fixture.add("second", "Second addition");
  advance(3 * 60 * MINUTE);
  await fixture.resumer.tick();
  await fixture.finish();
  await fixture.restart();
  const [queue] = await fixture.resumer.listQueues(fixture.api);
  assert.equal(queue!.status, "paused");
  assert.equal(queue!.uncertainMessageId, "first");
  await fixture.resumer.tick();
  assert.equal(fixture.sent.length, 2);
  fixture.agents.set("a1", { ...fixture.agents.get("a1"), status: "idle" });
  await fixture.resumer.resumeQueue(fixture.api, "a1", "skip");
  await fixture.resumer.tick();
  await fixture.finish();
  assert.deepEqual(
    fixture.sent.map((entry) => entry.text),
    [CONTINUE_PROMPT, "First addition", CONTINUE_PROMPT, "Second addition"],
  );
});

test("manual turns and cancellation pause saved text instead of dispatching it", async () => {
  const fixture = await queuedAgent();
  await fixture.add("first", "Keep for later");
  fixture.timelines.a1!.push({ type: "user_message", text: "Manual edit", messageId: "manual" });
  await fixture.resumer.onTurnStarted("a1", "manual-turn", fixture.api);
  advance(3 * 60 * MINUTE);
  await fixture.resumer.tick();
  assert.equal(fixture.sent.length, 0);
  assert.equal((await fixture.resumer.listQueues(fixture.api))[0]!.status, "paused");
  await fixture.resumer.resumeQueue(fixture.api, "a1");
  await fixture.resumer.tick();
  await fixture.finish({ kind: "canceled", reason: "User stopped it" });
  await fixture.resumer.tick();
  assert.deepEqual(
    fixture.sent.map((entry) => entry.text),
    [CONTINUE_PROMPT],
  );
  assert.equal(
    (await fixture.resumer.listQueues(fixture.api))[0]!.messages[0]!.text,
    "Keep for later",
  );
});

test("pausing during a turn records its completion without dispatching the next message", async () => {
  const fixture = await queuedAgent();
  await fixture.add("first", "First addition");
  await fixture.add("second", "Second addition");
  advance(3 * 60 * MINUTE);
  await fixture.resumer.tick();
  await fixture.finish();
  await fixture.resumer.pauseQueue(fixture.api, "a1");
  await fixture.finish();
  const [queue] = await fixture.resumer.listQueues(fixture.api);
  assert.equal(queue!.status, "paused");
  assert.equal(queue!.uncertainMessageId, null);
  assert.deepEqual(
    queue!.messages.map((message) => message.id),
    ["second"],
  );
  assert.equal(fixture.sent.length, 2);
});

test("changing the selected model pauses queued work without dropping its messages", async () => {
  const fixture = await queuedAgent();
  await fixture.add("first", "Keep under the selected model");
  fixture.agents.set("a1", { ...fixture.agents.get("a1"), model: "other-model" });
  advance(3 * 60 * MINUTE);
  await fixture.resumer.tick();
  assert.equal(fixture.sent.length, 0);
  assert.equal((await fixture.resumer.listQueues(fixture.api))[0]!.status, "paused");
});

test("a corrupted queue file is left intact and rejects new writes", async () => {
  const path = join(dir, "queues.json");
  const contents = '{"version":1,"queues":broken';
  await writeFile(path, contents);
  const queues = createQueueStore(path);
  await assert.rejects(queues.list(), /Could not read the saved follow-up queue/);
  await assert.rejects(
    queues.update("a1", () => null),
    /Could not read the saved follow-up queue/,
  );
  assert.equal(await readFile(path, "utf8"), contents);
});

test("a long completed turn advances by its recorded turn ID when the tail has no user message", async () => {
  const fixture = await queuedAgent();
  await fixture.add("first", "After the long turn");
  advance(3 * 60 * MINUTE);
  await fixture.resumer.tick();
  await fixture.resumer.onTurnStarted("a1", fixture.deliveries[0]!.turnId, fixture.api);
  fixture.timelines.a1 = [{ type: "assistant_message", text: "A long turn finished." }];
  await fixture.finish();
  assert.deepEqual(
    fixture.sent.map((entry) => entry.text),
    [CONTINUE_PROMPT, "After the long turn"],
  );
});

test("a manual steer inside the same turn pauses the queue even when its message left the tail", async () => {
  const fixture = await queuedAgent();
  await fixture.add("first", "Wait after manual steering");
  advance(3 * 60 * MINUTE);
  await fixture.resumer.tick();
  await fixture.resumer.onTurnStarted("a1", fixture.deliveries[0]!.turnId, fixture.api);
  fixture.agents.set("a1", {
    ...fixture.agents.get("a1"),
    lastUserMessageAt: new Date(clock.getTime() + 1000).toISOString(),
  });
  fixture.timelines.a1 = [
    { type: "assistant_message", text: "The manually steered work finished." },
  ];
  await fixture.finish();
  assert.equal(fixture.sent.length, 1);
  assert.equal((await fixture.resumer.listQueues(fixture.api))[0]!.status, "paused");
});

test("turning the provider off retains its queue and cannot resume it implicitly", async () => {
  let settings: ProviderSettings = DEFAULT_PROVIDER_SETTINGS;
  const fixture = await queuedAgent({ readSettings: async () => settings });
  await fixture.add("first", "Retain this while disabled");
  settings = { ...settings, disabledProviders: ["codex"] };
  await fixture.resumer.reconcileProviders();
  advance(3 * 60 * MINUTE);
  await fixture.resumer.tick();
  assert.equal(fixture.sent.length, 0);
  assert.equal((await fixture.resumer.listQueues(fixture.api))[0]!.status, "paused");
  settings = DEFAULT_PROVIDER_SETTINGS;
  await fixture.resumer.reconcileProviders();
  await fixture.resumer.tick();
  assert.equal(fixture.sent.length, 0);
  assert.equal((await fixture.resumer.listQueues(fixture.api))[0]!.messages.length, 1);
});

test("archiving an agent preserves unsent messages and blocks explicit resume", async () => {
  const fixture = await queuedAgent();
  await fixture.add("first", "Archived draft");
  fixture.agents.set("a1", { ...fixture.agents.get("a1"), archivedAt: clock.toISOString() });
  await fixture.resumer.forget("a1");
  await assert.rejects(fixture.resumer.resumeQueue(fixture.api, "a1"), /archived/);
  assert.equal(
    (await fixture.resumer.listQueues(fixture.api))[0]!.messages[0]!.text,
    "Archived draft",
  );
});

test("Claude's empty hook timeline refetches its closing limit notice", async () => {
  const { api, resumer } = await setup(
    { m1: { provider: "claude" } },
    {
      timelines: { m1: claudeNotice(CLAUDE_LIMIT) },
    },
  );
  await resumer.onTurnEnded(turnEnded("m1", "claude", { kind: "completed" }, []), api);
  assert.equal((await store.list())[0]!.resetAt, "2026-10-06T06:00:00.000Z");
});

test("skipping the only uncertain message empties the queue without sending another continue", async () => {
  const fixture = await queuedAgent();
  await fixture.add("first", "Only item");
  advance(3 * 60 * MINUTE);
  await fixture.resumer.tick();
  fixture.failSend(true);
  await fixture.finish();
  fixture.agents.set("a1", { ...fixture.agents.get("a1"), status: "idle" });
  fixture.failSend(false);
  const queue = await fixture.resumer.resumeQueue(fixture.api, "a1", "skip");
  await fixture.resumer.tick();
  assert.deepEqual(queue.messages, []);
  assert.equal(fixture.sent.length, 2);
  assert.deepEqual(await store.list(), []);
});

test("a missed manual start cannot bind waiting text to a new quota-limited conversation", async () => {
  const fixture = await queuedAgent();
  await fixture.add("first", "Original supplement");
  fixture.agents.set("a1", { ...fixture.agents.get("a1"), lastUserMessageAt: clock.toISOString() });
  await fixture.resumer.onTurnEnded(
    { ...turnEnded("a1", "codex", failed(CODEX_LIMIT)), turnId: "unrelated-manual" },
    fixture.api,
  );
  advance(3 * 60 * MINUTE);
  await fixture.resumer.tick();
  assert.equal(fixture.sent.length, 0);
  assert.equal((await fixture.resumer.listQueues(fixture.api))[0]!.status, "paused");
});

test("an unrelated completed turn leaves waiting text visibly paused when its start hook was missed", async () => {
  const fixture = await queuedAgent();
  await fixture.add("first", "Original supplement");
  await fixture.resumer.onTurnEnded(
    { ...turnEnded("a1", "codex", { kind: "completed" }), turnId: "unrelated-manual" },
    fixture.api,
  );
  assert.equal((await fixture.resumer.listQueues(fixture.api))[0]!.status, "paused");
  assert.equal(fixture.sent.length, 0);
});

test("turning a provider off during the queue quota check wins over the pending dispatch", async () => {
  let settings: ProviderSettings = DEFAULT_PROVIDER_SETTINGS;
  let duringCheck: (() => Promise<void>) | undefined;
  const fixture = await queuedAgent({
    readSettings: async () => settings,
    readSubscription: async () => {
      await duringCheck?.();
      return { auth: "subscription", status: "ready", identity: "test-account" };
    },
  });
  await fixture.add("first", "Must remain queued");
  advance(3 * 60 * MINUTE);
  await fixture.resumer.tick();
  duringCheck = async () => {
    settings = { disabledProviders: ["codex"] };
    await fixture.resumer.reconcileProviders();
  };
  await fixture.finish();
  assert.deepEqual(
    fixture.sent.map((entry) => entry.text),
    [CONTINUE_PROMPT],
  );
  assert.equal((await fixture.resumer.listQueues(fixture.api))[0]!.status, "paused");
});

test("disabling a provider between the continue's job claim and queue claim prevents delivery", async () => {
  let settings: ProviderSettings = DEFAULT_PROVIDER_SETTINGS;
  const queueStore = createQueueStore(join(dir, "queues.json"));
  const originalUpdate = queueStore.update;
  const fake = fakePaseo(new Map([["a1", { provider: "codex" }]]));
  const resumer = createResumer({
    store,
    queueStore,
    now: () => clock,
    readSettings: async () => settings,
    readSubscription: fake.readSubscription,
  });
  await resumer.attach(fake.api);
  await resumer.onTurnEnded(turnEnded("a1", "codex", failed(CODEX_LIMIT)), fake.api);
  await resumer.addQueuedMessage(fake.api, "a1", "first", "Stay queued when turned off");
  let interpose = true;
  queueStore.update = async (agentId, change) => {
    if (interpose && (await store.list())[0]?.state === "sending") {
      interpose = false;
      settings = { disabledProviders: ["codex"] };
      await resumer.reconcileProviders();
    }
    return originalUpdate(agentId, change);
  };
  advance(3 * 60 * MINUTE);
  await resumer.tick();
  assert.equal(interpose, false, "the settings change happens after the durable job claim");
  assert.deepEqual(fake.sent, []);
  assert.equal((await resumer.listQueues(fake.api))[0]!.status, "paused");
  assert.deepEqual(
    await store.list(),
    [],
    "a denied queue claim cannot leave a live reservation behind",
  );
});

test("restart after claiming a continue keeps an old waiting queue visibly paused", async () => {
  const fixture = await queuedAgent();
  await fixture.add("first", "Keep this after a restart between the two durable claims");
  await store.update("a1", (job) => ({ ...job!, state: "sending" }));
  // A weekly reservation may be older than the startup scan's twelve-hour window.
  advance(13 * 60 * MINUTE);
  await fixture.restart();
  const queues = await fixture.resumer.listQueues(fixture.api);
  assert.equal(queues[0]!.status, "paused");
  assert.deepEqual(
    queues[0]!.messages.map((message) => message.id),
    ["first"],
  );
  assert.equal(fixture.sent.length, 0);
  assert.deepEqual(await store.list(), []);
});

test("legacy queue reasons remain readable and survive updates", async () => {
  const reason = "已保存。点击“恢复”后，先继续原任务，再依次发送补充。";
  const path = join(dir, "queues.json");
  const record = {
    agentId: "legacy",
    provider: "codex",
    baseline: null,
    status: "paused",
    reason,
    messages: [{ id: "follow-up", text: "Keep this message", createdAt: START.toISOString() }],
    acceptedIds: ["follow-up"],
    handledTurns: [],
  };
  await writeFile(path, JSON.stringify({ version: 1, queues: [record] }));
  const queues = createQueueStore(path);
  assert.deepEqual(await queues.list(), [record]);
  await queues.update("legacy", (current) => ({ ...current!, status: "ready" }));
  const [saved] = await createQueueStore(path).list();
  assert.equal(saved!.reason, reason);
  assert.deepEqual(saved!.messages, record.messages);
  assert.deepEqual(saved!.acceptedIds, record.acceptedIds);
});

test("legacy queue text remains accepted in RPC responses", () => {
  for (const reason of ["已暂停补充队列。", "Saved. Resume to continue.", "future-reason-code"]) {
    const queue = QueueSchema.parse({
      agentId: "legacy",
      provider: "codex",
      title: null,
      status: "paused",
      reason,
      uncertainMessageId: null,
      messages: [],
    });
    assert.equal(queue.reason, reason);
  }
});

test("limit stops publish and update an inline timeline notice through pause, reschedule, and continue", async () => {
  const agents = new Map<string, Partial<PaseoAgent>>([
    ["agy-1", { provider: "antigravity", title: "ROI 测算", status: "error" }],
  ]);
  const { api, sent, notices, readSubscription } = fakePaseo(agents);
  const notifications: ResumeNotification[] = [];
  let changeCount = 0;
  const resumer = createResumer({
    store,
    now: () => clock,
    readSubscription,
    onJobsChanged: () => {
      changeCount += 1;
    },
    notify: (input) => {
      notifications.push(input);
    },
  });
  await resumer.attach(api);

  await resumer.onTurnEnded(
    turnEnded(
      "agy-1",
      "antigravity",
      failed(
        "⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 7m19s.",
      ),
    ),
    api,
  );

  assert.equal(notices.length, 1);
  assert.equal(notices[0]!.kind, RESUME_NOTICE_KIND);
  assert.equal(notices[0]!.version, RESUME_NOTICE_VERSION);
  assert.equal(notices[0]!.data.status, "scheduled");
  assert.equal(notices[0]!.data.resetAt, new Date(START.getTime() + 439_000).toISOString());
  assert.equal(
    notices[0]!.data.dueAt,
    new Date(START.getTime() + 439_000 + 2 * MINUTE).toISOString(),
  );
  assert.equal(notifications.length, 1);
  assert.equal(notifications[0]!.agentId, "agy-1");
  assert.ok(changeCount >= 1);

  const firstId = notices[0]!.id;
  const dueAt = notices[0]!.data.dueAt!;

  // Pause and re-enable update the same card in place.
  assert.equal(await resumer.setEnabled("agy-1", dueAt, false), true);
  assert.equal(notices.at(-1)!.id, firstId);
  assert.equal(notices.at(-1)!.data.status, "paused");

  assert.equal(await resumer.setEnabled("agy-1", dueAt, true), true);
  assert.equal(notices.at(-1)!.id, firstId);
  assert.equal(notices.at(-1)!.data.status, "scheduled");

  // Rescheduling updates the same card in place with the new due time.
  const bumpedDueAt = new Date(Date.parse(dueAt) + 10 * MINUTE).toISOString();
  const moved = await resumer.reschedule("agy-1", dueAt, bumpedDueAt);
  assert.deepEqual(moved, { changed: true, dueAt: bumpedDueAt });
  assert.equal(notices.at(-1)!.id, firstId);
  assert.equal(notices.at(-1)!.data.dueAt, bumpedDueAt);

  // Advancing past the bumped due time sends continue and transitions continuing -> continued.
  advance(20 * MINUTE);
  await resumer.tick();
  assert.equal(sent.length, 1);
  const statuses = notices.slice(-2).map((entry) => [entry.id, entry.data.status]);
  assert.deepEqual(statuses, [
    [firstId, "continuing"],
    [firstId, "continued"],
  ]);

  // Normal completion after auto-continue must not overwrite the historical continued card.
  const countBeforeFinish = notices.length;
  await resumer.onTurnEnded(
    turnEnded("agy-1", "antigravity", { kind: "completed" }, [
      { type: "user_message", text: CONTINUE_PROMPT },
      { type: "assistant_message", text: "Done." },
    ]),
    api,
  );
  assert.equal(notices.length, countBeforeFinish);

  // A subsequent weekly limit stop gets a fresh card id so the prior record stays intact.
  await resumer.onTurnEnded(
    turnEnded("agy-1", "antigravity", failed("⚠ Individual quota reached. Resets in 5d9h.")),
    api,
  );
  assert.equal(notices.length, countBeforeFinish + 1);
  assert.notEqual(notices.at(-1)!.id, firstId);
  assert.equal(notices.at(-1)!.data.status, "scheduled");
  assert.equal(
    notices.at(-1)!.data.resetAt,
    new Date(clock.getTime() + (5 * 24 + 9) * 3_600_000).toISOString(),
  );
});

test("manual turn, skipped due time, and delivery failure update the timeline notice accurately", async () => {
  const agents = new Map<string, Partial<PaseoAgent>>([
    ["a1", { provider: "antigravity", status: "error" }],
    ["a2", { provider: "antigravity", status: "error" }],
  ]);
  const { api, notices, readSubscription } = fakePaseo(agents);
  const resumer = createResumer({ store, now: () => clock, readSubscription });
  await resumer.attach(api);

  await resumer.onTurnEnded(
    turnEnded("a1", "antigravity", failed("Individual quota reached. Resets in 10m.")),
    api,
  );
  const a1NoticeId = notices.find((entry) => entry.agentId === "a1")!.id;
  await resumer.onTurnStarted("a1", "turn-manual", api);
  assert.deepEqual(
    notices
      .filter((entry) => entry.agentId === "a1")
      .map((entry) => [entry.id, entry.data.status, entry.data.reason]),
    [
      [a1NoticeId, "scheduled", null],
      [a1NoticeId, "canceled", "new-turn"],
    ],
  );

  await resumer.onTurnEnded(
    turnEnded("a2", "antigravity", failed("Individual quota reached. Resets in 10m.")),
    api,
  );
  const a2Scheduled = notices.find((entry) => entry.agentId === "a2")!;
  await resumer.setEnabled("a2", a2Scheduled.data.dueAt!, false);
  advance(15 * MINUTE);
  await resumer.tick();
  assert.deepEqual(
    notices.filter((entry) => entry.agentId === "a2").map((entry) => [entry.id, entry.data.status]),
    [
      [a2Scheduled.id, "scheduled"],
      [a2Scheduled.id, "paused"],
      [a2Scheduled.id, "skipped"],
    ],
  );

  // Delivery failure marks the card stopped with delivery-failed and notifies.
  const notifications: ResumeNotification[] = [];
  const failing = fakePaseo(
    new Map<string, Partial<PaseoAgent>>([["a3", { provider: "antigravity", title: "Task 3" }]]),
    { sendError: new Error("socket closed") },
  );
  const failResumer = createResumer({
    store: createJobStore(join(dir, "jobs-fail.json")),
    now: () => clock,
    readSubscription: failing.readSubscription,
    notify: (input) => {
      notifications.push(input);
    },
  });
  await failResumer.attach(failing.api);
  await failResumer.onTurnEnded(
    turnEnded("a3", "antigravity", failed("Individual quota reached. Resets in 5m.")),
    failing.api,
  );
  advance(10 * MINUTE);
  await failResumer.tick();
  assert.equal(failing.notices.at(-1)!.data.status, "stopped");
  assert.equal(failing.notices.at(-1)!.data.reason, "delivery-failed");
  assert.equal(notifications.length, 2);
});

test("missing or failing timeline.append never breaks scheduling or delivery, and startup scan recovers idle Antigravity notices", async () => {
  const agents = new Map<string, Partial<PaseoAgent>>([
    ["agy-idle", { provider: "antigravity", status: "idle", updatedAt: START.toISOString() }],
  ]);
  const timelines: Record<string, AgentTimelineItem[]> = {
    "agy-idle": [
      { type: "user_message", text: "Continue" },
      {
        type: "assistant_message",
        text: "⚠ Individual quota reached. Resets in 8m.",
      },
    ],
  };
  const notifications: ResumeNotification[] = [];
  const { api, sent, notices, readSubscription } = fakePaseo(agents, { timelines });
  const resumer = createResumer({
    store,
    now: () => clock,
    readSubscription,
    notify: (input) => {
      notifications.push(input);
    },
  });
  await resumer.attach(api);
  // Historical startup scan publishes the timeline card without spamming a push notification.
  assert.equal(notices.length, 1);
  assert.equal(notices[0]!.data.status, "scheduled");
  assert.equal(notifications.length, 0);

  // Older daemon without timeline.append or rejecting append still schedules and delivers cleanly.
  for (const mode of [{ omitTimelineAppend: true }, { appendError: new Error("unsupported") }]) {
    const legacyAgents = new Map<string, Partial<PaseoAgent>>([
      ["legacy-1", { provider: "antigravity", status: "error" }],
    ]);
    const legacy = fakePaseo(legacyAgents, mode);
    const legacyResumer = createResumer({
      store: createJobStore(join(dir, `jobs-${Math.random()}.json`)),
      now: () => clock,
      readSubscription: legacy.readSubscription,
    });
    await legacyResumer.attach(legacy.api);
    await legacyResumer.onTurnEnded(
      turnEnded("legacy-1", "antigravity", failed("Individual quota reached. Resets in 5m.")),
      legacy.api,
    );
    advance(10 * MINUTE);
    await legacyResumer.tick();
    assert.equal(legacy.sent.length, 1);
  }
  assert.equal(sent.length, 0);
});

test("Claude task notifications without new output preserve the pending continue", async () => {
  const agents = new Map<string, Partial<PaseoAgent>>([["a1", { provider: "claude" }]]);
  const tail: AgentTimelineItem[] = [];
  const { api, notices, readSubscription } = fakePaseo(agents, { timelines: { a1: tail } });
  const resumer = createResumer({ store, now: () => clock, readSubscription });
  await resumer.attach(api);
  await resumer.onTurnEnded(
    turnEnded("a1", "claude", failed("You've hit your 5-hour limit · resets 9:20pm (UTC)")),
    api,
  );
  const original = await store.list();
  assert.equal(original.length, 1);
  const { id, kind, version, data } = notices[0]!;
  tail.push({ type: "plugin", pluginId: "usage-auto-resume", id, kind, version, data });
  const turnId = "autonomous-turn-00000000-0000-4000-8000-000000000001-7";
  await resumer.onTurnStarted("a1", turnId, api);
  assert.deepEqual(await store.list(), original);
  const completed = { ...turnEnded("a1", "claude", { kind: "completed" }, []), turnId };
  await resumer.onTurnEnded(completed, api);
  assert.deepEqual(await store.list(), original);
  assert.equal(notices.length, 1);

  const next = turnId + "1";
  await resumer.onTurnStarted("a1", next, api);
  tail.push({ type: "assistant_message", text: "Done." });
  await resumer.onTurnEnded({ ...completed, turnId: next }, api);
  assert.deepEqual(await store.list(), []);
  assert.equal(notices.at(-1)?.data.status, "canceled");
});

test("a newer user message still cancels a Claude reservation on autonomous start", async () => {
  const agents = new Map<string, Partial<PaseoAgent>>([["a1", { provider: "claude" }]]);
  const { api, notices, readSubscription } = fakePaseo(agents);
  const resumer = createResumer({ store, now: () => clock, readSubscription });
  await resumer.attach(api);
  await resumer.onTurnEnded(
    turnEnded("a1", "claude", failed("You've hit your 5-hour limit · resets 9:20pm (UTC)")),
    api,
  );
  agents.set("a1", { provider: "claude", lastUserMessageAt: clock.toISOString() });
  await resumer.onTurnStarted("a1", "autonomous-turn-2", api);
  assert.deepEqual(await store.list(), []);
  assert.equal(notices.at(-1)?.data.status, "canceled");
});
