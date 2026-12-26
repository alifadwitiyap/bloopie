import assert from "node:assert/strict";
import childProcess, { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as delay, setImmediate as immediate } from "node:timers/promises";
import type { OrcaWorkerApi } from "orca/worker";
import { defaultPersistedState, type PersistedState } from "../src/core/state";
import { isSensitiveFailure, StealthRefreshCoordinator } from "../src/core/stealth-refresh";
import activate, { deactivate } from "../src/main";
import { invalidateAccountListCache } from "../src/providers/orca-accounts";
import type { UsageReadingsFile } from "../src/providers/quota-store";
import type { Action, PanelState } from "../src/shared/protocol";
import { defaults, parseSettings, type Settings } from "../src/shared/settings";
import { account } from "./fixtures";

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const START = new Date(2026, 0, 15, 12).getTime();
const launchProcess = execFile;
const realDelay = delay;
const SWEEP = { type: "refreshAllAntigravity" } as const;
const key = (id: string) => `antigravity:${id}`;
const iso = (at: number) => new Date(at).toISOString();

// Both launchers run this same script. The Windows fixture adapts execFile's .exe
// launch to Node so it needs neither cmd.exe argument quoting nor a native compiler.
const cli = String.raw`
const fs = require("node:fs");
const path = require("node:path");
const [tool, ...args] = process.argv.slice(2);
const root = process.env.BOOP_STEALTH_FIXTURE;
const file = (name) => path.join(root, name);
const read = (name) => JSON.parse(fs.readFileSync(file(name), "utf8"));
const write = (name, value) => fs.writeFileSync(file(name), JSON.stringify(value));
const out = (result) => console.log(JSON.stringify(result));
const config = read("fixture.json");
const active = read("active.json");
const log = (kind, id, failed = false) => {
  const journal = read("state.json").pendingStealthRestore;
  fs.appendFileSync(file("events.jsonl"), JSON.stringify({ kind, id, active, journal, failed, args }) + "\n");
};

async function run() {
  if (tool === "orca" && args.join(" ") === "agent list --json") {
    if (config.agents === "unknown") return console.log("{");
    const agents = config.agents === "busy" ? [{ agent: "antigravity", state: "running" }] : [];
    return out({ ok: true, result: { agents, truncated: config.agents === "truncated" } });
  }
  if (tool === "orca" && args.join(" ") === "account list --json") {
    const email = (id) => id + "@example.test";
    return out({ ok: true, result: { antigravity: {
      accounts: config.ids.map((id) => ({ id, email: email(id) })),
      activeAccountId: active,
      selectedAccountId: active,
      currentAccount: { identityKnown: true, email: email(active) },
    } } });
  }
  if (tool === "orca" && args[0] === "account" && args[1] === "select") {
    if (args[3] !== "antigravity" || !config.ids.includes(args[5])) throw Error("Unexpected selection");
    const id = args[5];
    if (id === config.selectFailure) {
      log("select", id, true);
      if(config.failureMessage)console.error(config.failureMessage);
      if (config.partialSelection) write("active.json", id);
      process.exitCode = 1;
      return;
    }
    if (id === "origin" && config.restoreFailures > 0) {
      log("select", id, true);
      write("fixture.json", { ...config, restoreFailures: config.restoreFailures - 1 });
      process.exitCode = 1;
      return;
    }
    log("select", id);
    write("active.json", id);
    return out({ ok: true });
  }
  if (tool === "orca" && args[0] === "agent" && args[1] === "models") {
    return out({ ok: true, result: { models: [] } });
  }
  if (tool === "agy" && args.join(" ") === "usage --json") {
    log("usage", active, active === config.usageFailure);
    if (active === config.heldAccount) {
      for (let i = 0; i < 600 && !fs.existsSync(file("release")); i++) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      if (!fs.existsSync(file("release"))) {
        log("usage", active, true);
        throw Error("Fixture usage gate was never released");
      }
    }
    if (active === config.usageFailure) {
      if(config.failureMessage)console.error(config.failureMessage);
      process.exitCode = 1;
      return;
    }
    const booped = fs.existsSync(file("booped-" + active));
    const idle = config.idleAccounts.includes(active) && !booped;
    return out({ status: "SUCCESS", command: { name: "usage", data: { groups: [{ name: "Gemini", buckets: [
      { id: "gemini-5h", remaining_fraction: idle ? 1 : booped ? 0.99 : active === "origin" ? config.originRemaining : 0.75,
        reset_time: idle ? null : config.fiveHourReset },
      { id: "gemini-weekly", remaining_fraction: config.lowWeekly === active ? config.weeklyRemaining : 0.90,
        reset_time: config.weeklyReset },
    ] }] } } });
  }
  if (tool === "agy" && args.includes("-p")) {
    log("boop", active);
    write("booped-" + active, true);
    return out({ status: "SUCCESS", response: "ok" });
  }
  throw Error("Unexpected fixture command: " + tool + " " + args.join(" "));
}
run().catch((error) => { console.error(error); process.exitCode = 1; });
`;

