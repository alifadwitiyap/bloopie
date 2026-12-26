import { strict as assert } from "node:assert";
import { test } from "node:test";
import { Fragment, type VNode } from "preact";
import { rankAccounts } from "../src/core/priority";
import { computeProviderHeroes } from "../src/panel/app";
import { DroneView } from "../src/panel/components/DroneView";
import { HeroCard, type HeroEntry, ProviderTabs } from "../src/panel/components/HeroCard";
import { accountKey, type Ranked } from "../src/shared/protocol";
import { defaults } from "../src/shared/settings";
import { account, at, now } from "./fixtures";

type AnyVNode = VNode<Record<string, unknown>>;

const isVNode = (value: unknown): value is AnyVNode =>
  typeof value === "object" && value !== null && "type" in value && "props" in value;

const childrenOf = (node: AnyVNode): unknown[] => {
  const raw = node.props.children;
  return Array.isArray(raw) ? raw : raw == null || typeof raw === "boolean" ? [] : [raw];
};

function resolve(node: unknown): unknown {
  let cur = node;
  for (
    let i = 0;
    i < 20 && isVNode(cur) && typeof cur.type === "function" && cur.type !== Fragment;
    i++
  ) {
    cur = (cur.type as (props: Record<string, unknown>) => unknown)(cur.props);
  }
  return cur;
}

const isHidden = (node: AnyVNode) =>
  node.props["aria-hidden"] === true || node.props["aria-hidden"] === "true";

function findAll(root: unknown, match: (node: AnyVNode) => boolean): AnyVNode[] {
  const out: AnyVNode[] = [];
  const visit = (node: unknown) => {
    if (Array.isArray(node)) {
      for (const item of node) visit(item);
      return;
    }
    if (isVNode(node) && isHidden(node)) return;
    const resolved = resolve(node);
    if (!isVNode(resolved) || isHidden(resolved)) return;
    if (match(resolved)) out.push(resolved);
    for (const child of childrenOf(resolved)) visit(child);
  };
  visit(root);
  return out;
}

function textOf(node: unknown): string {
  if (node == null || typeof node === "boolean") return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(textOf).join(" ").replace(/\s+/g, " ");
  if (isVNode(node) && isHidden(node)) return "";
  const resolved = resolve(node);
  if (!isVNode(resolved) || isHidden(resolved)) return "";
  return childrenOf(resolved).map(textOf).join(" ").replace(/\s+/g, " ");
}

const buttonsIn = (node: unknown) =>
  findAll(node, (n) => n.type === "button" && n.props.type === "button");

const ranked = (patch: Parameters<typeof account>[0]): Ranked =>
  rankAccounts([account(patch)], defaults, now)[0];

const makeHero = (
  provider: string,
  overrides: Partial<Omit<HeroEntry, "provider">> = {},
): HeroEntry => ({
  provider,
  readyCount: 0,
  readyToUseCount: 0,
  sleepyCount: 0,
  ...overrides,
});

const renderCard = (current: HeroEntry, refreshing = false) =>
  HeroCard({
    current,
    now,
    busyAction: null,
    doneAction: null,
    onSwitch: () => {},
    refreshing,
  });

test("only providers with linked accounts get a card and tab", () => {
  const cx = account({
    provider: "codex",
    accountId: "cx-1",
    isActiveInOrca: true,
    fiveHourRemainingPercent: 75,
    weeklyRemainingPercent: 80,
  });

  const linkedWithoutActive = account({
    provider: "antigravity",
    accountId: "ag-1",
    readError: "No fresh quota reading available",
  });
  const { heroes, ranks } = computeProviderHeroes([cx, linkedWithoutActive], defaults, now);
  assert.deepEqual(
    heroes.map((h) => h.provider),
    ["antigravity", "codex"],
  );

  assert.equal(heroes[0].active, undefined);
  assert.equal(heroes[0].king, undefined);
  assert.equal(heroes[1].active?.accountId, "cx-1");
  assert.equal(heroes[1].king?.accountId, "cx-1");
  assert.equal(ranks.get(accountKey(cx)), 1);
  const onProvider = () => {};
  const overview = DroneView({ heroes, now, refreshing: false, onProvider });
  const tabs = ProviderTabs({ heroes, providerFilter: "", onProvider, refreshing: false });
  assert.equal(buttonsIn(overview).length, 2);
  assert.match(textOf(overview), /No active account/);
  assert.deepEqual(
    buttonsIn(tabs).map((node) => node.props["aria-label"] ?? textOf(node)),
    ["All", "Google Antigravity: 0 ready to use", "Codex: 1 ready to use"],
  );
  assert.deepEqual(computeProviderHeroes([], defaults, now).heroes, []);
});

