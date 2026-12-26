import { strict as assert } from "node:assert";
import { test } from "node:test";
import { evaluateAutoSwitch, parseAgentListActive } from "../src/core/switcher";
import { defaults } from "../src/shared/settings";
import { account, at, now } from "./fixtures";

test("switch requires opt-in and threshold or idle session", () => {
  const accounts = [
    account({ accountId: "current", isActiveInOrca: true }),
    account({ accountId: "best", fiveHourResetsAt: at(20) }),
  ];
  const input = { provider: "claude", accounts, settings: defaults, now, providerActive: true };
  assert.equal(evaluateAutoSwitch(input).reason, "disabled");
  const enabled = { ...input, settings: { ...defaults, autoSwitchEnabled: true } };
  assert.equal(evaluateAutoSwitch(enabled).reason, "session_active");
  assert.equal(
    evaluateAutoSwitch({ ...enabled, providerActive: false }).reason,
    "idle_better_tier",
  );
  assert.equal(
    evaluateAutoSwitch({
      ...enabled,
      accounts: [{ ...accounts[0], fiveHourUsedPercent: 95 }, accounts[1]],
    }).reason,
    "active_threshold_reached",
  );
});
test("agent parsing fails closed", () => {
  assert.equal(
    parseAgentListActive(
      '{"result":{"agents":[{"agent":"claude","state":"working"}],"truncated":false}}',
      "claude",
    ),
    true,
  );
  assert.equal(parseAgentListActive('{"result":{"agents":[],"truncated":true}}', "claude"), null);
  assert.equal(parseAgentListActive("bad", "claude"), null);
  for (const response of [
    { ok: false, result: { agents: [] } },
    { result: { agents: [], truncated: "true" } },
    { result: { agents: [{ agent: "", state: "working" }] } },
  ]) {
    assert.equal(parseAgentListActive(JSON.stringify(response), "antigravity"), null);
  }
});

test("automatic switching uses a low-quota fallback when no healthier account exists", () => {
  const current = account({
    accountId: "current",
    isActiveInOrca: true,
    fiveHourUsedPercent: 99,
    fiveHourRemainingPercent: 1,
  });
  const low = account({
    accountId: "low",
    isShared: true,
    fiveHourUsedPercent: 95,
    fiveHourRemainingPercent: 5,
  });
  const healthy = account({ accountId: "healthy" });
  const input = {
    provider: "claude",
    settings: { ...defaults, autoSwitchEnabled: true },
    now,
    providerActive: false,
  };
  assert.equal(evaluateAutoSwitch({ ...input, accounts: [current, low] }).to?.accountId, "low");
  assert.equal(
    evaluateAutoSwitch({ ...input, accounts: [current, low, healthy] }).to?.accountId,
    "healthy",
  );
});

test("automatic switching rejects stale weekly targets when a fresh candidate exists", () => {
  const current = account({
    accountId: "current",
    isActiveInOrca: true,
    fiveHourUsedPercent: 99,
  });
  const stale = account({
    accountId: "stale",
    fiveHourRemainingPercent: 95,
    weeklyReadAt: at(-61),
  });
  const fresh = account({
    accountId: "fresh",
    fiveHourRemainingPercent: 50,
    weeklyReadAt: at(-10),
  });
  const result = evaluateAutoSwitch({
    provider: "claude",
    accounts: [current, stale, fresh],
    settings: { ...defaults, autoSwitchEnabled: true },
    now,
    providerActive: false,
  });
  assert.equal(result.to?.accountId, "fresh");
  assert.equal(result.reason, "active_threshold_reached");
});

test("unknown current account switches to an eligible candidate", () => {
  const result = evaluateAutoSwitch({
    provider: "claude",
    accounts: [account()],
    settings: { ...defaults, autoSwitchEnabled: true },
    now,
    providerActive: false,
  });
  assert.equal(result.shouldSwitch, true);
});