type Config = {
  ids: string[];
  agents: "idle" | "busy" | "unknown" | "truncated";
  idleAccounts: string[];
  originRemaining: number;
  fiveHourReset: string;
  weeklyReset: string;
  weeklyRemaining: number;
  heldAccount?: string;
  lowWeekly?: string;
  partialSelection?: boolean;
  selectFailure?: string;
  usageFailure?: string;
  failureMessage?: string;
  restoreFailures?: number;
};

type CliEvent = {
  kind: "select" | "usage" | "boop";
  id: string;
  active: string;
  args: string[];
  journal?: PersistedState["pendingStealthRestore"];
  failed: boolean;
};

async function eventually<T>(description: string, probe: () => Promise<T | undefined>): Promise<T> {
  for (let i = 0; i < 800; i++) {
    const result = await probe();
    if (result !== undefined) return result;
    await realDelay(10);
  }
  throw new Error(`Timed out waiting for ${description}`);
}

async function fixture(
  t: TestContext,
  {
    config: overrides,
    settings,
    persisted = defaultPersistedState(),
    active = "origin",
    cachedRemaining = 70,
    cacheAge = 0,
  }: {
    config?: Partial<Config>;
    settings?: Partial<Settings>;
    persisted?: PersistedState;
    active?: string;
    cachedRemaining?: number;
    cacheAge?: number;
  } = {},
) {
  const root = await mkdtemp(join(tmpdir(), "boop-stealth-"));
  const orcaRoot = join(root, "orca-data");
  const script = join(root, "cli.cjs");
  const windows = process.platform === "win32";
  const executable = (name: string) => join(root, windows ? `${name}.exe` : name);
  const write = (name: string, value: unknown) =>
    writeFile(join(root, name), JSON.stringify(value));
  const read = async <T>(name: string): Promise<T> =>
    JSON.parse(await readFile(join(root, name), "utf8"));
  const config: Config = {
    // The newer backup comes first in the input, so list order cannot satisfy oldest-first.
    ids: ["origin", "newer", "older"],
    agents: "idle",
    idleAccounts: [],
    originRemaining: 0.9,
    fiveHourReset: iso(START + 5 * 60 * MINUTE),
    weeklyReset: iso(START + 2 * 24 * 60 * MINUTE),
    weeklyRemaining: 0.02,
    ...overrides,
  };
  await mkdir(orcaRoot);
  await mkdir(join(root, "quota"));
  await write("fixture.json", config);
  await write("active.json", active);
  await write("state.json", persisted);
  await writeFile(join(root, "events.jsonl"), "");
  await writeFile(script, cli);
  for (const name of ["orca", "agy"]) {
    const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
    const launcher = `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(script)} ${name} "$@"\n`;
    await writeFile(executable(name), windows ? "" : launcher, { mode: 0o700 });
  }

  const series: UsageReadingsFile["series"] = {};
  for (const id of config.ids) {
    const observedAt = (START - cacheAge - (id === "older" ? 40 : 20) * SECOND) / SECOND;
    const origin = id === "origin";
    const prefix = `local|antigravity|${id}|gemini-`;
    series[`${prefix}5h`] = {
      points: [
        [
          observedAt,
          100 - (origin ? config.originRemaining * 100 : cachedRemaining),
          Date.parse(config.fiveHourReset) / SECOND,
        ],
      ],
    };
    series[`${prefix}weekly`] = {
      points: [[observedAt, 10, Date.parse(config.weeklyReset) / SECOND]],
    };
  }
  await write("quota/antigravity.json", { version: 1, series } satisfies UsageReadingsFile);

  const previousEnv = new Map<string, string | undefined>();
  for (const [name, value] of Object.entries({
    PATH: root,
    BLOOPIE_STATE_DIR: root,
    ORCA_CLI_COMMAND: executable("orca"),
    ORCA_USER_DATA_PATH: orcaRoot,
    BOOP_STEALTH_FIXTURE: root,
  })) {
    previousEnv.set(name, process.env[name]);
    process.env[name] = value;
  }
  invalidateAccountListCache();
  let now = START;
  let idleSamples = 0;
  let pendingSamples = 0;
  t.mock.method(Date, "now", () => now);
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const launch = t.mock.method(
    childProcess,
    "execFile",
    (
      command: string,
      args: string[],
      options: Parameters<typeof execFile>[2],
      callback: (...values: unknown[]) => void,
    ) => {
      const name = basename(command, windows ? ".exe" : "");
      if (command !== executable("orca") && command !== executable("agy")) {
        // Activation checks whether an OS schedule exists. Keep the fixture off the real scheduler.
        assert.ok(["schtasks", "crontab"].includes(name), `Unexpected executable: ${command}`);
        return Reflect.apply(launchProcess, childProcess, [
          process.execPath,
          ["-e", "process.exitCode = 1"],
          options,
          callback,
        ]);
      }
      const sample = args.join(" ") === "agent list --json";
      if (sample) pendingSamples++;
      // Keep both quota observations inside the same second.
      if (name === "agy" && args.includes("-p")) now += 250;
      return Reflect.apply(launchProcess, childProcess, [
        windows ? process.execPath : command,
        windows ? [script, name, ...args] : args,
        options,
        (...values: unknown[]) => {
          callback(...values);
          if (sample) {
            pendingSamples--;
            idleSamples++;
          }
        },
      ]);
    },
  );
  syncBuiltinESMExports();
  t.after(async () => {
    try {
      await writeFile(join(root, "release"), "");
      await deactivate();
    } finally {
      launch.mock.restore();
      t.mock.timers.reset();
      syncBuiltinESMExports();
      for (const [name, value] of previousEnv) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
      invalidateAccountListCache();
      await rm(root, { recursive: true, force: true });
    }
  });

  let request!: (action: Action) => Promise<PanelState>;
  let writes = 0;
  const hostSettings = { pollIntervalMinutes: 60, autoBoopEnabled: false, ...settings };
  const settingWrites: Record<string, unknown> = {};
  const notifications: unknown[] = [];
  const snapshots: PanelState[] = [];
  const logs: string[] = [];
  const noop = () => ({ dispose() {} });
  await activate(
    {
      host: {
        call: async (method: string, payload: unknown) => {
          if (method === "notifications.show") notifications.push(payload);
          return {};
        },
      },
      events: { on: noop },
      commands: { register: noop },
      storage: {
        get: async () => undefined,
        set: async () => {
          writes++;
        },
      },
      settings: {
        get: async () => hostSettings,
        set: async (name: string, value: unknown) => {
          settingWrites[name] = value;
        },
        onDidChange: noop,
      },
      panels: {
        handle: (_: string, fn: typeof request) => {
          request = fn;
          return noop();
        },
        post: (_: string, state: PanelState) => {
          snapshots.push(structuredClone(state));
        },
      },
      log: (message: string) => {
        logs.push(message);
      },
    } as unknown as OrcaWorkerApi,
    undefined,
    { random: () => 0, sleep: async () => {} },
  );
  await request({ type: "state" });
  await eventually(`startup persistence (logs: ${logs.join(", ")})`, async () =>
    writes ? true : undefined,
  );
  await eventually("initial agent-list observation", async () =>
    idleSamples > 0 && pendingSamples === 0 ? true : undefined,
  );

  const events = async (): Promise<CliEvent[]> =>
    (await readFile(join(root, "events.jsonl"), "utf8"))
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line): CliEvent => JSON.parse(line));
  async function step(ms = 5 * SECOND) {
    const previous = idleSamples;
    now += ms;
    t.mock.timers.tick(ms);
    if (ms === 5 * SECOND) {
      await eventually("an agent-list observation", async () =>
        idleSamples > previous && pendingSamples === 0 ? true : undefined,
      );
    }
    await immediate();
  }
  return {
    request,
    notifications,
    snapshots,
    events,
    step,
    settingWrites,
    active: () => read<string>("active.json"),
    state: () => request({ type: "state" }),
    disk: () => read<PersistedState>("state.json"),
    readings: () => read<UsageReadingsFile>("quota/antigravity.json"),
    diskSettings: () => read<Settings>("settings.json"),
    release: () => writeFile(join(root, "release"), ""),
    externalSelect: (id: string) => write("active.json", id),
    configure: async (patch: Partial<Config>) =>
      write("fixture.json", {
        ...(await read<Config>("fixture.json")),
        ...patch,
      }),
    now: () => now,
    jump: (time: number) => {
      now = time;
    },
    async idle(samples = 13) {
      for (let i = 0; i < samples; i++) await step();
    },
  };
}

