import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import {
  buildCodexProbeEnv,
  extractCodexRateLimitWindows,
  readCodexQuota,
  resolveIsolatedCodexHome,
  verifyAccountReadIdentity,
  verifyRateLimitsIdentity,
} from "../src/providers/codex-quota";

interface MockSpawnResult {
  child: ChildProcess;
  sent: Array<Record<string, unknown>>;
  killed: () => boolean;
  respond: (message: Record<string, unknown>) => void;
  capturedEnv: NodeJS.ProcessEnv;
}

function createMockSpawn(onSend?: (msg: Record<string, unknown>, ctrl: MockSpawnResult) => void) {
  let last: MockSpawnResult | null = null;
  let spawnCount = 0;

  const spawnProcess = (
    _command: string,
    _args: string[],
    options: {
      cwd: string;
      env: NodeJS.ProcessEnv;
      stdio: ["pipe", "pipe", "pipe"];
      windowsHide: true;
    },
  ): ChildProcess => {
    spawnCount += 1;
    const emitter = new EventEmitter() as ChildProcess;
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const sent: Array<Record<string, unknown>> = [];
    let isKilled = false;

    emitter.stdin = stdin;
    emitter.stdout = stdout;
    emitter.stderr = stderr;
    emitter.kill = (() => {
      isKilled = true;
      return true;
    }) as ChildProcess["kill"];
    emitter.unref = (() => emitter) as ChildProcess["unref"];

    const ctrl: MockSpawnResult = {
      child: emitter,
      sent,
      killed: () => isKilled,
      respond: (message) => stdout.write(`${JSON.stringify(message)}\n`),
      capturedEnv: options.env,
    };
    last = ctrl;

    let buf = "";
    stdin.on("data", (chunk: Buffer) => {
      buf += chunk.toString("utf8");
      let idx = buf.indexOf("\n");
      while (idx !== -1) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        idx = buf.indexOf("\n");
        if (!line) continue;
        const msg = JSON.parse(line) as Record<string, unknown>;
        sent.push(msg);
        onSend?.(msg, ctrl);
      }
    });

    return emitter;
  };

  return {
    spawnProcess,
    getSpawnCount: () => spawnCount,
    getLast: () => last,
  };
}

function withTempDirs(
  fn: (dirs: {
    fakeHome: string;
    isolatedProfile: string;
    defaultCodex: string;
  }) => void | Promise<void>,
) {
  const root = mkdtempSync(path.join(os.tmpdir(), "orca-boop-codex-test-"));
  const fakeHome = path.join(root, "home");
  const defaultCodex = path.join(fakeHome, ".codex");
  const isolatedProfile = path.join(root, "isolated-profile");
  mkdirSync(defaultCodex, { recursive: true });
  mkdirSync(isolatedProfile, { recursive: true });
  const done = fn({ fakeHome, isolatedProfile, defaultCodex });
  if (done && typeof (done as Promise<void>).then === "function") {
    return (done as Promise<void>).finally(() => rmSync(root, { recursive: true, force: true }));
  }
  rmSync(root, { recursive: true, force: true });
}

test("resolveIsolatedCodexHome rejects default ~/.codex and invalid paths", () =>
  withTempDirs(({ fakeHome, isolatedProfile, defaultCodex }) => {
    assert.equal(
      resolveIsolatedCodexHome(
        { accountId: "a1", profileDir: defaultCodex },
        { homeDir: fakeHome },
      ),
      null,
    );
    assert.equal(
      resolveIsolatedCodexHome(
        { accountId: "a1", profileDir: "./relative" },
        { homeDir: fakeHome },
      ),
      null,
    );
    assert.equal(
      resolveIsolatedCodexHome(
        { accountId: "a1", profileDir: path.join(fakeHome, "missing") },
        { homeDir: fakeHome },
      ),
      null,
    );
    assert.equal(
      resolveIsolatedCodexHome(
        { accountId: "a1", profileDir: isolatedProfile },
        { homeDir: fakeHome },
      ),
      realpathSync(isolatedProfile),
    );
    const aliasDir = path.join(path.dirname(isolatedProfile), "codex-alias");
    symlinkSync(defaultCodex, aliasDir, process.platform === "win32" ? "junction" : "dir");
    assert.equal(
      resolveIsolatedCodexHome({ accountId: "a1", profileDir: aliasDir }, { homeDir: fakeHome }),
      null,
    );
  }));