test("unknown sessions fail closed and weekly threshold overrides active session", () => {
  const accounts = [
    account({ accountId: "current", isActiveInOrca: true }),
    account({ accountId: "best", fiveHourResetsAt: at(20) }),
  ];
  const input = {
    provider: "claude",
    accounts,
    settings: { ...defaults, autoSwitchEnabled: true },
    now,
    providerActive: null,
  };
  assert.equal(evaluateAutoSwitch(input).reason, "session_unknown");
  assert.equal(
    evaluateAutoSwitch({
      ...input,
      accounts: [{ ...accounts[0], weeklyUsedPercent: 95 }, accounts[1]],
    }).reason,
    "session_unknown",
  );
  for (const providerActive of [true, false]) {
    assert.equal(
      evaluateAutoSwitch({
        ...input,
        providerActive,
        accounts: [{ ...accounts[0], weeklyUsedPercent: 95 }, accounts[1]],
      }).reason,
      "active_threshold_reached",
    );
  }
  assert.equal(
    evaluateAutoSwitch({ ...input, accounts: [account({ fiveHourUsedPercent: 0 })] }).reason,
    "no_best",
  );
});
test("idle does not justify switching within a tier, and completed sessions are idle", () => {
  const current = account({ accountId: "current", isActiveInOrca: true });
  const preferred = account({ accountId: "other", fiveHourResetsAt: at(90) });
  const settings = { ...defaults, autoSwitchEnabled: true };
  assert.equal(
    evaluateAutoSwitch({
      provider: "claude",
      accounts: [current, preferred],
      settings,
      now,
      providerActive: false,
    }).shouldSwitch,
    false,
  );
  assert.equal(
    parseAgentListActive(
      JSON.stringify({
        result: {
          agents: [
            { agent: "claude", state: "done" },
            { agent: "codex", state: "working" },
          ],
        },
      }),
      "claude",
    ),
    false,
  );
});

test("shared stickiness and personal-to-shared upgrades require idle", () => {
  const shared = account({ accountId: "shared", isShared: true, fiveHourResetsAt: at(40) });
  const currentShared = account({
    accountId: "current",
    isActiveInOrca: true,
    isShared: true,
    fiveHourResetsAt: at(120),
  });
  const input = { provider: "claude", settings: { ...defaults, autoSwitchEnabled: true }, now };
  assert.equal(
    evaluateAutoSwitch({ ...input, accounts: [currentShared, shared], providerActive: false })
      .reason,
    "already_optimal",
  );
  const personal = { ...currentShared, isShared: false };
  assert.equal(
    evaluateAutoSwitch({ ...input, accounts: [personal, shared], providerActive: false }).to
      ?.accountId,
    "shared",
  );
  assert.equal(
    evaluateAutoSwitch({ ...input, accounts: [personal, shared], providerActive: true }).reason,
    "session_active",
  );
  assert.equal(
    evaluateAutoSwitch({ ...input, accounts: [personal, shared], providerActive: null }).reason,
    "session_unknown",
  );
});

test("busy read errors hard switch, while stale current waits for refresh", () => {
  const current = account({ accountId: "current", isActiveInOrca: true });
  const best = account({ accountId: "best", isShared: true });
  const input = {
    provider: "claude",
    settings: { ...defaults, autoSwitchEnabled: true },
    now,
    providerActive: true,
  };
  assert.equal(
    evaluateAutoSwitch({ ...input, accounts: [{ ...current, readError: "timeout" }, best] }).reason,
    "active_threshold_reached",
  );
  assert.equal(
    evaluateAutoSwitch({ ...input, accounts: [{ ...current, fiveHourResetsAt: at(0) }, best] })
      .shouldSwitch,
    false,
  );
});

test("automatic switching projects the configured Antigravity model pool", () => {
  const pool = {
    poolId: "gemini",
    label: "Gemini",
    models: ["gemini-pro"],
    fiveHourRemainingPercent: 0,
    fiveHourResetsAt: null,
    weeklyRemainingPercent: 80,
    weeklyResetsAt: null,
  };
  const current = account({
    accountId: "current",
    provider: "antigravity",
    isActiveInOrca: true,
    modelPools: [pool],
  });
  const other = account({ accountId: "other", provider: "antigravity" });
  const result = evaluateAutoSwitch({
    provider: "antigravity",
    accounts: [current, other],
    settings: {
      ...defaults,
      autoSwitchEnabled: true,
      providerModels: { antigravity: "gemini-pro" },
    },
    now,
    providerActive: true,
  });
  assert.equal(result.to?.accountId, "other");
  assert.equal(result.reason, "active_threshold_reached");
});