const selections = (events: CliEvent[]) => events.filter((event) => event.kind === "select");
const targetWork = (events: CliEvent[]) =>
  events
    .filter((event) => event.kind === "select" || event.id !== "origin")
    .map(({ kind, id }) => `${kind}:${id}`);
const row = (state: PanelState, id: string) =>
  state.accounts.find((account) => account.provider === "antigravity" && account.accountId === id);

test("Refresh All requires a continuous minute of confirmed idle and stays quiet on refusal", async (t) => {
  const f = await fixture(t, {
    config: { agents: "busy" },
    settings: { antigravityStealthRefreshEnabled: false },
  });
  for (const agents of ["busy", "unknown", "truncated"] as const) {
    // The first partial idle spell must not carry over through any of these observations.
    await f.configure({ agents: "idle" });
    await f.idle(6);
    await f.configure({ agents });
    await f.step();
    assert.match((await f.request(SWEEP)).stealthRefreshStatus ?? "", /idle/i);
    assert.deepEqual(selections(await f.events()), []);
  }
  await f.configure({ agents: "idle" });
  await f.idle(12);
  await f.step(4 * SECOND);
  assert.match((await f.request(SWEEP)).stealthRefreshStatus ?? "", /idle/i);
  assert.deepEqual(selections(await f.events()), []);
  await f.step(SECOND);
  const finished = await f.request(SWEEP);
  assert.equal(finished.stealthRefreshStatus, undefined);
  assert.deepEqual(targetWork(await f.events()), [
    "select:older",
    "usage:older",
    "select:origin",
    "select:newer",
    "usage:newer",
    "select:origin",
  ]);
  assert.equal(await f.active(), "origin");
  assert.deepEqual(f.notifications, []);
});