test("buildCodexProbeEnv strips auth overrides and sets CODEX_HOME", () => {
  const env = buildCodexProbeEnv(
    "/tmp/profile",
    {
      PATH: "/usr/bin",
      CODEX_HOME: "/tmp/shared",
      OPENAI_API_KEY: "sk-secret",
      openai_base_url: "https://evil.example",
      CODEX_API_KEY: "ck-secret",
      KEEP_ME: "yes",
    },
    "win32",
  );
  assert.equal(env.CODEX_HOME, "/tmp/profile");
  assert.equal(env.KEEP_ME, "yes");
  assert.equal(env.OPENAI_API_KEY, undefined);
  assert.equal(env.openai_base_url, undefined);
  assert.equal(env.CODEX_API_KEY, undefined);
});

test("verifyAccountReadIdentity enforces email/userId and authoritative workspaceAccountId", () => {
  assert.deepEqual(
    verifyAccountReadIdentity(
      { accountId: "orca-1", email: "User@Example.com" },
      { account: { type: "chatgpt", email: "user@example.com" }, userId: "user-abc" },
    ),
    {
      email: "user@example.com",
      userId: "user-abc",
      workspaceAccountId: null,
      workspaceVerified: false,
    },
  );
  assert.equal(
    verifyAccountReadIdentity(
      { accountId: "orca-1", email: "user@example.com" },
      { account: { type: "chatgpt", email: "other@example.com" }, userId: "user-abc" },
    ),
    null,
  );
  assert.equal(
    verifyAccountReadIdentity(
      { accountId: "orca-1", email: "user@example.com" },
      { account: { type: "apiKey" }, userId: "user-abc" },
    ),
    null,
  );
  assert.deepEqual(
    verifyAccountReadIdentity(
      { accountId: "user-abc", email: undefined },
      { account: { type: "chatgpt", email: null }, userId: "user-abc" },
    ),
    {
      email: null,
      userId: "user-abc",
      workspaceAccountId: null,
      workspaceVerified: false,
    },
  );
  assert.equal(
    verifyAccountReadIdentity(
      { accountId: "orca-1", email: undefined },
      { account: { type: "chatgpt", email: "user@example.com" }, userId: "user-abc" },
    ),
    null,
  );
  // Authoritative workspaceAccountId matches workspaceRouting.chatgptAccountId even with generic label "Team".
  const teamInput = {
    accountId: "orca-team-1",
    email: "team@example.com",
    workspaceAccountId: "ws-uuid-1",
  };
  const verifiedTeam = verifyAccountReadIdentity(teamInput, {
    account: { type: "chatgpt", email: "team@example.com", workspaceName: "Actual Team Name" },
    userId: "user-team",
    workspaceRouting: { chatgptAccountId: "ws-uuid-1" },
  });
  assert.deepEqual(verifiedTeam, {
    email: "team@example.com",
    userId: "user-team",
    workspaceAccountId: "ws-uuid-1",
    workspaceVerified: true,
  });
  // Mismatched workspaceRouting.chatgptAccountId fails closed.
  assert.equal(
    verifyAccountReadIdentity(teamInput, {
      account: { type: "chatgpt", email: "team@example.com", workspaceName: "Other Team" },
      userId: "user-team",
      workspaceRouting: { chatgptAccountId: "ws-uuid-other" },
    }),
    null,
  );
  // Mismatched rateLimits.accountId fails closed.
  assert.equal(
    verifyRateLimitsIdentity(teamInput, verifiedTeam, { accountId: "ws-uuid-other" }),
    false,
  );
  assert.equal(verifyRateLimitsIdentity(teamInput, verifiedTeam, { accountId: "ws-uuid-1" }), true);
  // Duplicate-email guard (requireWorkspaceMatch) fails closed without expected or native workspace ID.
  assert.equal(
    verifyAccountReadIdentity(
      { accountId: "orca-dup", email: "dup@example.com", requireWorkspaceMatch: true },
      { account: { type: "chatgpt", email: "dup@example.com" }, userId: "user-dup" },
    ),
    null,
  );
  const dupWithoutRouting = verifyAccountReadIdentity(
    {
      accountId: "orca-dup",
      email: "dup@example.com",
      workspaceAccountId: "ws-dup",
      requireWorkspaceMatch: true,
    },
    { account: { type: "chatgpt", email: "dup@example.com" }, userId: "user-dup" },
  );
  assert.ok(dupWithoutRouting);
  assert.equal(
    verifyRateLimitsIdentity(
      {
        accountId: "orca-dup",
        email: "dup@example.com",
        workspaceAccountId: "ws-dup",
        requireWorkspaceMatch: true,
      },
      dupWithoutRouting,
      {},
    ),
    false,
  );
  assert.equal(
    verifyRateLimitsIdentity(
      {
        accountId: "orca-dup",
        email: "dup@example.com",
        workspaceAccountId: "ws-dup",
        requireWorkspaceMatch: true,
      },
      dupWithoutRouting,
      { accountId: "ws-dup" },
    ),
    true,
  );
});

