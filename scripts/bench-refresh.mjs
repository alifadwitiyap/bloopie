import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

if (process.argv[2] === "--self-test") {
  const source = readFileSync(new URL("../src/shared/perf.ts", import.meta.url), "utf8");
  const testCode = `${source}
    const start = perfStart();
    perfEnd("worker.readAccounts", start);
    perfEnd("fixture-private@example.invalid", start);
    perfEnd("worker.readAccounts", start, "fixture-private@example.invalid");
  `;
  const { transform } = await import("esbuild");
  const { code } = await transform(testCode, { loader: "ts", format: "esm" });
  function lines(flag) {
    return execFileSync(process.execPath, ["--input-type=module", "-e", code], {
      encoding: "utf8",
      env: { ...process.env, BLOOPIE_PERF_LOG: flag },
    }).trim();
  }
  assert.equal(lines("0"), "");
  const [prefix, json] = lines("1").split(/ (?=\{)/);
  assert.equal(prefix, "BLOOPIE_PERF");
  const fields = JSON.parse(json);
  assert.deepEqual(Object.keys(fields).sort(), ["durationMs", "metric", "outcome"]);
  assert.equal(fields.metric, "worker.readAccounts");
  assert.equal(fields.outcome, "ok");
  assert.ok(Number.isFinite(fields.durationMs) && fields.durationMs >= 0);
  console.log("Performance logger self-test passed.");
  process.exit(0);
}

const providers = ["claude", "codex", "antigravity"];
const codexIds = ["fixture-idle-a", "fixture-idle-b", "fixture-active"];
const freshQuota = new Map([
  ["fixture-active", 73],
  ["fixture-idle-a", 74],
  ["fixture-idle-b", 75],
  ["fixture-agy", 65],
]);
const probeMetrics = new Set([...codexIds.map((id) => `quota.codex:${id}`), "quota.antigravity"]);
const cacheGateMs = 300;
const browserDiagnostic = process.env.BLOOPIE_BENCH_BROWSER_DIAGNOSTIC;
const operation = process.argv[2] ?? "--fixture";
const runs = Number(process.argv[3] ?? 5);
const sourceMode = process.argv[4];
assert.ok(
  ["--fixture", "--real", "--browser"].includes(operation) &&
    runs >= 3 &&
    runs <= 20 &&
    Number.isInteger(runs) &&
    [undefined, "--baseline", "--expect-cache"].includes(sourceMode),
);
assert.equal(process.platform, "win32", "This fixture uses Windows executables.");
process.chdir(fileURLToPath(new URL("..", import.meta.url)));

const root = await mkdtemp(join(tmpdir(), "bloopie-bench-"));
const sourceRoot = process.cwd();
const rows = new Map();
let phase = "";
const pendingCalls = new Set();
let refresh;
function record(metric, durationMs, outcome = "ok", samplePhase = phase) {
  const key = [samplePhase, metric, outcome].filter(Boolean).join("/");
  if (!rows.has(key)) rows.set(key, []);
  rows.get(key).push(durationMs);
}

// Instrument only the temporary bundle. In-process cache and deduplication still run normally.
async function buildWorker() {
  const targets = {
    "main.ts": {
      readAccounts: '"worker.readAccounts"',
      refreshPanel: '"worker.refreshPanel"',
      refreshAll: '"worker.refreshAll"',
    },
    "orca-cli.ts": {
      resolveCliInvocation: '"cli.resolveInvocation:" + args[0]',
      fetchOrcaAccountList: '"cli.fetchAccountList"',
      listAvailableModels: '"cli.models." + id',
    },
    "codex-quota.ts": {
      readCodexQuota: `"quota.codex:" + (${JSON.stringify(codexIds)}.includes(args[0].accountId) ? args[0].accountId : "other")`,
    },
    "antigravity.ts": { readAntigravityQuota: '"quota.antigravity"' },
  };
  if (operation === "--real") targets["codex-quota.ts"] = {};
  const outfile = join(root, "worker.mjs");
  await build({
    absWorkingDir: process.cwd(),
    stdin: {
      contents: [
        'export { default as activate, deactivate } from "./src/main";',
        'export { fetchOrcaAccountList, resolveCliInvocation } from "./src/providers/orca-cli";',
        'export { antigravity } from "./src/providers/antigravity";',
        'export { claude } from "./src/providers/claude";',
        'export { codex } from "./src/providers/codex";',
      ].join("\n"),
      resolveDir: process.cwd(),
    },
    outfile,
    bundle: true,
    platform: "node",
    format: "esm",
    tsconfigRaw: {},
    plugins: [
      {
        name: "bench-timers",
        setup(plugin) {
          plugin.onLoad(
            { filter: /(?:main|orca-cli|codex-quota|antigravity)\.ts$/ },
            async ({ path }) => {
              let contents = await readFile(path, "utf8");
              for (const [name, label] of Object.entries(targets[basename(path)])) {
                const declaration = new RegExp(`(export )?(async )?function ${name}(?=[(<])`);
                // shortcut: declaration wrappers depend on names, update targets if the implementation moves.
                assert.match(contents, declaration, `Benchmark target moved: ${name}`);
                contents = contents.replace(
                  declaration,
                  (_, exported = "", asyncKeyword = "") =>
                    `${exported}function ${name}(...args) {
                return globalThis.bloopieBench(${label}, () => bench_${name}(...args));
              }
              ${asyncKeyword}function bench_${name}`,
                );
              }
              return { contents, loader: "ts", resolveDir: dirname(path) };
            },
          );
        },
      },
    ],
  });
  globalThis.bloopieBench = (metric, run) => {
    const start = performance.now();
    const samplePhase = phase;
    const probe = refresh && metric.startsWith("quota.") ? refresh : undefined;
    if (probe) {
      probe.firstProbe ??= start;
      probe.started.push(metric);
    }
    const pending = run();
    pendingCalls.add(pending);
    void pending.then(
      (result) => {
        const missing =
          result == null || result.data === null || (Array.isArray(result) && !result.length);
        if (probe && !missing) probe.succeeded.push(metric);
        record(metric, performance.now() - start, missing ? "miss" : "ok", samplePhase);
        pendingCalls.delete(pending);
      },
      () => {
        record(metric, performance.now() - start, "error", samplePhase);
        pendingCalls.delete(pending);
      },
    );
    return pending;
  };
  return (i) => import(`${pathToFileURL(outfile).href}?trial=${i}`);
}

// Native launchers give the production resolver and spawn code executable paths on Windows.
async function prepareFixtures() {
  const compiler = join(process.env.WINDIR, "Microsoft.NET/Framework64/v4.0.30319/csc.exe");
  const launcher = `
    using System;
    using System.Diagnostics;
    using System.IO;
    class Fixture {
      static int Main(string[] args) {
        var provider = Path.GetFileNameWithoutExtension(System.Reflection.Assembly.GetExecutingAssembly().Location);
        var start = new ProcessStartInfo(
          Environment.GetEnvironmentVariable("BENCH_NODE"),
          "\\"" + Environment.GetEnvironmentVariable("BENCH_FIXTURE") + "\\" " + provider + " " + String.Join(" ", args));
        start.UseShellExecute = false;
        using (var child = Process.Start(start)) { child.WaitForExit(); return child.ExitCode; }
      }
    }`;
  const fixture = join(root, "fixture.cjs");
  await writeFile(
    fixture,
    `
    const { basename } = require("node:path");
    const { createInterface } = require("node:readline");
    const [provider, ...args] = process.argv.slice(2);
    const key = args.join(" ");
    const email = (id) => id + "@example.invalid";
    const reset = Math.floor(Date.now() / 1000) + 3600;
    const send = (value) => console.log(JSON.stringify(value));
    if (provider === "orca" && key === "account list --json") {
      const gate = process.env.BENCH_LIST_GATE;
      if (gate) {
        const deadline = performance.now() + 15000;
        const semaphore = new Int32Array(new SharedArrayBuffer(4));
        while (!require("node:fs").existsSync(gate)) {
          if (performance.now() > deadline) process.exit(2);
          Atomics.wait(semaphore, 0, 0, 10);
        }
      }
      const ag = { id: "fixture-agy", email: email("fixture-agy") };
      send({ ok: true, result: {
        codex: { activeAccountId: "fixture-active", accounts: ${JSON.stringify(codexIds)}.map((id) => ({ id, email: email(id) })) },
        claude: { accounts: [] },
        antigravity: { activeAccountId: ag.id, accounts: [ag], currentAccount: { ...ag, identityKnown: true } },
        rateLimits: { codex: {
          updatedAt: Date.now(),
          session: { usedPercent: 41, resetsAt: reset * 1000, windowMinutes: 300 },
          usageMetadata: { readingAccount: { accountId: "fixture-active" } },
        } },
      } });
    } else if (provider === "orca" && /^agent models --agent (claude|codex|antigravity) --json$/.test(key)) {
      send({ ok: true, result: { models: [{ id: provider === "antigravity" ? "gemini" : "fixture-model" }] } });
    } else if (provider === "agy" && key === "usage --json") {
      send({ command: { name: "usage", data: { groups: [{ name: "Gemini", buckets: ["5h", "weekly"].map((window) => ({
        id: "gemini-" + window, remaining_fraction: 0.65, reset_time: new Date(reset * 1000).toISOString(),
      })) }] } } });
    } else if (provider === "codex" && key === "app-server --listen stdio://") {
      const id = basename(require("node:path").dirname(process.env.CODEX_HOME));
      const input = createInterface({ input: process.stdin });
      input.on("line", (line) => {
        const request = JSON.parse(line);
        if (request.id === 1) send({ id: 1, result: {} });
        if (request.id === 2) send({ id: 2, result: { account: { type: "chatgpt", email: email(id) } } });
        if (request.id === 3) {
          const usedPercent = { "fixture-active": 27, "fixture-idle-a": 26, "fixture-idle-b": 25 }[id];
          const window = (windowDurationMins) => ({ usedPercent, windowDurationMins, resetsAt: reset });
          send({ id: 3, result: { rateLimits: { primary: window(300), secondary: window(10080) } } });
          input.close();
          process.stdin.destroy();
        }
      });
    } else {
      process.exitCode = 2;
    }
  `,
  );
  await writeFile(join(root, "Fixture.cs"), launcher);
  for (const cli of ["orca", "codex", "agy", "claude"]) {
    execFileSync(
      compiler,
      ["/nologo", `/out:${join(root, `${cli}.exe`)}`, join(root, "Fixture.cs")],
      { stdio: "ignore" },
    );
  }
  process.env.PATH = root;
  process.env.ORCA_CLI_COMMAND = join(root, "orca.exe");
  process.env.BENCH_NODE = process.execPath;
  process.env.BENCH_FIXTURE = fixture;
}

async function startWorker(worker, i, onPost, seed) {
  process.env.BLOOPIE_STATE_DIR = join(root, `state-${i}`);
  process.env.ORCA_USER_DATA_PATH = join(root, `orca-${i}`);
  for (const id of codexIds) {
    await mkdir(join(process.env.ORCA_USER_DATA_PATH, "codex-accounts", id, "home"), {
      recursive: true,
    });
  }
  let gate;
  if (seed) {
    await mkdir(process.env.BLOOPIE_STATE_DIR);
    await writeFile(join(process.env.BLOOPIE_STATE_DIR, "panel-cache.json"), JSON.stringify(seed));
    gate = join(root, `list-gate-${i}`);
    process.env.BENCH_LIST_GATE = gate;
  }
  const noop = () => ({ dispose() {} });
  let request;
  const activatedAt = performance.now();
  const gateRelease = gate
    ? delay(cacheGateMs).then(async () => {
        await writeFile(gate, "");
        return performance.now();
      })
    : undefined;
  await worker.activate(
    {
      host: { call: async () => ({}) },
      events: { on: noop },
      commands: { register: noop },
      storage: { get: async () => undefined, set: async () => {} },
      settings: {
        get: async () => ({ autoBoopEnabled: false, autoSwitchEnabled: false }),
        onDidChange: noop,
      },
      panels: {
        handle: (_, handler) => {
          request = handler;
          return noop();
        },
        post: (_, state) => onPost(state),
      },
      log: () => {},
    },
    async () => false,
  );
  return { request, activatedAt, gateRelease };
}

async function waitFor(predicate) {
  for (let i = 0; i < 600; i++) {
    if (predicate()) return;
    await delay(25);
  }
  throw new Error("Benchmark observation timed out.");
}

function cleanCache(cache) {
  assert.doesNotMatch(
    JSON.stringify(cache),
    /"(?:profileDir|workspaceAccountId|credentials|authToken|token|activity)"\s*:/,
    "Private fields in a fixture cache",
  );
}

function validateLive(state) {
  assert.deepEqual(
    new Set(state.accounts.map((account) => account.accountId)),
    new Set(freshQuota.keys()),
  );
  assert.ok(!state.accountLoadError);
}

const activeAccount = (state) =>
  state.accounts.find(
    (account) => account.accountId === "fixture-active" && account.isActiveInOrca,
  );

function prepareRefresh(state) {
  validateLive(state);
  assert.ok(
    !state.quotaRefreshing && state.accounts.every((account) => !account.weeklyReadAt),
    "Expected four equivalent due accounts before the manual refresh",
  );
  refresh = {
    startedAt: performance.now(),
    before: new Map(state.accounts.map((a) => [a.accountId, a.weeklyReadAt])),
    started: [],
    succeeded: [],
  };
}

function observeRefresh(state) {
  if (!refresh || refresh.finished) return;
  const newReading = (account) =>
    !!account?.weeklyReadAt &&
    account.weeklyReadAt !== refresh.before.get(account.accountId) &&
    account.weeklyRemainingPercent === freshQuota.get(account.accountId);
  const now = performance.now();
  if (!refresh.active && newReading(activeAccount(state))) {
    record("activeFreshAtPanelPost", now - refresh.startedAt);
    refresh.active = true;
  }
  if (
    refresh.active &&
    !state.quotaRefreshing &&
    state.accounts.length === 4 &&
    state.accounts.every(newReading)
  ) {
    record("fullBatchAtPanelPost", now - refresh.startedAt);
    record("firstProbeToBatchEnd", now - refresh.firstProbe);
    refresh.finished = true;
  }
}

async function assertRefresh() {
  await waitFor(() => refresh.finished && !pendingCalls.size);
  assert.deepEqual(
    refresh.started.sort(),
    [...probeMetrics].sort(),
    "Expected exactly four fresh CLI probes",
  );
  assert.deepEqual(
    refresh.succeeded.sort(),
    [...probeMetrics].sort(),
    "Expected exactly four successful CLI probes",
  );
  refresh = undefined;
}

async function fixtureRun(worker, i, seed) {
  phase = seed ? "startupDiskSeeded" : "startup";
  let firstUsable;
  const { request, activatedAt, gateRelease } = await startWorker(
    worker,
    i,
    (state) => {
      if (state.accounts.length === 4) firstUsable ??= { state, at: performance.now() };
      observeRefresh(state);
    },
    seed,
  );
  const stateStart = performance.now();
  const reply = await request({ type: "state" });
  const stateAt = performance.now();
  assert.ok(!reply.accountLoadError);
  const replyOutcome = reply.accounts.length ? "ok" : "empty";
  record("worker.state", stateAt - stateStart, replyOutcome);
  record("activationToState", stateAt - activatedAt, replyOutcome);
  if (!reply.accounts.length) await waitFor(() => firstUsable);
  const { state, at } = reply.accounts.length ? { state: reply, at: stateAt } : firstUsable;
  validateLive(state);
  record("activationToUsableState", at - activatedAt);
  if (seed) {
    const releasedAt = await gateRelease;
    const hydrated = at < releasedAt;
    assert.equal(activeAccount(state)?.fiveHourRemainingPercent, hydrated ? 88 : 59);
    assert.equal(
      hydrated,
      sourceMode === "--expect-cache",
      "Unexpected disk cache hydration result",
    );
    record("diskQuotaCardState", at - activatedAt, hydrated ? "beforeCli" : "afterCli");
  }
  await waitFor(() => !pendingCalls.size);
  delete process.env.BENCH_LIST_GATE;
  if (seed) {
    const cached = JSON.parse(
      await readFile(join(process.env.BLOOPIE_STATE_DIR, "panel-cache.json"), "utf8"),
    );
    cleanCache(cached);
    return;
  }
  phase = "manualRefresh";
  prepareRefresh(await request({ type: "state" }));
  await request({ type: "refresh", force: true });
  await assertRefresh();
  const { accounts, models, uiViewState } = state;
  const snapshot = {
    version: 1,
    savedAt: Date.now(),
    accounts: accounts.map(({ profileDir, workspaceAccountId, ...account }) =>
      account.accountId === "fixture-active"
        ? {
            ...account,
            fiveHourUsedPercent: 12,
            fiveHourRemainingPercent: 88,
          }
        : account,
    ),
    models,
    uiViewState,
  };
  cleanCache(snapshot);
  return snapshot;
}

async function realRun(worker) {
  phase = "realCold";
  const list = await worker.fetchOrcaAccountList({ forceRefresh: true });
  for (const provider of providers) await worker[provider].listAvailableModels();
  phase = "realWarm";
  if (list.data) await worker.fetchOrcaAccountList();
  for (const provider of providers) await worker[provider].listAvailableModels();
}

async function realResolve(worker) {
  for (const temperature of ["Cold", "Warm"]) {
    phase = `real${temperature}Resolve`;
    for (const command of ["orca", "codex", "claude", "agy"]) {
      await worker.resolveCliInvocation(command);
    }
  }
}

async function preparePanel() {
  await build({
    absWorkingDir: process.cwd(),
    entryPoints: ["src/panel/app.tsx"],
    outfile: join(root, "app.js"),
    bundle: true,
    jsx: "automatic",
    jsxImportSource: "preact",
    format: "esm",
    minify: true,
    tsconfigRaw: {},
    plugins: [
      {
        name: "bench-panel-mount",
        setup(plugin) {
          plugin.onLoad({ filter: /[\\/]panel[\\/]app\.tsx$/ }, async ({ path }) => {
            const contents = await readFile(path, "utf8");
            const mount = "render(<App />, mountNode);";
            assert.ok(contents.includes(mount), "Benchmark panel mount moved");
            return {
              contents: contents.replace(
                mount,
                `globalThis.bloopieMount = performance.now(); ${mount}${
                  browserDiagnostic ? " globalThis.bloopieRenderEnd = performance.now();" : ""
                }`,
              ),
              loader: "tsx",
              resolveDir: dirname(path),
            };
          });
        },
      },
    ],
  });
  execFileSync(
    process.execPath,
    [
      "node_modules/@tailwindcss/cli/dist/index.mjs",
      "-i",
      "src/panel/styles.css",
      "-o",
      join(root, "styles.css"),
      "--minify",
    ],
    { stdio: "ignore" },
  );
}

async function browserRun(worker, i) {
  phase = "browserWorker";
  const populated = Promise.withResolvers();
  const warmStateServed = Promise.withResolvers();
  let workerRequest;
  let stateServed;
  let warmNavigationPending = 0;
  const listeners = new Set();
  const browserScript = `
    const warm = location.pathname === "/warm";
    const diagnostic = ${Boolean(browserDiagnostic)};
    const selector = 'button[aria-labelledby="drone-provider-codex"]';
    let firstMatch;
    let firstLayout;
    let firstLayoutCheckStart;
    let scheduledAt;
    let hiddenCount = Number(document.hidden);
    if (diagnostic) {
      document.addEventListener("visibilitychange", () => { hiddenCount += Number(document.hidden); });
      const observer = new MutationObserver(() => {
        if (!document.querySelector(selector)?.textContent.includes("59%")) return;
        firstMatch = performance.now();
        observer.disconnect();
      });
      observer.observe(document.getElementById("app"), { childList: true, subtree: true, characterData: true });
    }
    let bridgeResponded = false;
    let stateComplete;
    window.orca = { plugin: {
      request: (_, action) => {
        if (action.type === "refresh") {
          return fetch("/refresh", { method: "POST", body: JSON.stringify(action) }).then((r) => r.json());
        }
        stateComplete = fetch("/state" + (warm ? "?warm" : "")).then((r) => r.json()).then((state) => {
          bridgeResponded = true;
          return state;
        });
        return stateComplete;
      },
      on: (_, callback) => {
        const events = new EventSource("/events");
        events.onmessage = (event) => callback(JSON.parse(event.data));
        return { dispose: () => events.close() };
      },
    } };
    function observe(percent, ready) {
      const card = document.querySelector(selector);
      const layoutCheckStart = diagnostic && percent === "59%" ? performance.now() : 0;
      if (!card?.getClientRects().length || !card.textContent.includes(percent)) {
        requestAnimationFrame(() => observe(percent, ready));
        return;
      }
      if (diagnostic && percent === "59%") {
        firstLayoutCheckStart ??= layoutCheckStart;
        firstLayout ??= performance.now();
        scheduledAt = performance.now();
      }
      requestAnimationFrame(() => {
        if (card.isConnected && card.getClientRects().length && card.textContent.includes(percent)) ready();
        else observe(percent, ready);
      });
    }
    const snapshots = () => Object.keys(localStorage)
      .map((key) => { try { return JSON.parse(localStorage.getItem(key)); } catch { return null; } })
      .filter((entry) => entry?.version === 1 && Array.isArray(entry.accounts));
    const report = (kind, began) => fetch("/render", { method: "POST", body: JSON.stringify({
      kind, duration: performance.now() - began, bridgeResponded,
      snapshots: kind === "fresh" ? [] : snapshots(),
      firstContentfulPaintFromMountMs: diagnostic && kind === "fresh"
        ? performance.getEntriesByName("first-contentful-paint", "paint")[0]?.startTime - globalThis.bloopieMount
        : undefined,
      diagnostic: diagnostic && kind !== "fresh" ? {
        mountFromNavigationMs: began,
        stylesheetReadyFromNavigationMs: performance.getEntriesByName(new URL("/styles.css", location.href).href)[0]?.responseEnd,
        scriptReadyFromNavigationMs: performance.getEntriesByName(new URL("/app.js", location.href).href)[0]?.responseEnd,
        renderReturnMs: globalThis.bloopieRenderEnd - began,
        firstDomMatchMs: firstMatch - began,
        firstLayoutMatchMs: firstLayout - began,
        firstLayoutCheckStartMs: firstLayoutCheckStart - began,
        confirmingFrameWaitMs: performance.now() - scheduledAt,
        hiddenCount,
      } : undefined,
    }) });
    observe("59%", async () => {
      await report(warm ? "warm" : "cold", globalThis.bloopieMount);
      if (!warm) {
        if (${browserDiagnostic === "settled"}) await new Promise((resolve) => setTimeout(resolve, 250));
        location.replace("/warm");
        return;
      }
      await stateComplete;
      const refreshButton = document.querySelector('[aria-label="Refresh quotas"]');
      const clicked = performance.now();
      refreshButton.click();
      observe("73%", () => report("fresh", clicked));
    });
  `;
  const html = (await readFile("src/panel/index.html", "utf8")).replace(
    '<script type="module"',
    `<script>${browserScript}</script><script type="module"`,
  );
  let rendered = 0;
  let failure;
  async function jsonBody(request) {
    let body = "";
    for await (const chunk of request) body += chunk;
    return JSON.parse(body);
  }
  const server = createServer(async (request, response) => {
    try {
      const url = new URL(request.url, "http://localhost");
      if (url.pathname === "/events") {
        response.writeHead(200, { "Content-Type": "text/event-stream" });
        response.write(": connected\n\n");
        listeners.add(response);
        response.on("close", () => listeners.delete(response));
      } else if (url.pathname === "/refresh") {
        assert.equal(rendered, 2, "Unexpected passive refresh before click");
        const action = await jsonBody(request);
        assert.equal(action.type, "refresh");
        phase = "browserManualWorker";
        prepareRefresh(stateServed);
        const state = await (await workerRequest).request(action);
        response.setHeader("Content-Type", "application/json");
        response.end(JSON.stringify(state));
      } else if (url.pathname === "/state") {
        if (url.searchParams.has("warm")) await delay(cacheGateMs);
        const reply = await (await workerRequest).request({ type: "state" });
        const state = reply.accounts.length ? reply : await populated.promise;
        validateLive(state);
        // Isolate first render from the separate automatic quota refresh flow.
        const accounts = state.accounts.map((account) => ({
          ...account,
          fetchedAt: new Date().toISOString(),
        }));
        response.setHeader("Content-Type", "application/json");
        stateServed = { ...state, accounts, nextQuotaRefreshAt: Date.now() + 60_000 };
        response.end(JSON.stringify(stateServed));
        if (url.searchParams.has("warm")) warmStateServed.resolve();
      } else if (url.pathname === "/render" && request.method === "POST") {
        const {
          duration,
          kind,
          bridgeResponded,
          snapshots,
          diagnostic,
          firstContentfulPaintFromMountMs,
        } = await jsonBody(request);
        assert.ok(Number.isFinite(duration) && duration > 0);
        for (const snapshot of snapshots) cleanCache(snapshot);
        if (kind === "warm") {
          assert.equal(
            !bridgeResponded,
            sourceMode === "--expect-cache",
            "Unexpected browser cache hydration result",
          );
          if (!bridgeResponded) {
            assert.ok(
              snapshots.some(
                (snapshot) => activeAccount(snapshot)?.fiveHourRemainingPercent === 59,
              ),
            );
          }
        }
        if (kind === ["cold", "warm", "fresh"][rendered]) {
          const previous = phase;
          phase = {
            cold: "browserColdOpen",
            warm:
              browserDiagnostic === "settled" ? "browserSettledWarmReopen" : "browserWarmReopen",
            fresh: "browserManualRefresh",
          }[kind];
          record(
            kind === "fresh" ? "panel.firstVisibleFreshQuota" : "panel.firstVisibleQuota",
            duration,
            kind === "warm" ? (bridgeResponded ? "afterBridge" : "beforeBridge") : "ok",
          );
          if (browserDiagnostic && diagnostic) {
            for (const [metric, elapsed] of Object.entries(diagnostic)) {
              assert.ok(Number.isFinite(elapsed), `Missing browser diagnostic: ${metric}`);
              record(`diagnostic.${metric}`, elapsed);
            }
            if (kind === "warm") {
              record("diagnostic.pendingAtNavigation", warmNavigationPending);
              record("diagnostic.pendingAtReport", pendingCalls.size);
            }
          }
          if (kind === "fresh" && Number.isFinite(firstContentfulPaintFromMountMs)) {
            record(
              "diagnostic.firstContentfulPaintFromMountMs",
              firstContentfulPaintFromMountMs,
              "ok",
              browserDiagnostic === "settled" ? "browserSettledWarmReopen" : "browserWarmReopen",
            );
          }
          phase = previous;
          rendered++;
        }
        // Let independent startup work finish before the measured click, after recording paint.
        if (kind === "warm") {
          await warmStateServed.promise;
          await waitFor(() => !pendingCalls.size);
        }
        response.end();
      } else if (url.pathname === "/app.js" || url.pathname === "/styles.css") {
        response.setHeader(
          "Content-Type",
          url.pathname.endsWith(".js") ? "text/javascript" : "text/css",
        );
        response.end(await readFile(join(root, basename(url.pathname))));
      } else if (/^\/providers\/(antigravity|claude|codex)\.png$/.test(url.pathname)) {
        response.setHeader("Content-Type", "image/png");
        response.end(await readFile(join("src/panel/providers", basename(url.pathname))));
      } else if (url.pathname === "/" || url.pathname === "/warm") {
        if (url.pathname === "/warm") {
          if (browserDiagnostic === "quiet") await waitFor(() => !pendingCalls.size);
          warmNavigationPending = pendingCalls.size;
        }
        workerRequest ??= startWorker(worker, i, (state) => {
          if (state.accounts.length === 4) populated.resolve(state);
          // Send refresh events after the first state snapshot has rendered.
          if (refresh) {
            observeRefresh(state);
            for (const listener of listeners) listener.write(`data: ${JSON.stringify(state)}\n\n`);
          }
        });
        response.setHeader("Content-Type", "text/html");
        response.end(html);
      } else {
        response.writeHead(404).end();
      }
    } catch (error) {
      failure ??= error;
      response.writeHead(500).end();
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const chrome =
    process.env.BLOOPIE_BENCH_CHROME ??
    join(process.env.ProgramFiles, "Google/Chrome/Application/chrome.exe");
  const browser = spawn(
    chrome,
    [
      "--headless=new",
      "--disable-background-networking",
      "--disable-component-update",
      ...(browserDiagnostic === "unthrottled"
        ? [
            "--disable-background-timer-throttling",
            "--disable-renderer-backgrounding",
            "--disable-backgrounding-occluded-windows",
          ]
        : []),
      "--no-first-run",
      "--no-default-browser-check",
      "--window-size=440,850",
      "--remote-debugging-port=0",
      `--user-data-dir=${join(root, `chrome-${i}`)}`,
      `http://127.0.0.1:${server.address().port}/`,
    ],
    { stdio: "ignore", windowsHide: true },
  );
  const closed = once(browser, "close").catch(() => {});
  let launchError = false;
  let benchmarkError;
  browser.on("error", () => {
    launchError = true;
  });
  try {
    await waitFor(() => launchError || failure || rendered === 3);
    assert.ok(!launchError, "Chrome could not be started. Set BLOOPIE_BENCH_CHROME.");
    if (failure) throw failure;
    await assertRefresh();
  } catch (error) {
    benchmarkError = error;
  }
  try {
    if (browser.pid && browser.exitCode === null && browser.signalCode === null) {
      try {
        execFileSync(
          join(process.env.WINDIR, "System32/taskkill.exe"),
          ["/PID", String(browser.pid), "/T", "/F"],
          { stdio: "ignore" },
        );
      } catch (error) {
        if (error.status !== 128) throw error;
        // Windows can report no matching PID before Node delivers the exit event.
        try {
          await waitFor(() => browser.exitCode !== null || browser.signalCode !== null);
        } catch {
          throw error;
        }
      }
    }
    await closed;
  } catch (error) {
    benchmarkError ??= error;
  } finally {
    server.closeAllConnections();
    await new Promise((done) => server.close(done));
  }
  if (benchmarkError) throw benchmarkError;
}

function report() {
  for (const [metric, samples] of [...rows].sort(([a], [b]) => a.localeCompare(b))) {
    const sorted = [...samples].sort((a, b) => a - b);
    const middle = Math.floor(sorted.length / 2);
    const median = sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
    const p95 = sorted[Math.ceil(sorted.length * 0.95) - 1];
    console.log(
      JSON.stringify({
        metric,
        n: samples.length,
        medianMs: +median.toFixed(2),
        p95Ms: +p95.toFixed(2),
        samplesMs: samples,
      }),
    );
  }
}

try {
  if (sourceMode === "--baseline") {
    const checkout = join(root, "baseline");
    const archive = join(root, "baseline.tar");
    await mkdir(checkout);
    execFileSync("git", ["archive", "--format=tar", "-o", archive, "8dbc47e"]);
    execFileSync(join(process.env.WINDIR, "System32/tar.exe"), ["-xf", archive, "-C", checkout]);
    await symlink(join(sourceRoot, "node_modules"), join(checkout, "node_modules"), "junction");
    process.chdir(checkout);
  }
  const load = await buildWorker();
  if (operation !== "--real") await prepareFixtures();
  if (operation === "--browser") await preparePanel();
  for (let i = 0; i < runs; i++) {
    const worker = await load(i);
    try {
      if (operation === "--real") {
        await realResolve(await load(`resolve-${i}`));
        await realRun(worker);
      } else if (operation === "--browser") await browserRun(worker, i);
      else {
        const seed = await fixtureRun(worker, i);
        await worker.deactivate();
        const seededWorker = await load(`seeded-${i}`);
        try {
          await fixtureRun(seededWorker, `seeded-${i}`, seed);
        } finally {
          await seededWorker.deactivate();
        }
      }
    } finally {
      await worker.deactivate();
    }
  }
  report();
} finally {
  process.chdir(sourceRoot);
  await rm(root, { recursive: true, force: true, maxRetries: 5 });
}