test("automatic sweep waits for the configured interval, rotates stale backups and pins the origin", async (t) => {
  const f = await fixture(t, {
    config: { heldAccount: "older" },
    settings: { antigravityStealthRefreshIntervalMinutes: 10 },
    cacheAge: 45 * MINUTE,
  });
  const initial = await f.state();
  assert.equal(row(initial, "older")?.fiveHourRemainingPercent, 70);
  assert.ok(Date.parse(row(initial, "older")?.fiveHourResetsAt ?? "") > f.now());
  assert.ok(Date.parse(row(initial, "older")?.weeklyReadAt ?? "") <= f.now() - 45 * MINUTE);
  f.jump(START + 450 * SECOND - 14 * 5 * SECOND);
  await f.idle(13);
  assert.deepEqual(selections(await f.events()), []);
  await f.step();
  await eventually("held usage on the oldest backup", async () =>
    (await f.events()).find((event) => event.kind === "usage" && event.id === "older"),
  );
  try {
    const [selection] = selections(await f.events());
    assert.equal(selection.id, "older");
    assert.equal(selection.active, "origin");
    assert.deepEqual(selection.journal, {
      provider: "antigravity",
      originAccountId: "origin",
      targetAccountId: "older",
      startedAt: f.now(),
    });
    assert.deepEqual((await f.disk()).pendingStealthRestore, selection.journal);
    assert.equal(await f.active(), "older");
    const frozen = await f.state();
    assert.equal(frozen.stealthRefreshingAccountKey, key("older"));
    assert.deepEqual(
      frozen.accounts
        .filter((account) => account.isActiveInOrca)
        .map((account) => account.accountId),
      ["origin"],
    );
    assert.ok(
      f.snapshots.some((snapshot) => snapshot.stealthRefreshingAccountKey === key("older")),
    );
  } finally {
    await f.release();
  }
  await eventually("completed first sweep", async () =>
    (await f.active()) === "origin" &&
    !(await f.disk()).pendingStealthRestore &&
    !(await f.state()).stealthRefreshingAccountKey
      ? true
      : undefined,
  );
  assert.deepEqual(targetWork(await f.events()), ["select:older", "usage:older", "select:origin"]);
  assert.equal(row(await f.state(), "older")?.fiveHourRemainingPercent, 75);
  assert.deepEqual((await f.readings()).series["local|antigravity|older|gemini-5h"].points[0], [
    f.now() / SECOND,
    25,
    (START + 5 * 60 * MINUTE) / SECOND,
  ]);
  assert.deepEqual((await f.readings()).series["local|antigravity|older|gemini-weekly"].points[0], [
    f.now() / SECOND,
    10,
    (START + 2 * 24 * 60 * MINUTE) / SECOND,
  ]);
  f.jump(f.now() + 450 * SECOND - 13 * 5 * SECOND);
  await f.idle(13);
  await eventually("rotation to the other backup and restoration", async () =>
    selections(await f.events()).length >= 4 &&
    (await f.active()) === "origin" &&
    !(await f.disk()).pendingStealthRestore
      ? true
      : undefined,
  );
  assert.deepEqual(
    selections(await f.events()).map(({ id }) => id),
    ["older", "origin", "newer", "origin"],
  );
  assert.deepEqual(f.notifications, []);
});