test("extractCodexRateLimitWindows returns only validated session and weekly tuples", () => {
  const result = extractCodexRateLimitWindows(
    {
      accountId: "acct-backend-id",
      rateLimits: {
        limitId: "other",
        primary: { usedPercent: 99, windowDurationMins: 300, resetsAt: 1700001000 },
      },
      rateLimitsByLimitId: {
        codex: {
          limitId: "codex",
          primary: { usedPercent: 42, windowDurationMins: 300, resetsAt: 1700001234 },
          secondary: { usedPercent: 18, windowDurationMins: 10080, resetsAt: null },
        },
        other: {
          limitId: "other",
          primary: { usedPercent: 80, windowDurationMins: 60, resetsAt: 1700009999 },
        },
      },
    },
    1700000000,
  );

  assert.deepEqual(result, {
    session: [1700000000, 42, 1700001234],
    weekly: [1700000000, 18, null],
  });

  // Unknown duration and invalid percentages are excluded.
  assert.equal(
    extractCodexRateLimitWindows(
      {
        rateLimits: {
          limitId: "codex",
          primary: { usedPercent: 120, windowDurationMins: 300, resetsAt: 1700001234 },
          secondary: { usedPercent: 10, windowDurationMins: 1440, resetsAt: 1700001234 },
        },
      },
      1700000000,
    ),
    null,
  );

  // Non-codex fallback snapshot is rejected.
  assert.equal(
    extractCodexRateLimitWindows(
      {
        rateLimits: {
          limitId: "spark",
          primary: { usedPercent: 10, windowDurationMins: 300, resetsAt: 1700001234 },
        },
      },
      1700000000,
    ),
    null,
  );
});

test("readCodexQuota succeeds with verified identity, isolated env, and cleanup", () =>
  withTempDirs(async ({ fakeHome, isolatedProfile }) => {
    const mock = createMockSpawn((msg, ctrl) => {
      if (msg.id === 1) {
        ctrl.respond({ id: 1, result: { userAgent: "codex/0.179.0" } });
      } else if (msg.id === 2) {
        ctrl.respond({
          id: 2,
          result: {
            account: { type: "chatgpt", email: "alice@example.com", planType: "plus" },
            userId: "user-123",
            requiresOpenaiAuth: true,
          },
        });
      } else if (msg.id === 3) {
        ctrl.respond({
          id: 3,
          result: {
            accountId: "ws-backend-id",
            rateLimitsByLimitId: {
              codex: {
                limitId: "codex",
                primary: { usedPercent: 35, windowDurationMins: 300, resetsAt: 1700005000 },
                secondary: { usedPercent: 60, windowDurationMins: 10080, resetsAt: 1700500000 },
              },
            },
          },
        });
      }
    });

    const reading = await readCodexQuota(
      { accountId: "orca-local-id", email: "Alice@Example.com", profileDir: isolatedProfile },
      {
        homeDir: fakeHome,
        nowMs: 1_700_000_000_000,
        env: { PATH: "/usr/bin", OPENAI_API_KEY: "should-be-stripped" },
        spawnProcess: mock.spawnProcess,
      },
    );

    assert.deepEqual(reading, {
      session: [1700000000, 35, 1700005000],
      weekly: [1700000000, 60, 1700500000],
    });
    const last = mock.getLast();
    assert.ok(last);
    assert.equal(last.killed(), true);
    assert.equal(last.capturedEnv.CODEX_HOME, path.resolve(isolatedProfile));
    assert.equal(last.capturedEnv.OPENAI_API_KEY, undefined);
    assert.deepEqual(
      last.sent.map((m) => m.method),
      ["initialize", "initialized", "account/read", "account/rateLimits/read"],
    );
    assert.deepEqual(last.sent[2].params, { refreshToken: false });
    assert.deepEqual(last.sent[3].params, {
      excludeResetCreditDetails: true,
      supportsLunaReserve: false,
    });
  }));

test("readCodexQuota aborts before rateLimits/read on identity mismatch", () =>
  withTempDirs(async ({ fakeHome, isolatedProfile }) => {
    const mock = createMockSpawn((msg, ctrl) => {
      if (msg.id === 1) {
        ctrl.respond({ id: 1, result: {} });
      } else if (msg.id === 2) {
        ctrl.respond({
          id: 2,
          result: {
            account: { type: "chatgpt", email: "wrong@example.com", planType: "plus" },
            userId: "user-999",
          },
        });
      }
    });

    const reading = await readCodexQuota(
      { accountId: "orca-local-id", email: "alice@example.com", profileDir: isolatedProfile },
      { homeDir: fakeHome, spawnProcess: mock.spawnProcess },
    );

    assert.equal(reading, null);
    const last = mock.getLast();
    assert.ok(last);
    assert.equal(last.killed(), true);
    assert.deepEqual(
      last.sent.map((m) => m.method),
      ["initialize", "initialized", "account/read"],
    );
  }));