test("computeProviderHeroes counts readyCount (eligible inactive) and sleepyCount (idle inactive)", () => {
  const settings = { ...defaults, recommendationQuotaThresholdPercent: 10 };
  const accounts = [
    account({
      provider: "codex",
      accountId: "active-ready",
      isActiveInOrca: true,
      fiveHourRemainingPercent: 70,
      weeklyRemainingPercent: 80,
      fiveHourResetsAt: at(120),
    }),
    account({
      provider: "codex",
      accountId: "ready-1",
      fiveHourRemainingPercent: 50,
      weeklyRemainingPercent: 80,
      fiveHourResetsAt: at(30),
    }),
    account({
      provider: "codex",
      accountId: "ready-2",
      fiveHourRemainingPercent: 60,
      weeklyRemainingPercent: 90,
      fiveHourResetsAt: at(90),
    }),
    account({
      provider: "codex",
      accountId: "sleepy-inactive",
      fiveHourUsedPercent: 0,
      fiveHourRemainingPercent: 100,
      fiveHourResetsAt: null,
      weeklyRemainingPercent: 80,
    }),
    account({
      provider: "codex",
      accountId: "low-inactive",
      fiveHourRemainingPercent: 10,
      weeklyRemainingPercent: 80,
      fiveHourResetsAt: at(45),
    }),
    account({
      provider: "codex",
      accountId: "expired-inactive",
      fiveHourRemainingPercent: 90,
      weeklyRemainingPercent: 90,
      fiveHourResetsAt: at(-5),
    }),
    account({
      provider: "codex",
      accountId: "error-inactive",
      readError: "timeout",
      fiveHourRemainingPercent: 90,
      weeklyRemainingPercent: 90,
      fiveHourResetsAt: at(20),
    }),
  ];

  const { heroes, ranks } = computeProviderHeroes(accounts, settings, now);
  const codex = heroes[0];
  assert.equal(codex.readyCount, 2);
  assert.equal(codex.sleepyCount, 1);
  assert.equal(codex.active?.accountId, "active-ready");
  assert.equal(codex.king?.accountId, "ready-1");
  assert.equal(codex.next?.accountId, "ready-2");
  assert.equal(ranks.size, 3);

  const {
    heroes: [activeIdle],
    totalIdleCount,
  } = computeProviderHeroes(
    [
      account({
        provider: "claude",
        accountId: "active-idle",
        isActiveInOrca: true,
        fiveHourUsedPercent: 0,
        fiveHourRemainingPercent: 100,
        fiveHourResetsAt: null,
      }),
    ],
    settings,
    now,
  );
  assert.equal(totalIdleCount, 1);
  assert.equal(activeIdle.readyCount, 0);
  assert.equal(activeIdle.sleepyCount, 0);
});

