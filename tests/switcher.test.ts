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
});

test("automatic switching skips a Shared target already at the switch threshold", () => {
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
  assert.equal(evaluateAutoSwitch({ ...input, accounts: [current, low] }).shouldSwitch, false);
  assert.equal(
    evaluateAutoSwitch({ ...input, accounts: [current, low, healthy] }).to?.accountId,
    "healthy",
  );
});

test("unknown current account does not auto-switch while idle", () => {
  const result = evaluateAutoSwitch({
    provider: "claude",
    accounts: [account()],
    settings: { ...defaults, autoSwitchEnabled: true },
    now,
    providerActive: false,
  });
  assert.equal(result.shouldSwitch, false);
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
    "active_threshold_reached",
  );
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