test("readCodexQuota aborts on mid-probe account/updated mismatch", () =>
  withTempDirs(async ({ fakeHome, isolatedProfile }) => {
    const mock = createMockSpawn((msg, ctrl) => {
      if (msg.id === 1) {
        ctrl.respond({ id: 1, result: {} });
      } else if (msg.id === 2) {
        ctrl.respond({
          id: 2,
          result: {
            account: { type: "chatgpt", email: "alice@example.com", planType: "plus" },
            userId: "user-123",
          },
        });
      } else if (msg.id === 3) {
        ctrl.respond({
          method: "account/updated",
          params: { account: { type: "chatgpt", email: "bob@example.com" } },
        });
        ctrl.respond({
          id: 3,
          result: {
            rateLimitsByLimitId: {
              codex: {
                limitId: "codex",
                primary: { usedPercent: 10, windowDurationMins: 300, resetsAt: 1700005000 },
              },
            },
          },
        });
      }
    });

    const reading = await readCodexQuota(
      { accountId: "orca-local-id", email: "alice@example.com", profileDir: isolatedProfile },
      { homeDir: fakeHome, spawnProcess: mock.spawnProcess },
    );

    assert.equal(reading, null);
    assert.equal(mock.getLast()?.killed(), true);
  }));

test("readCodexQuota handles codex 0.179.0 account/updated authMode notifications", () =>
  withTempDirs(async ({ fakeHome, isolatedProfile }) => {
    const mock = createMockSpawn((msg, ctrl) => {
      if (msg.id === 1) {
        ctrl.respond({ id: 1, result: {} });
      } else if (msg.id === 2) {
        ctrl.respond({
          id: 2,
          result: {
            account: { type: "chatgpt", email: "alice@example.com", planType: "team" },
            userId: "user-123",
            workspaceRouting: { chatgptAccountId: "ws-1" },
          },
        });
      } else if (msg.id === 3) {
        ctrl.respond({
          method: "account/updated",
          params: { authMode: "chatgpt", planType: "team", reason: "refresh" },
        });
        ctrl.respond({
          id: 3,
          result: {
            accountId: "ws-1",
            rateLimitsByLimitId: {
              codex: {
                limitId: "codex",
                primary: { usedPercent: 12, windowDurationMins: 300, resetsAt: 1700005000 },
                secondary: { usedPercent: 40, windowDurationMins: 10080, resetsAt: 1700500000 },
              },
            },
          },
        });
      }
    });

    const reading = await readCodexQuota(
      {
        accountId: "orca-team",
        email: "alice@example.com",
        profileDir: isolatedProfile,
        workspaceAccountId: "ws-1",
        requireWorkspaceMatch: true,
      },
      { homeDir: fakeHome, nowMs: 1_700_000_000_000, spawnProcess: mock.spawnProcess },
    );

    assert.deepEqual(reading, {
      session: [1700000000, 12, 1700005000],
      weekly: [1700000000, 40, 1700500000],
    });
  }));

test("readCodexQuota enforces timeout and never spawns for default ~/.codex", () =>
  withTempDirs(async ({ fakeHome, isolatedProfile, defaultCodex }) => {
    const mock = createMockSpawn();

    const defaultResult = await readCodexQuota(
      { accountId: "orca-local-id", email: "alice@example.com", profileDir: defaultCodex },
      { homeDir: fakeHome, spawnProcess: mock.spawnProcess },
    );
    assert.equal(defaultResult, null);
    assert.equal(mock.getSpawnCount(), 0);

    const timedOut = await readCodexQuota(
      { accountId: "orca-local-id", email: "alice@example.com", profileDir: isolatedProfile },
      { homeDir: fakeHome, timeoutMs: 40, spawnProcess: mock.spawnProcess },
    );
    assert.equal(timedOut, null);
    assert.equal(mock.getSpawnCount(), 1);
    assert.equal(mock.getLast()?.killed(), true);
    // Late errors after cleanup must remain handled without throwing.
    const last = mock.getLast();
    assert.ok(last);
    assert.doesNotThrow(() => {
      last.child.emit("error", new Error("late child error"));
      last.child.stdin?.emit("error", new Error("late stdin error"));
      last.child.stdout?.emit("error", new Error("late stdout error"));
      last.child.stderr?.emit("error", new Error("late stderr error"));
    });
  }));