test("weekly unverified stays unverified even with historical percentage", () => {
  const active = account({
    provider: "antigravity",
    accountId: "ag-active",
    label: "Active AG",
    isActiveInOrca: true,
    weeklyRemainingPercent: null,
    weeklyResetsAt: null,
    lastKnownQuota: { weekly: { remainingPercent: 88, updatedAt: at(-60) } },
  });
  const idleHistorical = account({
    provider: "antigravity",
    accountId: "ag-idle",
    label: "Idle AG",
    fiveHourUsedPercent: 0,
    fiveHourRemainingPercent: 100,
    fiveHourResetsAt: null,
    weeklyRemainingPercent: null,
    weeklyResetsAt: null,
    lastKnownQuota: { weekly: { remainingPercent: 77, updatedAt: at(-60) } },
  });

  const { heroes, ranks } = computeProviderHeroes([active, idleHistorical], defaults, now);
  const ag = heroes[0];
  assert.equal(ag.readyCount, 0);
  assert.equal(ag.sleepyCount, 1);
  assert.equal(ag.king?.accountId, "ag-active");
  assert.equal(ag.next?.accountId, "ag-idle");
  assert.equal(ag.next?.status, "idle");
  assert.equal(ag.next?.weeklyRemainingPercent, null);
  assert.equal(ranks.has(accountKey(idleHistorical)), false);

  const droneText = textOf(DroneView({ heroes, now, refreshing: false, onProvider: () => {} }));
  assert.match(droneText, /Weekly unverified/);
  assert.match(droneText, /Manual backup/);
  assert.doesNotMatch(droneText, /88%/);
  assert.doesNotMatch(droneText, /77%/);

  const cardText = textOf(renderCard(ag));
  assert.match(cardText, /Manual backup/);
  assert.match(cardText, /Weekly unverified/);
  assert.doesNotMatch(cardText, /77%/);
});

test("DroneView renders fleet counts and refreshing state and routes native buttons", () => {
  const clicked: string[] = [];
  const heroes: HeroEntry[] = [
    makeHero("antigravity", {
      readyCount: 1,
      readyToUseCount: 0,
      sleepyCount: 0,
      active: ranked({
        provider: "antigravity",
        accountId: "ag-1",
        label: "AG Active",
        isActiveInOrca: true,
        fiveHourRemainingPercent: 40,
      }),
      king: ranked({
        provider: "antigravity",
        accountId: "ag-2",
        label: "AG King",
        fiveHourRemainingPercent: 85,
      }),
    }),
    makeHero("claude", {
      readyCount: 0,
      readyToUseCount: 0,
      sleepyCount: 0,
      active: ranked({
        provider: "claude",
        accountId: "cl-1",
        label: "Claude Active",
        isActiveInOrca: true,
      }),
      king: ranked({
        provider: "claude",
        accountId: "cl-1",
        label: "Claude Active",
        isActiveInOrca: true,
      }),
    }),
  ];

  const tree = DroneView({ heroes, now, refreshing: false, onProvider: (p) => clicked.push(p) });
  const sections = findAll(
    tree,
    (n) => n.type === "section" && n.props["aria-label"] === "Drone View",
  );
  assert.equal(sections.length, 1);

  const buttons = buttonsIn(sections[0]);
  assert.equal(buttons.length, 2);
  for (const button of buttons) {
    assert.equal(typeof button.props.onClick, "function");
    (button.props.onClick as () => void)();
  }
  assert.deepEqual(clicked, ["antigravity", "claude"]);

  const text = textOf(sections[0]);
  assert.match(text, /1 ready · 0 sleepy/);
  assert.match(text, /No backup pick/);

  const refreshingText = textOf(DroneView({ heroes, now, refreshing: true, onProvider: () => {} }));
  assert.match(refreshingText, /Refreshing\.\.\./);
});

