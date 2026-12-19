import type { ModelQuotaPool } from "../providers/types";
import type { Account, Exploration, Group, Ranked, Tier, ViewState } from "../shared/protocol";
import type { Settings } from "../shared/settings";
import { parseMs } from "./guard";
import {
  compareRanked,
  computeEffectiveRemaining,
  hasRecommendationQuota,
  LOW_QUOTA_PERCENT,
  rankAccount,
  TIER_LABELS,
  TIER_ORDER,
} from "./priority";

const ALL_MODELS_LABEL = "All Models";

function usedFromRemaining(remaining: number | null): number | null {
  if (remaining === null || !Number.isFinite(remaining)) return null;
  return Math.max(0, Math.min(100, 100 - remaining));
}

function projectPool(account: Account, pool: ModelQuotaPool): Account {
  const effectiveRemainingPercent = computeEffectiveRemaining(
    pool.fiveHourRemainingPercent,
    pool.weeklyRemainingPercent,
  );
  return {
    ...account,
    fiveHourRemainingPercent: pool.fiveHourRemainingPercent,
    fiveHourUsedPercent: usedFromRemaining(pool.fiveHourRemainingPercent),
    fiveHourResetsAt: pool.fiveHourResetsAt,
    weeklyRemainingPercent: pool.weeklyRemainingPercent,
    weeklyUsedPercent: usedFromRemaining(pool.weeklyRemainingPercent),
    weeklyResetsAt: pool.weeklyResetsAt,
    effectiveRemainingPercent,
  };
}

function findMatchingPool(account: Account, model: string): ModelQuotaPool | undefined {
  if (!account.modelPools?.length) return undefined;
  return (
    account.modelPools.find((pool) => pool.poolId === model) ??
    account.modelPools.find((pool) => pool.models.includes(model))
  );
}

export function boopQuota(account: Account, settings: Settings): Account {
  const choice = settings.providerModels[account.provider]?.replace(/^custom:/, "");
  if (!choice || choice === "auto-lightest" || !account.modelPools?.length) return account;
  const pool = findMatchingPool(account, choice);
  if (pool) return projectPool(account, pool);
  if (account.availableModels.includes(choice))
    return { ...account, readError: "No quota reading for the configured model" };
  return account;
}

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
  const aEligible = hasRecommendationQuota(a, settings);
  const bEligible = hasRecommendationQuota(b, settings);
  const aHealthy = aEligible && (a.effectiveRemainingPercent ?? 0) > LOW_QUOTA_PERCENT;
  const bHealthy = bEligible && (b.effectiveRemainingPercent ?? 0) > LOW_QUOTA_PERCENT;
  return (
    Number(bHealthy) - Number(aHealthy) ||
    Number(bEligible) - Number(aEligible) ||
    compareRanked(a, b, now)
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

  // Scope Hero strictly by provider and model/pool filters (never status or search).
  const scoped: Account[] = [];
  for (const account of accounts) {
    if (providerSet && !providerSet.has(account.provider)) continue;
    if (!modelFilter) {
      scoped.push(account);
      continue;
    }
    const pool = findMatchingPool(account, modelFilter);
    if (pool) {
      scoped.push(projectPool(account, pool));
    } else if (account.availableModels.includes(modelFilter)) {
      scoped.push(account);
    }
  }

  const rankedScoped = scoped
    .map((account) => rankAccount(account, settings, now))
    .sort(makeComparator("priority", settings, now));

  const best = rankedScoped.find(
    (account) => !account.isActiveInOrca && hasRecommendationQuota(account, settings),
  );
  const active = best
    ? rankedScoped.find((account) => account.provider === best.provider && account.isActiveInOrca)
    : rankedScoped.find((account) => account.isActiveInOrca);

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

  const sorted = [...filtered].sort(cmp);
  if (sorted.length === 0) {
    return { groups: [], matched: 0, best, active };
  }

  if (view.groupBy === "none") {
    return {
      groups: [{ label: "All", accounts: sorted }],
      matched: sorted.length,
      best,
      active,
    };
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
    return { groups, matched: sorted.length, best, active };
  }

  if (view.groupBy === "tier") {
    const map = new Map<Tier, Ranked[]>();
    for (const account of sorted) {
      const list = map.get(account.tier) ?? [];
      list.push(account);
      map.set(account.tier, list);
    }
    return { groups: sortGroupsByTier(map, cmp), matched: sorted.length, best, active };
  }

  if (view.groupBy === "ownership") {
    const shared = sorted.filter((account) => account.isShared);
    const personal = sorted.filter((account) => !account.isShared);
    const groups: Group[] = [];
    if (shared.length > 0) groups.push({ label: "Shared", accounts: shared });
    if (personal.length > 0) groups.push({ label: "Personal", accounts: personal });
    return { groups, matched: sorted.length, best, active };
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
  return { groups, matched: sorted.length, best, active };
}