for (const scenario of [
  { name: "instant unstarted", mode: "instant", boop: true },
  { name: "rollover ready", mode: "rollover", resetMinutes: 270, boop: true },
  { name: "rollover queued", mode: "rollover", resetMinutes: 300, boop: false },
  { name: "Auto-Boop disabled", mode: "instant", enabled: false, boop: false },
  { name: "excluded", mode: "instant", excluded: true, boop: false },
  { name: "shared", mode: "instant", shared: true, boop: false },
  { name: "minimum weekly quota", mode: "instant", lowWeekly: true, boop: false },
  { name: "weekly pace", mode: "instant", weeklyPace: true, boop: false },
  { name: "outside active hours", mode: "instant", outsideHours: true, boop: false },
  { name: "cooldown", mode: "instant", cooldown: true, boop: false },
] as const) {
  test(`piggyback Boop respects ${scenario.name}`, async (t) => {
    const state = defaultPersistedState();
    if ("excluded" in scenario || "shared" in scenario) {
      state.meta[key("older")] = {
        isShared: "shared" in scenario,
        excludedFromAutoBoop: "excluded" in scenario,
      };
    }
    if ("cooldown" in scenario)
      state.ledger[key("older")] = { lastBoopAt: START, lastCycleKey: "idle" };
    const f = await fixture(t, {
      persisted: state,
      config: {
        ids: ["origin", "older"],
        idleAccounts: ["older"],
        fiveHourReset: iso(START + (scenario.resetMinutes ?? 300) * MINUTE),
        lowWeekly: "lowWeekly" in scenario || "weeklyPace" in scenario ? "older" : undefined,
        ...("weeklyPace" in scenario
          ? {
              weeklyRemaining: 0.1,
              weeklyReset: iso(START + 5 * 24 * 60 * MINUTE),
            }
          : {}),
      },
      settings: {
        antigravityStealthRefreshEnabled: false,
        autoBoopEnabled: !("enabled" in scenario),
        providerStrategies: { antigravity: { mode: scenario.mode, manualGapMinutes: 15 } },
        ...("outsideHours" in scenario
          ? { activeHoursStart: "04:00", activeHoursEnd: "05:00" }
          : {}),
      },
    });
    await f.idle();
    const beforeBoop = f.now();
    const final = await f.request(SWEEP);
    const events = await f.events();
    assert.deepEqual(
      targetWork(events),
      scenario.boop
        ? ["select:older", "usage:older", "boop:older", "usage:older", "select:origin"]
        : ["select:older", "usage:older", "select:origin"],
    );
    assert.equal(await f.active(), "origin");
    assert.equal((await f.disk()).pendingStealthRestore, undefined);
    if (scenario.boop) {
      const sent = events.find(({ kind }) => kind === "boop");
      assert.deepEqual(sent?.args.slice(-2), ["-p", defaults.boopPrompt]);
      assert.ok(((await f.disk()).ledger[key("older")]?.lastBoopAt ?? 0) >= beforeBoop);
      assert.equal(
        (await f.readings()).series["local|antigravity|older|gemini-5h"].points[0][1],
        1,
      );
      assert.equal(row(final, "older")?.fiveHourRemainingPercent, 99);
    } else {
      assert.equal(
        (await f.disk()).ledger[key("older")]?.lastBoopAt,
        state.ledger[key("older")]?.lastBoopAt,
      );
      assert.equal(row(final, "older")?.fiveHourRemainingPercent, 100);
    }
    assert.deepEqual(f.notifications, []);
  });
}