test("ProviderTabs keeps All navigable for one provider, hides when empty, and routes callbacks", () => {
  assert.equal(
    ProviderTabs({ heroes: [], providerFilter: "", onProvider: () => {}, refreshing: false }),
    null,
  );

  const singleClicks: string[] = [];
  const singleView = ProviderTabs({
    heroes: [makeHero("antigravity")],
    providerFilter: "antigravity",
    onProvider: (p) => singleClicks.push(p),
    refreshing: false,
  });
  const singleButtons = buttonsIn(singleView);
  assert.equal(singleButtons.length, 2);
  assert.equal(singleButtons[0].props["aria-pressed"], false);
  assert.equal(singleButtons[1].props["aria-pressed"], true);
  (singleButtons[0].props.onClick as () => void)();
  (singleButtons[1].props.onClick as () => void)();
  assert.deepEqual(singleClicks, ["", ""]);

  const heroes = [makeHero("antigravity"), makeHero("codex")];
  const allClicks: string[] = [];
  const allButtons = buttonsIn(
    ProviderTabs({
      heroes,
      providerFilter: "",
      onProvider: (p) => allClicks.push(p),
      refreshing: false,
    }),
  );
  assert.equal(allButtons.length, 3);
  assert.equal(allButtons[0].props["aria-pressed"], true);
  assert.equal(allButtons[1].props["aria-pressed"], false);
  assert.equal(allButtons[2].props["aria-pressed"], false);
  (allButtons[2].props.onClick as () => void)();
  assert.deepEqual(allClicks, ["codex"]);
});

test("HeroCard renders single-provider detail separated from Drone View with no backup and manual backup", () => {
  const codexHero = makeHero("codex", {
    active: ranked({ provider: "codex", accountId: "cx-1", label: "Codex One" }),
    king: ranked({ provider: "codex", accountId: "cx-1", label: "Codex One" }),
  });
  const agHero = makeHero("antigravity", {
    sleepyCount: 1,
    active: ranked({
      provider: "antigravity",
      accountId: "ag-1",
      label: "AG Active",
      isActiveInOrca: true,
    }),
    king: ranked({
      provider: "antigravity",
      accountId: "ag-1",
      label: "AG Active",
      isActiveInOrca: true,
    }),
    next: ranked({
      provider: "antigravity",
      accountId: "ag-idle-verified",
      label: "AG Idle Verified",
      fiveHourUsedPercent: 0,
      fiveHourRemainingPercent: 100,
      fiveHourResetsAt: null,
      weeklyRemainingPercent: 55,
    }),
  });

  const codexDetail = renderCard(codexHero);
  assert.equal(findAll(codexDetail, (n) => n.type === "h2").length, 1);
  assert.match(textOf(codexDetail), /Codex/);
  assert.match(textOf(codexDetail), /No backup pick/);
  assert.doesNotMatch(textOf(codexDetail), /AG Idle Verified/);
  assert.equal(findAll(codexDetail, (n) => n.props["aria-label"] === "Drone View").length, 0);

  const agDetail = renderCard(agHero);
  assert.equal(findAll(agDetail, (n) => n.type === "h2").length, 1);
  assert.match(textOf(agDetail), /Google Antigravity/);
  assert.match(textOf(agDetail), /Manual backup/);
  assert.match(textOf(agDetail), /5h 100% left Window idle/);
  assert.doesNotMatch(textOf(agDetail), /Codex One/);
});

test("HeroCard shows 5h and Weekly per window for active and distinct King, avoids duplicate when active is King, and elides long emails", () => {
  const longActiveEmail = "very.long.swimming.account.email@example-company.org";
  const longKingEmail = "very.long.orca.king.account.email@example-company.org";
  const active = ranked({
    provider: "codex",
    accountId: "cx-active",
    email: longActiveEmail,
    isActiveInOrca: true,
    fiveHourRemainingPercent: 42,
    fiveHourResetsAt: at(90),
    weeklyRemainingPercent: 78,
    weeklyResetsAt: at(2880),
  });
  const king = ranked({
    provider: "codex",
    accountId: "cx-king",
    email: longKingEmail,
    fiveHourRemainingPercent: 91,
    fiveHourResetsAt: at(45),
    weeklyRemainingPercent: 64,
    weeklyResetsAt: at(4320),
  });

  const distinctTree = renderCard(makeHero("codex", { active, king }));
  const distinctText = textOf(distinctTree);
  assert.match(distinctText, /5h 42% left/);
  assert.match(distinctText, /resets in 1h 30m/);
  assert.match(distinctText, /Weekly 78% left/);
  assert.match(distinctText, /resets in 2d 0h/);
  assert.match(distinctText, /5h 91% left/);
  assert.match(distinctText, /resets in 45m/);
  assert.match(distinctText, /Weekly 64% left/);
  assert.match(distinctText, /resets in 3d 0h/);
  assert.match(distinctText, /Switch to Orca King/);

  const activeEmailNode = findAll(
    distinctTree,
    (n) => n.props.title === longActiveEmail && String(n.props.class ?? "").includes("truncate"),
  );
  const kingEmailNode = findAll(
    distinctTree,
    (n) => n.props.title === longKingEmail && String(n.props.class ?? "").includes("truncate"),
  );
  assert.equal(activeEmailNode.length, 1);
  assert.equal(kingEmailNode.length, 1);

  const sameTree = renderCard(makeHero("codex", { active, king: active }));
  const sameText = textOf(sameTree);
  assert.equal((sameText.match(/5h 42% left/g) ?? []).length, 1);
  assert.equal((sameText.match(/Weekly 78% left/g) ?? []).length, 1);
  assert.match(sameText, /Swimming Now.*Orca King/);
});

