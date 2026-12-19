import assert from "node:assert/strict";
import test from "node:test";
import {
  parseAntigravityUsageJson,
  readAntigravityQuota,
  verifyActiveAntigravityIdentity,
} from "../src/providers/antigravity";

const NOW_MS = Date.parse("2026-12-19T02:38:00Z");
const NOW_S = Math.floor(NOW_MS / 1000);

function makeOrcaList(overrides: Record<string, unknown> = {}): string {
  const baseAntigravity = {
    accounts: [
      { id: "acc-1", email: "user@example.com", subject: "sub-1", authMethod: "consumer" },
      { id: "acc-2", email: "other@example.com", subject: "sub-2", authMethod: "consumer" },
    ],
    activeAccountId: "acc-1",
    selectedAccountId: "acc-1",
    chatUsesAgy: true,
    chatAgySignedOut: false,
    currentAccount: {
      email: "user@example.com",
      subject: "sub-1",
      authMethod: "consumer",
      identityKnown: true,
    },
    ...(overrides.antigravity as Record<string, unknown> | undefined),
  };
  return JSON.stringify({
    ok: true,
    result: {
      antigravity: baseAntigravity,
      rateLimits: {
        antigravity: {
          usageMetadata: {
            readingAccount: {
              accountId: "acc-1",
              runtime: "host",
              ...(overrides.readingAccount as Record<string, unknown> | undefined),
            },
          },
        },
      },
    },
  });
}

test("parseAntigravityUsageJson parses native 1.6.1 groups and preserves distinct pools", () => {
  const raw = JSON.stringify({
    status: "SUCCESS",
    response: "",
    num_turns: 0,
    usage: { total_tokens: 0 },
    command: {
      name: "usage",
      data: {
        groups: [
          {
            name: "Gemini Models",
            buckets: [
              {
                id: "gemini-weekly",
                window: "weekly",
                remaining_fraction: 0.5503097772598267,
                reset_time: "2026-12-21T15:54:09Z",
              },
              {
                id: "gemini-5h",
                window: "5h",
                remaining_fraction: 0.8902993202209473,
                reset_time: "2026-12-19T06:19:16Z",
              },
            ],
          },
          {
            name: "Claude and GPT models",
            buckets: [
              { id: "3p-weekly", window: "weekly", remaining_fraction: 1 },
              { id: "3p-5h", window: "5h", remaining_fraction: 1 },
            ],
          },
        ],
      },
    },
  });

  const parsed = parseAntigravityUsageJson(raw, NOW_MS);
  assert.deepEqual(parsed, {
    "gemini-weekly": [NOW_S, 44.97, Math.floor(Date.parse("2026-12-21T15:54:09Z") / 1000)],
    "gemini-5h": [NOW_S, 10.97, Math.floor(Date.parse("2026-12-19T06:19:16Z") / 1000)],
    "3p-weekly": [NOW_S, 0, null],
    "3p-5h": [NOW_S, 0, null],
  });
});

test("parseAntigravityUsageJson falls back to compatibility /usage TSV response", () => {
  const raw = JSON.stringify({
    status: "SUCCESS",
    response: [
      "Gemini Models\tWeekly Limit Remaining\t55%\t2026-12-21T15:54:09Z",
      "Gemini Models\tFive Hour Limit Remaining\t89%\t2026-12-19T06:19:16Z",
      "Claude and GPT models\tWeekly Limit Remaining\t100%\t",
      "Claude and GPT models\tFive Hour Limit Remaining\t40%\t",
    ].join("\n"),
    command: { name: "usage" },
  });

  assert.deepEqual(parseAntigravityUsageJson(raw, NOW_MS), {
    "gemini-weekly": [NOW_S, 45, Math.floor(Date.parse("2026-12-21T15:54:09Z") / 1000)],
    "gemini-5h": [NOW_S, 11, Math.floor(Date.parse("2026-12-19T06:19:16Z") / 1000)],
    "3p-weekly": [NOW_S, 0, null],
    "3p-5h": [NOW_S, 60, null],
  });
});

test("parseAntigravityUsageJson rejects errors, non-usage commands, and invalid buckets", () => {
  assert.equal(parseAntigravityUsageJson("not json", NOW_MS), null);
  assert.equal(parseAntigravityUsageJson(JSON.stringify({ status: "ERROR" }), NOW_MS), null);
  assert.equal(
    parseAntigravityUsageJson(
      JSON.stringify({ status: "SUCCESS", command: { name: "models" } }),
      NOW_MS,
    ),
    null,
  );
  assert.equal(
    parseAntigravityUsageJson(
      JSON.stringify({
        status: "SUCCESS",
        command: {
          name: "usage",
          data: {
            groups: [
              {
                name: "Gemini Models",
                buckets: [
                  { id: "gemini-5h", window: "5h", remaining_fraction: 1.5 },
                  {
                    id: "gemini-weekly",
                    window: "weekly",
                    remaining_fraction: 0.5,
                    reset_time: "not-a-date",
                  },
                ],
              },
            ],
          },
        },
      }),
      NOW_MS,
    ),
    null,
  );
});

test("verifyActiveAntigravityIdentity enforces Orca active and currentAccount match", () => {
  const account = { accountId: "acc-1", email: "user@example.com", isActiveInOrca: true };
  assert.equal(verifyActiveAntigravityIdentity(makeOrcaList(), account), true);
  assert.equal(
    verifyActiveAntigravityIdentity(makeOrcaList(), { ...account, email: "USER@EXAMPLE.COM" }),
    true,
  );
  assert.equal(
    verifyActiveAntigravityIdentity(makeOrcaList(), { ...account, isActiveInOrca: false }),
    false,
  );
  assert.equal(
    verifyActiveAntigravityIdentity(makeOrcaList(), { ...account, email: "other@example.com" }),
    false,
  );
  assert.equal(
    verifyActiveAntigravityIdentity(
      makeOrcaList({ antigravity: { selectedAccountId: "acc-2" } }),
      account,
    ),
    false,
  );
  assert.equal(
    verifyActiveAntigravityIdentity(makeOrcaList({ antigravity: { chatUsesAgy: false } }), account),
    false,
  );
  assert.equal(
    verifyActiveAntigravityIdentity(
      makeOrcaList({ antigravity: { chatAgySignedOut: true } }),
      account,
    ),
    false,
  );
  assert.equal(
    verifyActiveAntigravityIdentity(
      makeOrcaList({
        antigravity: {
          currentAccount: { email: "user@example.com", subject: "sub-1", identityKnown: false },
        },
      }),
      account,
    ),
    false,
  );
  assert.equal(
    verifyActiveAntigravityIdentity(
      makeOrcaList({
        antigravity: {
          currentAccount: { email: "user@example.com", subject: "sub-other", identityKnown: true },
        },
      }),
      account,
    ),
    false,
  );
  assert.equal(
    verifyActiveAntigravityIdentity(makeOrcaList({ readingAccount: { runtime: "wsl" } }), account),
    false,
  );
});

test("readAntigravityQuota returns null for inactive or unsafe account without invoking CLI", async () => {
  assert.equal(
    await readAntigravityQuota({
      accountId: "acc-1",
      email: "user@example.com",
      isActiveInOrca: false,
    }),
    null,
  );
  assert.equal(
    await readAntigravityQuota({
      accountId: "../bad",
      email: "user@example.com",
      isActiveInOrca: true,
    }),
    null,
  );
});