for (const active of ["older", "newer"] as const) {
  test(`startup recovery with Orca on ${active}`, async (t) => {
    const state = defaultPersistedState();
    const journal = {
      provider: "antigravity" as const,
      originAccountId: "origin",
      targetAccountId: "older",
      startedAt: START - SECOND,
    };
    state.pendingStealthRestore = journal;
    const f = await fixture(t, {
      active,
      persisted: state,
      config: { restoreFailures: 2 },
    });
    const attempts = selections(await f.events());
    if (active === "older") {
      assert.deepEqual(
        attempts.map(({ id, failed }) => [id, failed]),
        [
          ["origin", true],
          ["origin", true],
          ["origin", false],
        ],
      );
      for (const attempt of attempts) assert.deepEqual(attempt.journal, journal);
      assert.equal(await f.active(), "origin");
    } else {
      assert.deepEqual(attempts, []);
      assert.equal(await f.active(), "newer");
    }
    assert.equal((await f.disk()).pendingStealthRestore, undefined);
    assert.deepEqual(f.notifications, []);
  });
}

for (const mutation of ["manual", "external", "agent startup"] as const) {
  test(`a sweep aborts during blocked usage after ${mutation}`, async (t) => {
    const f = await fixture(t, { config: { heldAccount: "older" } });
    await f.idle();
    const sweep = f.request(SWEEP);
    let manual: Promise<PanelState> | undefined;
    try {
      await eventually("usage in flight on older", async () =>
        (await f.events()).find(({ kind, id }) => kind === "usage" && id === "older"),
      );
      if (mutation === "manual") {
        manual = f.request({ type: "switch", key: key("newer") });
        // Let the request enter the worker while the fake CLI cannot return a quota result.
        await immediate();
      } else if (mutation === "external") {
        await f.externalSelect("newer");
        await f.step();
      } else {
        await f.configure({ agents: "busy" });
        await f.step();
      }
      await sweep;
    } finally {
      await f.release();
    }
    await manual;
    const events = await f.events();
    assert.ok(!events.some(({ kind, failed }) => kind === "usage" && failed));
    const ids = selections(events).map(({ id }) => id);
    if (mutation === "manual") {
      // Either restore first, or hand ownership directly to the explicit switch.
      assert.deepEqual(
        ids.filter((id) => id !== "origin"),
        ["older", "newer"],
      );
      assert.equal(ids.at(-1), "newer");
    } else {
      assert.deepEqual(ids, mutation === "external" ? ["older"] : ["older", "origin"]);
    }
    assert.equal(await f.active(), mutation === "agent startup" ? "origin" : "newer");
    assert.equal((await f.disk()).pendingStealthRestore, undefined);
    assert.equal((await f.readings()).series["local|antigravity|older|gemini-5h"].points[0][1], 30);
    assert.equal(row(await f.state(), "older")?.stealthRetryAt, undefined);
    assert.ok(events.every(({ kind }) => kind !== "boop"));
  });
}