test("HeroCard labels historical weekly quota as Last read, unverified when missing, and keeps independent resets", () => {
  const activeHistory = ranked({
    provider: "antigravity",
    accountId: "ag-hist",
    label: "AG Hist",
    isActiveInOrca: true,
    fiveHourRemainingPercent: 55,
    fiveHourResetsAt: null,
    weeklyRemainingPercent: null,
    weeklyResetsAt: null,
    lastKnownQuota: {
      weekly: { remainingPercent: 66, resetsAt: at(1440), updatedAt: at(-120) },
    },
  });
  const kingNoReset = ranked({
    provider: "antigravity",
    accountId: "ag-unverified",
    label: "AG Unverified",
    fiveHourRemainingPercent: 80,
    fiveHourResetsAt: at(60),
    weeklyRemainingPercent: null,
    weeklyResetsAt: at(3000),
    lastKnownQuota: {
      weekly: { remainingPercent: 88, updatedAt: at(-60) },
    },
  });

  const tree = renderCard(makeHero("antigravity", { active: activeHistory, king: kingNoReset }));
  const text = textOf(tree);
  assert.match(text, /Weekly 66% resets in 1d 0h Last read 2h ago/);
  assert.doesNotMatch(text, /66% left/);
  assert.match(text, /resets in 1d 0h/);
  assert.match(text, /Weekly unverified/);
  assert.doesNotMatch(text, /88%/);
  assert.match(text, /resets in 2d 2h/);
});

