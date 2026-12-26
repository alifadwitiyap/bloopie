import type { Account, Exploration, Group, Ranked, Tier, ViewState } from "../shared/protocol";
import type { Settings } from "../shared/settings";
import { parseMs } from "./guard";
import { compareRanked, rankAccount, TIER_LABELS, TIER_ORDER } from "./priority";

import {
  compareSelectionCandidates,
  findMatchingPool,
  projectPool,
  selectBestAccount,
  toSelectionCandidate,
} from "./selector";

export { boopQuota } from "./selector";

const ALL_MODELS_LABEL = "All Models";

function matchesStatus(ranked: Ranked, status: ViewState["statuses"][number]): boolean {
  switch (status) {
    case "idle":
      return ranked.status === "idle";
    case "urgent":
      return ranked.tier === "1A" || ranked.tier === "1B";
    case "shared":
      return ranked.isShared;
    case "weekly-low":
      return ranked.tier === "3B";
    case "active":
      return ranked.status === "active";
    case "needs_check":
      return ranked.status === "needs_check";
    case "limit":
      return ranked.status === "limit";
  }
}

function matchesSearch(account: Account, needle: string): boolean {
  if (!needle) return true;
  return (
    account.label.toLowerCase().includes(needle) ||
    (account.email?.toLowerCase().includes(needle) ?? false) ||
    (account.customNote?.toLowerCase().includes(needle) ?? false)
  );
}

function cmpAscNullLast(a: number | null, b: number | null): number {
  if (a === null && b === null) return 0;
  if (a === null) return 1;
  if (b === null) return -1;
  return a - b;
}

function cmpDescNullLast(a: number | null, b: number | null): number {
  if (a === null && b === null) return 0;
  if (a === null) return 1;
  if (b === null) return -1;
  return b - a;
}

export function compareRecommendationPriority(
  a: Ranked,
  b: Ranked,
  settings: Settings,
  now: number,
): number {
  return compareSelectionCandidates(
    toSelectionCandidate(a, settings, now),
    toSelectionCandidate(b, settings, now),
    now,
  );
}

function makeComparator(sortBy: ViewState["sortBy"], settings: Settings, now: number) {
  return (a: Ranked, b: Ranked): number => {
    switch (sortBy) {
      case "priority":
        return compareRecommendationPriority(a, b, settings, now);
      case "fiveHour":
        return (
          cmpAscNullLast(parseMs(a.fiveHourResetsAt), parseMs(b.fiveHourResetsAt)) ||
          compareRanked(a, b, now)
        );
      case "weekly":
        return (
          cmpAscNullLast(parseMs(a.weeklyResetsAt), parseMs(b.weeklyResetsAt)) ||
          compareRanked(a, b, now)
        );
      case "effective":
        return (
          cmpDescNullLast(a.effectiveRemainingPercent, b.effectiveRemainingPercent) ||
          compareRanked(a, b, now)
        );
    }
  };
}

function sortGroupsByTier(
  groups: Map<Tier, Ranked[]>,
  cmp: (a: Ranked, b: Ranked) => number,
): Group[] {
  return [...groups.entries()]
    .sort(([a], [b]) => TIER_ORDER[a] - TIER_ORDER[b])
    .map(([tier, items]) => ({ label: TIER_LABELS[tier], accounts: items.sort(cmp) }));
}

export function explore(
  accounts: Account[],
  view: ViewState,
  settings: Settings,
  now: number,
): Exploration {
  const modelFilter = view.model.trim();
  const providerSet = view.providers.length > 0 ? new Set(view.providers) : null;

  // Provider and model filters scope the Hero independently of status and search.
  const scoped = providerSet
    ? accounts.filter((account) => providerSet.has(account.provider))
    : accounts;
  const {
    best,
    active,
    candidates: rankedScoped,
  } = selectBestAccount(scoped, settings, now, {
    modelFilter,
    projectConfiguredModel: true,
    excludeActive: true,
  });

  const searchNeedle = view.search.trim().toLowerCase();
  const cmp = makeComparator(view.sortBy, settings, now);
  const filtered = rankedScoped.filter((account) => {
    if (account.isActiveInOrca) return false;
    if (
      view.statuses.length > 0 &&
      !view.statuses.some((status) => matchesStatus(account, status))
    ) {
      return false;
    }
    return matchesSearch(account, searchNeedle);
  });

  const sorted = filtered.sort(cmp).filter((account) => !account.excludedFromAutoBoop);
  const excluded = filtered.filter((account) => account.excludedFromAutoBoop);
  const result = (groups: Group[]): Exploration => {
    if (excluded.length > 0)
      groups.push({ label: "Excluded", accounts: excluded, defaultCollapsed: true });
    return { groups, matched: filtered.length, best, active };
  };
  if (sorted.length === 0) {
    return result([]);
  }

  if (view.groupBy === "none") {
    return result([{ label: "All", accounts: sorted }]);
  }

  if (view.groupBy === "provider") {
    const map = new Map<string, Ranked[]>();
    for (const account of sorted) {
      const list = map.get(account.provider) ?? [];
      list.push(account);
      map.set(account.provider, list);
    }
    const groups = [...map.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([label, items]) => ({ label, accounts: items }));
    return result(groups);
  }

  if (view.groupBy === "tier") {
    const map = new Map<Tier, Ranked[]>();
    for (const account of sorted) {
      const list = map.get(account.tier) ?? [];
      list.push(account);
      map.set(account.tier, list);
    }
    return result(sortGroupsByTier(map, cmp));
  }

  if (view.groupBy === "ownership") {
    const shared = sorted.filter((account) => account.isShared);
    const personal = sorted.filter((account) => !account.isShared);
    const groups: Group[] = [];
    if (shared.length > 0) groups.push({ label: "Shared", accounts: shared });
    if (personal.length > 0) groups.push({ label: "Personal", accounts: personal });
    return result(groups);
  }

  // groupBy === "model": project each matching pool, falling back to "All Models".
  const map = new Map<string, Ranked[]>();
  const addToGroup = (label: string, item: Ranked) => {
    const list = map.get(label) ?? [];
    list.push(item);
    map.set(label, list);
  };
  for (const account of sorted) {
    if (modelFilter) {
      const matchedPool = findMatchingPool(account, modelFilter);
      addToGroup(matchedPool ? matchedPool.label : ALL_MODELS_LABEL, account);
      continue;
    }
    if (account.modelPools?.length) {
      for (const pool of account.modelPools) {
        addToGroup(pool.label, rankAccount(projectPool(account, pool), settings, now));
      }
    } else {
      addToGroup(ALL_MODELS_LABEL, account);
    }
  }
  const groups = [...map.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([label, items]) => ({ label, accounts: items.sort(cmp) }));
  return result(groups);
}