test("Auto-Switch sees the refreshed backup only after restoring the origin and clearing the journal", async (t) => {
  const f = await fixture(t, {
    config: { ids: ["origin", "older"], originRemaining: 0.01 },
    cachedRemaining: 0,
  });
  await f.idle();
  await f.request({ type: "settings", patch: { autoSwitchEnabled: true } });
  await f.request(SWEEP);
  const attempts = selections(await f.events());
  assert.deepEqual(
    attempts.map(({ id }) => id),
    ["older", "origin", "older"],
  );
  assert.ok(attempts[0].journal);
  assert.deepEqual(attempts[1].journal, attempts[0].journal);
  assert.equal(attempts[2].active, "origin");
  assert.equal(attempts[2].journal, undefined);
  assert.equal(await f.active(), "older");
});

for (const failure of ["selection", "usage"] as const) {
  test(`${failure} failure restores quietly and backs off for 30 minutes, then two hours`, async (t) => {
    const f = await fixture(t, {
      settings: { antigravityStealthRefreshEnabled: false },
      config:
        failure === "selection"
          ? { selectFailure: "older", partialSelection: true }
          : { usageFailure: "older" },
    });
    await f.idle();
    const first = await f.request(SWEEP);
    const firstRetry = f.now() + 30 * MINUTE;
    assert.equal(row(first, "older")?.stealthRetryAt, firstRetry);
    assert.equal(await f.active(), "origin");
    assert.equal((await f.disk()).pendingStealthRestore, undefined);
    assert.deepEqual(
      selections(await f.events())
        .slice(0, 2)
        .map(({ id }) => id),
      ["older", "origin"],
    );
    const count = async () =>
      selections(await f.events()).filter(({ id }) => id === "older").length;
    assert.equal(await count(), 1);

    f.jump(firstRetry - 13 * 5 * SECOND - SECOND);
    await f.idle();
    await f.request(SWEEP);
    assert.equal(await count(), 1);
    await f.step(SECOND);
    const second = await f.request(SWEEP);
    const secondRetry = f.now() + 120 * MINUTE;
    assert.equal(await count(), 2);
    assert.equal(row(second, "older")?.stealthRetryAt, secondRetry);
    assert.equal(await f.active(), "origin");

    f.jump(secondRetry - 13 * 5 * SECOND - SECOND);
    await f.idle();
    await f.request(SWEEP);
    assert.equal(await count(), 2);
    await f.configure({ usageFailure: undefined, selectFailure: undefined });
    await f.step(SECOND);
    const recovered = await f.request(SWEEP);
    assert.equal(await count(), 3);
    assert.equal(row(recovered, "older")?.stealthRetryAt, undefined);
    assert.equal(await f.active(), "origin");
    assert.deepEqual(f.notifications, []);
  });
}

test("stealth settings validate the manifest defaults and round-trip through the worker", async (t) => {
  const enabled = "antigravityStealthRefreshEnabled";
  const interval = "antigravityStealthRefreshIntervalMinutes";
  assert.equal(parseSettings({})[enabled], true);
  assert.equal(parseSettings({})[interval], 20);
  for (let i = 1; i < 10; i++) assert.equal(parseSettings({ [interval]: i })[interval], 10);
  assert.equal(parseSettings({ [interval]: 120 })[interval], 120);
  for (const value of [-1, 0, 121, 1.5, "5"])
    assert.throws(() => parseSettings({ [interval]: value }), /Invalid setting/);
  assert.throws(() => parseSettings({ [enabled]: "false" }), /Invalid setting/);
  const f = await fixture(t);
  const patch = { [enabled]: false, [interval]: 10 };
  const result = await f.request({ type: "settings", patch });
  assert.equal(result.settings[enabled], false);
  assert.equal(result.settings[interval], 10);
  assert.deepEqual(f.settingWrites, patch);
  const disk = parseSettings(await f.diskSettings());
  assert.equal(disk[enabled], false);
  assert.equal(disk[interval], 10);
  await f.idle(14);
  assert.deepEqual(selections(await f.events()), []);
});