test("HeroCard shows quota rows for Next Dive #2, handles idle backup history, and avoids duplicate Weekly unverified copy", () => {
  const active = ranked({
    provider: "antigravity",
    accountId: "ag-active",
    label: "AG Active",
    isActiveInOrca: true,
    fiveHourRemainingPercent: 70,
    fiveHourResetsAt: at(120),
    weeklyRemainingPercent: 80,
    weeklyResetsAt: at(3000),
  });
  const idleWithHistory = ranked({
    provider: "antigravity",
    accountId: "ag-idle-hist",
    label: "AG Idle History",
    fiveHourUsedPercent: 0,
    fiveHourRemainingPercent: 100,
    fiveHourResetsAt: null,
    weeklyRemainingPercent: null,
    weeklyResetsAt: null,
    lastKnownQuota: {
      weekly: { remainingPercent: 48, resetsAt: at(2880), updatedAt: at(-180) },
    },
  });

  const histText = textOf(
    renderCard(makeHero("antigravity", { active, king: active, next: idleWithHistory })),
  );
  assert.match(histText, /Manual backup/);
  assert.match(histText, /5h 100% left Window idle/);
  assert.match(histText, /Weekly 48% resets in 2d 0h Last read 3h ago/);
  assert.match(histText, /resets in 2d 0h/);
  assert.doesNotMatch(histText, /48% left/);
  assert.doesNotMatch(histText, /Weekly unverified/);

  const idleNoHistory = ranked({
    provider: "antigravity",
    accountId: "ag-idle-none",
    label: "AG Idle None",
    fiveHourUsedPercent: 0,
    fiveHourRemainingPercent: 100,
    fiveHourResetsAt: null,
    weeklyRemainingPercent: null,
    weeklyResetsAt: null,
  });
  const noneText = textOf(
    renderCard(makeHero("antigravity", { active, king: active, next: idleNoHistory })),
  );
  assert.match(noneText, /Manual backup/);
  assert.match(noneText, /5h 100% left Window idle/);
  assert.equal((noneText.match(/Weekly unverified/g) ?? []).length, 1);

  const readyBackup = ranked({
    provider: "antigravity",
    accountId: "ag-ready",
    label: "AG Ready",
    fiveHourRemainingPercent: 63,
    fiveHourResetsAt: at(30),
    weeklyRemainingPercent: 72,
    weeklyResetsAt: at(4320),
  });
  const readyText = textOf(
    renderCard(makeHero("antigravity", { active, king: active, next: readyBackup })),
  );
  assert.match(readyText, /5h 63% left/);
  assert.match(readyText, /resets in 30m/);
  assert.match(readyText, /Weekly 72% left/);
  assert.match(readyText, /resets in 3d 0h/);
  assert.doesNotMatch(readyText, /Manual backup/);

  const idleUnknownUsage = { ...idleNoHistory, fiveHourUsedPercent: null };
  const unknownUsageText = textOf(
    renderCard(makeHero("antigravity", { active, king: active, next: idleUnknownUsage })),
  );
  assert.match(unknownUsageText, /Manual backup/);
  assert.doesNotMatch(unknownUsageText, /Window idle/);

  const duplicateBackupText = textOf(
    renderCard(makeHero("antigravity", { active, king: active, next: active })),
  );
  assert.equal((duplicateBackupText.match(/5h 70% left/g) ?? []).length, 1);
  assert.equal((duplicateBackupText.match(/Weekly 80% left/g) ?? []).length, 1);
});
test("provider tabs count accounts with both verified quota windows strictly above 20%", () => {
  const { heroes } = computeProviderHeroes(
    [
      account({
        provider: "codex",
        accountId: "active",
        isActiveInOrca: true,
        fiveHourRemainingPercent: 20.1,
      }),
      account({
        provider: "codex",
        accountId: "idle",
        fiveHourUsedPercent: 0,
        fiveHourRemainingPercent: 100,
        fiveHourResetsAt: null,
      }),
      account({ provider: "codex", accountId: "five-at-limit", fiveHourRemainingPercent: 20 }),
      account({ provider: "codex", accountId: "weekly-at-limit", weeklyRemainingPercent: 20 }),
      account({ provider: "codex", accountId: "unknown-weekly", weeklyRemainingPercent: null }),
      account({ provider: "codex", accountId: "unknown-five", fiveHourRemainingPercent: null }),
      account({ provider: "codex", accountId: "expired", fiveHourResetsAt: at(0) }),
      account({ provider: "codex", accountId: "old-weekly", weeklyReadAt: at(-61) }),
      account({ provider: "codex", accountId: "read-error", readError: "Unavailable" }),
      account({ provider: "claude", accountId: "low", weeklyRemainingPercent: 19 }),
    ],
    { ...defaults, recommendationQuotaThresholdPercent: 90 },
    now,
  );

  const tabs = ProviderTabs({
    heroes,
    providerFilter: "codex",
    onProvider: () => {},
    refreshing: false,
  });
  const [, claude, codex] = buttonsIn(tabs);
  assert.equal(claude.props["aria-label"], "Claude Code: 0 ready to use");
  assert.equal(codex.props["aria-label"], "Codex: 2 ready to use");
  assert.equal(textOf(codex).trim(), "2");
  assert.equal(textOf(claude).trim(), "0");
});