for (const failure of ["selection", "usage"]) {
  test(`${failure} challenge stops the batch after restoring, backs off 2h then 6h`, async (t) => {
    const f = await fixture(t, {
      settings: { antigravityStealthRefreshEnabled: false },
      config:
        failure === "selection"
          ? {
              selectFailure: "older",
              partialSelection: true,
              failureMessage: "429 too many requests",
            }
          : { usageFailure: "older", failureMessage: "Signed out" },
    });
    for (const hours of [2, 6]) {
      await f.idle();
      const state = await f.request(SWEEP);
      const retry = f.now() + hours * 60 * MINUTE;
      assert.equal(row(state, "older")?.stealthRetryAt, retry);
      assert.equal(await f.active(), "origin");
      assert.equal((await f.disk()).pendingStealthRestore, undefined);
      assert.deepEqual(
        selections(await f.events()).map((e) => e.id),
        hours === 2 ? ["older", "origin"] : ["older", "origin", "older", "origin"],
      );
      f.jump(retry);
    }
  });
}
test("recognizes sensitive errors", () => {
  for (const reason of [
    "429",
    "rate limit",
    "too many requests",
    "CAPTCHA",
    "challenge",
    "sign in",
    "signed out",
    "unauthorized",
    "forbidden",
    "expired",
  ])
    assert.ok(isSensitiveFailure(reason), reason);
  assert.equal(isSensitiveFailure("timeout"), false);
});

async function coordinator(random = 0, abort?: "cancel" | "activity") {
  let now = START - MINUTE;
  let selected = "origin";
  let busy = false;
  const state = defaultPersistedState();
  const settings = { ...defaults, autoBoopEnabled: false };
  const accounts = ["origin", "a", "b"].map((accountId) =>
    account({
      provider: "antigravity",
      accountId,
      isActiveInOrca: accountId === "origin",
      weeklyReadAt: iso(START - MINUTE),
      fiveHourResetsAt: iso(START + MINUTE),
      weeklyResetsAt: iso(START + MINUTE),
    }),
  );
  const pauses: number[] = [];
  const c: StealthRefreshCoordinator = new StealthRefreshCoordinator({
    now: () => now,
    random: () => random,
    getState: () => state,
    getSettings: () => settings,
    getAccounts: () => accounts,
    persist: async () => {},
    detectActive: async () => busy,
    getActiveAccountId: async () => selected,
    selectAccount: async (id) => {
      selected = id;
      return { ok: true };
    },
    refreshQuota: async (a) => a,
    sendBoop: async () => assert.fail(),
    sleep: async (ms, signal) => {
      pauses.push(ms);
      if (abort === "cancel") c.cancel();
      if (abort === "activity") {
        busy = true;
        await c.sampleIdle();
      }
      assert.equal(signal.aborted, !!abort);
    },
  });
  for (; now < START; now += 5000) await c.sampleIdle();
  await c.sampleIdle();
  return { c, settings, accounts, pauses };
}

test("jitter endpoints, active hours, manual floor bypass and spacing", async () => {
  for (const random of [0, 1]) {
    const { c, settings, pauses } = await coordinator(random);
    assert.equal(c.nextAutoSweepAt(), START + (random ? 25 : 15) * MINUTE);
    settings.activeHoursStart = "04:00";
    settings.activeHoursEnd = "05:00";
    assert.equal((await c.run("auto")).refreshed, 0);
    assert.equal((await c.run("manual")).refreshed, 2);
    assert.deepEqual(pauses, [random ? 3000 : 1500]);
  }
});
test("manual pause stops on cancellation and activity", async () => {
  for (const reason of ["cancel", "activity"] as const) {
    const { c, pauses } = await coordinator(0.5, reason);
    assert.equal((await c.run("manual")).refreshed, 1);
    assert.deepEqual(pauses, [2250]);
  }
});
test("auto floor, active hours and reset crossings use the last read", async () => {
  for (const field of ["weeklyResetsAt", "fiveHourResetsAt", "weeklyLastResetAt"] as const) {
    const { c, accounts, settings } = await coordinator();
    accounts[1].weeklyReadAt = iso(START - 45 * MINUTE + 1);
    assert.equal((await c.run("auto")).refreshed, 0);
    accounts[1][field] = iso(START);
    settings.activeHoursEnd = "01:00";
    assert.equal((await c.run("auto")).refreshed, 0);
    settings.activeHoursEnd = "23:59";
    assert.equal((await c.run("auto")).refreshed, 1);
    assert.equal((await c.run("auto")).refreshed, 0);
    accounts[2].weeklyReadAt = iso(START - 45 * MINUTE);
    assert.equal((await c.run("auto")).refreshed, 1);
  }
});
