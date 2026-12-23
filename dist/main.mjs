// src/main.ts
import path6 from "node:path";
import { fileURLToPath } from "node:url";

// src/shared/protocol.ts
var WEEKLY_READING_MAX_AGE_MS = 60 * 60 * 1e3;
var accountKey = (a) => `${a.provider}:${a.accountId}`;
var statuses = [
  "idle",
  "urgent",
  "shared",
  "weekly-low",
  "active",
  "needs_check",
  "limit"
];
var groups = ["none", "provider", "model", "tier", "ownership"];
var sorts = ["priority", "fiveHour", "weekly", "effective"];
var defaultView = {
  providers: [],
  model: "",
  statuses: [],
  search: "",
  groupBy: "none",
  sortBy: "priority"
};

// src/core/guard.ts
var IDLE_RESET_THRESHOLD_MS = 299 * 6e4;
var WEEKLY_URGENT_MS = 24 * 60 * 6e4;
var WEEKLY_PACE_MIN_MS = 3 * WEEKLY_URGENT_MS;
function parseMs(iso) {
  if (!iso) return null;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : null;
}
function isReadableQuota(account) {
  if (account.readError) return false;
  if (typeof account.fiveHourUsedPercent === "number" && Number.isFinite(account.fiveHourUsedPercent)) {
    return true;
  }
  return parseMs(account.fiveHourResetsAt) !== null;
}
function isFreshWeeklyQuota(account, now) {
  if (account.weeklyRemainingPercent === null) return account.weeklyReadAt === void 0;
  if (!account.weeklyReadAt) return true;
  const readAt = Date.parse(account.weeklyReadAt);
  return Number.isFinite(readAt) && now - readAt <= WEEKLY_READING_MAX_AGE_MS;
}
function isUnstarted(account, now) {
  const resetsAtMs = parseMs(account.fiveHourResetsAt);
  const resetInMs = resetsAtMs === null ? null : resetsAtMs - now;
  if ((account.provider === "codex" || account.provider === "antigravity") && resetInMs !== null && resetInMs > 0 && resetInMs < IDLE_RESET_THRESHOLD_MS)
    return false;
  if (account.fiveHourUsedPercent === 0) return true;
  return resetInMs !== null && resetInMs >= IDLE_RESET_THRESHOLD_MS;
}
function deriveCycleKey(account, now) {
  const resetsAtMs = parseMs(account.fiveHourResetsAt);
  if (resetsAtMs !== null && resetsAtMs - now < IDLE_RESET_THRESHOLD_MS) {
    return `reset:${new Date(resetsAtMs).toISOString()}`;
  }
  return "idle";
}
function shouldBoop(account, settings, now, options = {}) {
  const cycleKey = deriveCycleKey(account, now);
  if (options.supportsIsolatedProfile !== true || typeof options.providerActive !== "boolean")
    return { eligible: false, reason: "skipped_active_session", cycleKey };
  if (options.force) {
    return { eligible: true, reason: "forced", cycleKey };
  }
  if (account.excludedFromAutoBoop) {
    return { eligible: false, reason: "excluded", cycleKey };
  }
  if (account.readError) {
    return { eligible: false, reason: "read_error", cycleKey };
  }
  if (!isReadableQuota(account)) {
    return { eligible: false, reason: "unreadable_quota", cycleKey };
  }
  const idle = isUnstarted(account, now);
  const record = options.record;
  const cooldownMs = settings.cooldownMinutes * 6e4;
  if (!idle) {
    return { eligible: false, reason: "not_idle", cycleKey };
  }
  if (!isFreshWeeklyQuota(account, now)) {
    return { eligible: false, reason: "unreadable_quota", cycleKey };
  }
  if (account.needsCheck || record?.needsCheck) {
    return { eligible: false, reason: "needs_check", cycleKey };
  }
  if (account.weeklyRemainingPercent === null && (account.lastKnownQuota?.weekly || account.weeklyLastResetAt)) {
    return { eligible: false, reason: "unreadable_quota", cycleKey };
  }
  if (account.weeklyRemainingPercent === 0) {
    return { eligible: false, reason: "weekly_exhausted", cycleKey };
  }
  if (account.weeklyRemainingPercent !== null && account.weeklyRemainingPercent <= settings.autoBoopMinWeeklyPercent) {
    const weeklyResetMs = parseMs(account.weeklyResetsAt);
    const weeklyResetsInMs = weeklyResetMs === null ? Number.POSITIVE_INFINITY : weeklyResetMs - now;
    if (weeklyResetsInMs > WEEKLY_URGENT_MS) {
      return { eligible: false, reason: "weekly_too_low", cycleKey };
    }
  }
  if (settings.weeklyPaceGuardThresholdPercent > 0 && account.weeklyRemainingPercent !== null && account.weeklyRemainingPercent < settings.weeklyPaceGuardThresholdPercent) {
    const reset = parseMs(account.weeklyResetsAt);
    if (reset !== null && reset - now > WEEKLY_PACE_MIN_MS)
      return { eligible: false, reason: "weekly_pace_guard", cycleKey };
  }
  if (typeof account.cooldownUntil === "number" && account.cooldownUntil > now) {
    return { eligible: false, reason: "cooldown", cycleKey };
  }
  if (record) {
    const elapsed = now - record.lastBoopAt;
    if (elapsed < cooldownMs) {
      return { eligible: false, reason: "cooldown", cycleKey };
    }
    if (record.recoveryAttemptedAt === record.lastBoopAt) {
      return { eligible: false, reason: "needs_check", cycleKey };
    }
    if (record.lastCycleKey === cycleKey && !isRecoveryPending(record)) {
      return {
        eligible: false,
        reason: cycleKey === "idle" ? "needs_check" : "already_booped_cycle",
        cycleKey
      };
    }
  }
  return { eligible: true, reason: "ok", cycleKey };
}
function isRecoveryPending(record) {
  return !!record && !record.needsCheck && record.recoveryAttemptedAt !== void 0 && record.recoveryAttemptedAt > record.lastBoopAt;
}
function reconcileNeedsCheck(account, record, now, cooldownMinutes) {
  if (!record) return void 0;
  if (!isReadableQuota(account)) return record;
  if (!isUnstarted(account, now)) {
    return {
      lastBoopAt: record.lastBoopAt,
      lastCycleKey: parseMs(account.fiveHourResetsAt) === null ? "active" : deriveCycleKey(account, now),
      needsCheck: false
    };
  }
  const cooldownMs = cooldownMinutes * 6e4;
  if (isRecoveryPending(record)) return record;
  if (record.needsCheck && now - record.lastBoopAt >= 2 * cooldownMs && (record.recoveryAttemptedAt === void 0 || record.recoveryAttemptedAt < record.lastBoopAt)) {
    return { ...record, needsCheck: false, recoveryAttemptedAt: now };
  }
  if (!record.needsCheck && (record.recoveryAttemptedAt === record.lastBoopAt || record.lastCycleKey === "idle" || record.lastCycleKey === deriveCycleKey(account, now)) && now - record.lastBoopAt >= cooldownMs) {
    return { ...record, needsCheck: true };
  }
  return record;
}
function recordBoopAttempt(cycleKey, now, previous) {
  const recovered = previous?.recoveryAttemptedAt !== void 0 && previous.recoveryAttemptedAt >= previous.lastBoopAt;
  return {
    lastBoopAt: now,
    lastCycleKey: cycleKey,
    needsCheck: false,
    ...recovered ? { recoveryAttemptedAt: now } : {}
  };
}
function parseClockMinutes(hhmm) {
  const match = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(hhmm);
  if (!match) return 0;
  return Number(match[1]) * 60 + Number(match[2]);
}
function isWithinActiveHours(now, start, end) {
  const startMin = parseClockMinutes(start);
  const endMin = parseClockMinutes(end);
  const date = new Date(now);
  const current = date.getHours() * 60 + date.getMinutes();
  if (startMin <= endMin) {
    return current >= startMin && current <= endMin;
  }
  return current >= startMin || current <= endMin;
}

// src/core/priority.ts
var LOW_QUOTA_PERCENT = 20;
var TIER_ORDER = {
  "1A": 0,
  "1B": 1,
  "2": 2,
  "3A": 3,
  "3B": 4,
  "4": 5
};
var TIER_LABELS = {
  "1A": "\u{1F525} 5h Reset Bentar Lagi",
  "1B": "\u23F3 Weekly Mau Reset",
  "2": "\u{1F91D} Shared \xB7 Habiskan Duluan",
  "3A": "\u{1F7E2} Active",
  "3B": "\u26A0\uFE0F Weekly Low",
  "4": "Idle / Unavailable"
};
var STATUS_ORDER = {
  idle: 0,
  needs_check: 1,
  unreadable: 2,
  limit: 3,
  active: 4
};
function finiteOrNull(value) {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}
function computeEffectiveRemaining(fiveHourRemaining, weeklyRemaining) {
  const five = finiteOrNull(fiveHourRemaining);
  const weekly = finiteOrNull(weeklyRemaining);
  if (five !== null && weekly !== null) return Math.min(five, weekly);
  return five ?? weekly;
}
function hasExpiredReset(account, now) {
  const fiveHourReset = parseMs(account.fiveHourResetsAt);
  const weeklyReset = parseMs(account.weeklyResetsAt);
  return fiveHourReset !== null && fiveHourReset <= now || weeklyReset !== null && weeklyReset <= now;
}
function upcomingResetMs(resetsAt, now) {
  const reset = parseMs(resetsAt);
  return reset !== null && reset > now ? reset - now : null;
}
function rankAccount(account, settings, now) {
  const fiveHourRemainingPercent = finiteOrNull(account.fiveHourRemainingPercent);
  const weeklyRemainingPercent = finiteOrNull(account.weeklyRemainingPercent);
  const effectiveRemainingPercent = computeEffectiveRemaining(
    fiveHourRemainingPercent,
    weeklyRemainingPercent
  );
  const normalized = {
    ...account,
    fiveHourRemainingPercent,
    weeklyRemainingPercent,
    effectiveRemainingPercent
  };
  if (hasExpiredReset(normalized, now)) {
    return { ...normalized, tier: "4", status: "needs_check", staleReset: true };
  }
  const hasAnyMetric = finiteOrNull(account.fiveHourUsedPercent) !== null || fiveHourRemainingPercent !== null || parseMs(account.fiveHourResetsAt) !== null || weeklyRemainingPercent !== null;
  if (account.readError || !hasAnyMetric) {
    return { ...normalized, tier: "4", status: "unreadable" };
  }
  if (account.needsCheck) {
    return { ...normalized, tier: "4", status: "needs_check" };
  }
  if (fiveHourRemainingPercent === 0 || weeklyRemainingPercent === 0 || effectiveRemainingPercent === 0) {
    return { ...normalized, tier: "4", status: "limit" };
  }
  if (isUnstarted(normalized, now)) {
    return { ...normalized, tier: "4", status: "idle" };
  }
  if (effectiveRemainingPercent === null) {
    return { ...normalized, tier: "4", status: "unreadable" };
  }
  const fiveHourResetsIn = upcomingResetMs(normalized.fiveHourResetsAt, now);
  const weeklyResetsIn = upcomingResetMs(normalized.weeklyResetsAt, now);
  if (weeklyRemainingPercent !== null && weeklyRemainingPercent > 0 && fiveHourResetsIn !== null && fiveHourResetsIn <= settings.urgentResetMinutes * 6e4 && effectiveRemainingPercent >= settings.urgentMinRemainingPercent) {
    return { ...normalized, tier: "1A", status: "active" };
  }
  if (weeklyResetsIn !== null && weeklyResetsIn <= settings.weeklyUrgentHours * 36e5 && weeklyRemainingPercent !== null && weeklyRemainingPercent >= settings.weeklyUrgentMinRemainingPercent) {
    return { ...normalized, tier: "1B", status: "active" };
  }
  if (normalized.isShared) {
    return { ...normalized, tier: "2", status: "active" };
  }
  if (weeklyRemainingPercent !== null && weeklyRemainingPercent <= settings.weeklyLowThresholdPercent && (weeklyResetsIn === null || weeklyResetsIn > WEEKLY_URGENT_MS)) {
    return { ...normalized, tier: "3B", status: "active" };
  }
  return { ...normalized, tier: "3A", status: "active" };
}
function cmpAscNullLast(a, b) {
  if (a === null && b === null) return 0;
  if (a === null) return 1;
  if (b === null) return -1;
  return a - b;
}
function cmpDescNullLast(a, b) {
  if (a === null && b === null) return 0;
  if (a === null) return 1;
  if (b === null) return -1;
  return b - a;
}
function compareRanked(a, b, now) {
  const aStale = a.staleReset === true || hasExpiredReset(a, now);
  const bStale = b.staleReset === true || hasExpiredReset(b, now);
  if (aStale !== bStale) return aStale ? 1 : -1;
  const tierDiff = TIER_ORDER[a.tier] - TIER_ORDER[b.tier];
  if (tierDiff !== 0) return tierDiff;
  const a5hIn = upcomingResetMs(a.fiveHourResetsAt, now);
  const b5hIn = upcomingResetMs(b.fiveHourResetsAt, now);
  const aWkIn = upcomingResetMs(a.weeklyResetsAt, now);
  const bWkIn = upcomingResetMs(b.weeklyResetsAt, now);
  let diff = 0;
  switch (a.tier) {
    case "1A":
      diff = cmpAscNullLast(a5hIn, b5hIn) || cmpDescNullLast(a.effectiveRemainingPercent, b.effectiveRemainingPercent) || (a.isShared === b.isShared ? 0 : a.isShared ? -1 : 1);
      break;
    case "1B":
      diff = cmpAscNullLast(aWkIn, bWkIn) || cmpDescNullLast(a.weeklyRemainingPercent, b.weeklyRemainingPercent);
      break;
    case "2":
    case "3A":
      diff = cmpAscNullLast(a5hIn, b5hIn) || cmpDescNullLast(a.effectiveRemainingPercent, b.effectiveRemainingPercent);
      break;
    case "3B":
      diff = cmpDescNullLast(a.weeklyRemainingPercent, b.weeklyRemainingPercent) || cmpAscNullLast(a5hIn, b5hIn);
      break;
    case "4":
      diff = STATUS_ORDER[a.status] - STATUS_ORDER[b.status];
      break;
  }
  return diff || accountKey(a).localeCompare(accountKey(b));
}

// src/core/selector.ts
var BUCKET_ORDER = {
  expiring_high_value: 0,
  shared_healthy: 1,
  personal_healthy: 2,
  low_quota_fallback: 3,
  ineligible: 4
};
var EXPIRING_FIVE_HOUR_MS = 30 * 6e4;
var EXPIRING_FIVE_HOUR_MIN_REMAINING_PERCENT = 25;
var EXPIRING_WEEKLY_MS = 6 * 36e5;
var EXPIRING_WEEKLY_MIN_REMAINING_PERCENT = 30;
var SHARED_WEEKLY_LAST_RESORT_PERCENT = 5;
function usedFromRemaining(remaining) {
  if (remaining === null || !Number.isFinite(remaining)) return null;
  return Math.max(0, Math.min(100, 100 - remaining));
}
function projectPool(account, pool) {
  const effectiveRemainingPercent = computeEffectiveRemaining(
    pool.fiveHourRemainingPercent,
    pool.weeklyRemainingPercent
  );
  return {
    ...account,
    fiveHourRemainingPercent: pool.fiveHourRemainingPercent,
    fiveHourUsedPercent: usedFromRemaining(pool.fiveHourRemainingPercent),
    fiveHourResetsAt: pool.fiveHourResetsAt,
    weeklyRemainingPercent: pool.weeklyRemainingPercent,
    weeklyUsedPercent: usedFromRemaining(pool.weeklyRemainingPercent),
    weeklyResetsAt: pool.weeklyResetsAt,
    effectiveRemainingPercent
  };
}
function findMatchingPool(account, model) {
  if (!account.modelPools?.length) return void 0;
  return account.modelPools.find((pool) => pool.poolId === model) ?? account.modelPools.find((pool) => pool.models.includes(model));
}
function boopQuota(account, settings) {
  const choice = settings.providerModels[account.provider]?.replace(/^custom:/, "");
  if (!choice || choice === "auto-lightest" || !account.modelPools?.length) return account;
  const pool = findMatchingPool(account, choice);
  if (pool) return projectPool(account, pool);
  if (account.availableModels.includes(choice))
    return { ...account, readError: "No quota reading for the configured model" };
  return account;
}
function qualifyingReset(resetsAt, remaining, now, maxTime, minRemaining) {
  const time = upcomingResetMs(resetsAt, now);
  return time !== null && time <= maxTime && remaining !== null && remaining >= minRemaining ? time : null;
}
function expiringReset(account, now) {
  const fiveHour = qualifyingReset(
    account.fiveHourResetsAt,
    account.fiveHourRemainingPercent,
    now,
    EXPIRING_FIVE_HOUR_MS,
    EXPIRING_FIVE_HOUR_MIN_REMAINING_PERCENT
  );
  const weekly = qualifyingReset(
    account.weeklyResetsAt,
    account.weeklyRemainingPercent,
    now,
    EXPIRING_WEEKLY_MS,
    EXPIRING_WEEKLY_MIN_REMAINING_PERCENT
  );
  return fiveHour !== null && weekly !== null ? Math.min(fiveHour, weekly) : fiveHour ?? weekly;
}
function classifyBucket(account, settings, now) {
  const { fiveHourRemainingPercent, weeklyRemainingPercent, effectiveRemainingPercent } = account;
  if (account.readError || account.status !== "active" || account.staleReset || hasExpiredReset(account, now) || fiveHourRemainingPercent === 0 || weeklyRemainingPercent === 0) {
    return "ineligible";
  }
  if (account.isShared && weeklyRemainingPercent !== null && weeklyRemainingPercent < SHARED_WEEKLY_LAST_RESORT_PERCENT) {
    return effectiveRemainingPercent !== null && effectiveRemainingPercent > 0 ? "low_quota_fallback" : "ineligible";
  }
  if ((fiveHourRemainingPercent === null || fiveHourRemainingPercent > 0) && (weeklyRemainingPercent === null || weeklyRemainingPercent > 0) && expiringReset(account, now) !== null) {
    return "expiring_high_value";
  }
  if (account.isShared && fiveHourRemainingPercent !== null && fiveHourRemainingPercent >= settings.sharedMinRemainingPercent && (weeklyRemainingPercent === null || weeklyRemainingPercent > 0)) {
    return "shared_healthy";
  }
  if (!account.isShared && effectiveRemainingPercent !== null && effectiveRemainingPercent >= LOW_QUOTA_PERCENT) {
    return "personal_healthy";
  }
  return effectiveRemainingPercent !== null && effectiveRemainingPercent > 0 ? "low_quota_fallback" : "ineligible";
}
function toSelectionCandidate(account, settings, now) {
  const staleReset = account.staleReset === true || hasExpiredReset(account, now);
  const candidate = { ...account, staleReset };
  return { ...candidate, bucket: classifyBucket(candidate, settings, now) };
}
function compareKnownFirst(a, b, descending = false) {
  if (a === b) return 0;
  if (a === null) return 1;
  if (b === null) return -1;
  return descending ? b - a : a - b;
}
function compareSelectionCandidates(a, b, now) {
  const bucket = BUCKET_ORDER[a.bucket] - BUCKET_ORDER[b.bucket];
  if (bucket !== 0) return bucket;
  let order;
  switch (a.bucket) {
    case "expiring_high_value":
      order = Number(b.isShared) - Number(a.isShared) || compareKnownFirst(expiringReset(a, now), expiringReset(b, now)) || compareKnownFirst(a.effectiveRemainingPercent, b.effectiveRemainingPercent, true);
      break;
    case "shared_healthy":
      order = compareKnownFirst(
        upcomingResetMs(a.fiveHourResetsAt, now),
        upcomingResetMs(b.fiveHourResetsAt, now)
      ) || compareKnownFirst(a.fiveHourRemainingPercent, b.fiveHourRemainingPercent, true);
      break;
    case "low_quota_fallback":
      order = Number(b.isShared) - Number(a.isShared) || compareKnownFirst(a.effectiveRemainingPercent, b.effectiveRemainingPercent, true) || compareKnownFirst(
        upcomingResetMs(a.fiveHourResetsAt, now),
        upcomingResetMs(b.fiveHourResetsAt, now)
      );
      break;
    default:
      return compareRanked(a, b, now);
  }
  return order || accountKey(a).localeCompare(accountKey(b));
}
function selectBestAccount(accounts, settings, now, options = {}) {
  const candidates = [];
  for (const account of accounts) {
    let projected = account;
    if (options.modelFilter) {
      const pool = findMatchingPool(account, options.modelFilter);
      if (pool) projected = projectPool(account, pool);
      else if (!account.availableModels.includes(options.modelFilter)) continue;
    } else if (options.projectConfiguredModel) {
      projected = boopQuota(account, settings);
    }
    candidates.push(toSelectionCandidate(rankAccount(projected, settings, now), settings, now));
  }
  candidates.sort((a, b) => compareSelectionCandidates(a, b, now));
  const best = candidates.find(
    (account) => account.bucket !== "ineligible" && (!options.excludeActive || !account.isActiveInOrca)
  );
  const active = candidates.find(
    (account) => account.isActiveInOrca && (!best || account.provider === best.provider)
  );
  return {
    candidates,
    best,
    active,
    staleKeys: candidates.filter((account) => account.staleReset).map(accountKey)
  };
}

// src/core/explore.ts
var ALL_MODELS_LABEL = "All Models";
function matchesStatus(ranked, status) {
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
function matchesSearch(account, needle) {
  if (!needle) return true;
  return account.label.toLowerCase().includes(needle) || (account.email?.toLowerCase().includes(needle) ?? false) || (account.customNote?.toLowerCase().includes(needle) ?? false);
}
function cmpAscNullLast2(a, b) {
  if (a === null && b === null) return 0;
  if (a === null) return 1;
  if (b === null) return -1;
  return a - b;
}
function cmpDescNullLast2(a, b) {
  if (a === null && b === null) return 0;
  if (a === null) return 1;
  if (b === null) return -1;
  return b - a;
}
function compareRecommendationPriority(a, b, settings, now) {
  return compareSelectionCandidates(
    toSelectionCandidate(a, settings, now),
    toSelectionCandidate(b, settings, now),
    now
  );
}
function makeComparator(sortBy, settings, now) {
  return (a, b) => {
    switch (sortBy) {
      case "priority":
        return compareRecommendationPriority(a, b, settings, now);
      case "fiveHour":
        return cmpAscNullLast2(parseMs(a.fiveHourResetsAt), parseMs(b.fiveHourResetsAt)) || compareRanked(a, b, now);
      case "weekly":
        return cmpAscNullLast2(parseMs(a.weeklyResetsAt), parseMs(b.weeklyResetsAt)) || compareRanked(a, b, now);
      case "effective":
        return cmpDescNullLast2(a.effectiveRemainingPercent, b.effectiveRemainingPercent) || compareRanked(a, b, now);
    }
  };
}
function sortGroupsByTier(groups2, cmp) {
  return [...groups2.entries()].sort(([a], [b]) => TIER_ORDER[a] - TIER_ORDER[b]).map(([tier, items]) => ({ label: TIER_LABELS[tier], accounts: items.sort(cmp) }));
}
function explore(accounts, view, settings, now) {
  const modelFilter = view.model.trim();
  const providerSet = view.providers.length > 0 ? new Set(view.providers) : null;
  const scoped = providerSet ? accounts.filter((account) => providerSet.has(account.provider)) : accounts;
  const {
    best,
    active,
    candidates: rankedScoped
  } = selectBestAccount(scoped, settings, now, {
    modelFilter,
    projectConfiguredModel: true,
    excludeActive: true
  });
  const searchNeedle = view.search.trim().toLowerCase();
  const cmp = makeComparator(view.sortBy, settings, now);
  const filtered = rankedScoped.filter((account) => {
    if (account.isActiveInOrca) return false;
    if (view.statuses.length > 0 && !view.statuses.some((status) => matchesStatus(account, status))) {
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
      active
    };
  }
  if (view.groupBy === "provider") {
    const map2 = /* @__PURE__ */ new Map();
    for (const account of sorted) {
      const list = map2.get(account.provider) ?? [];
      list.push(account);
      map2.set(account.provider, list);
    }
    const groups3 = [...map2.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([label, items]) => ({ label, accounts: items }));
    return { groups: groups3, matched: sorted.length, best, active };
  }
  if (view.groupBy === "tier") {
    const map2 = /* @__PURE__ */ new Map();
    for (const account of sorted) {
      const list = map2.get(account.tier) ?? [];
      list.push(account);
      map2.set(account.tier, list);
    }
    return { groups: sortGroupsByTier(map2, cmp), matched: sorted.length, best, active };
  }
  if (view.groupBy === "ownership") {
    const shared = sorted.filter((account) => account.isShared);
    const personal = sorted.filter((account) => !account.isShared);
    const groups3 = [];
    if (shared.length > 0) groups3.push({ label: "Shared", accounts: shared });
    if (personal.length > 0) groups3.push({ label: "Personal", accounts: personal });
    return { groups: groups3, matched: sorted.length, best, active };
  }
  const map = /* @__PURE__ */ new Map();
  const addToGroup = (label, item) => {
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
  const groups2 = [...map.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([label, items]) => ({ label, accounts: items.sort(cmp) }));
  return { groups: groups2, matched: sorted.length, best, active };
}

// src/core/os-scheduler.ts
import { execFile } from "node:child_process";
import { mkdir as mkdir2, readFile as readFile3, unlink as unlink2, writeFile as writeFile2 } from "node:fs/promises";
import { homedir as homedir2 } from "node:os";
import path3 from "node:path";
import { promisify } from "node:util";

// src/providers/quota-store.ts
import { readFile as readFile2 } from "node:fs/promises";
import os from "node:os";
import path2 from "node:path";

// src/core/state.ts
import { randomUUID } from "node:crypto";
import {
  link,
  lstat,
  mkdir,
  readdir,
  readFile,
  rename,
  rmdir,
  unlink,
  writeFile
} from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";

// orca-plugin.json
var orca_plugin_default = {
  $schema: "https://raw.githubusercontent.com/stablyai/orca/main/docs/schemas/plugins/orca-plugin.v2.schema.json",
  id: "boop",
  publisher: "alifadwitiyap",
  name: "Bloopie",
  version: "1.4.2",
  description: "Auto-prime idle 5-hour AI usage timers, factor weekly limits, explore quotas by provider or model, and switch accounts natively in Orca.",
  license: "MIT",
  icon: "asset/icon.png",
  cover: {
    path: "asset/cover.webp",
    alt: "Bloopie quota dashboard with swimming orca mascots"
  },
  engines: {
    orca: ">=1.4.248"
  },
  main: "dist/main.mjs",
  capabilities: [
    {
      kind: "storage:own"
    },
    {
      kind: "settings:own"
    },
    {
      kind: "notifications:show"
    },
    {
      kind: "workspace:read"
    },
    {
      kind: "agent:read"
    }
  ],
  contributes: {
    events: [
      {
        on: "agent.status.changed"
      },
      {
        on: "workspace.changed"
      }
    ],
    panels: [
      {
        id: "boop",
        title: "Bloopie",
        entry: "dist/panel/index.html",
        icon: "gauge"
      }
    ],
    commands: [
      {
        id: "boop.boopAll",
        title: "Bloopie: Boop All Idle Accounts"
      },
      {
        id: "boop.switchRecommended",
        title: "Bloopie: Switch to Top Recommended Account"
      },
      {
        id: "boop.refresh",
        title: "Bloopie: Refresh Quotas"
      },
      {
        id: "boop.toggleAuto",
        title: "Bloopie: Toggle Auto-Boop"
      },
      {
        id: "boop.syncOsSchedule",
        title: "Bloopie: Sync OS Scheduler"
      },
      {
        id: "boop.open",
        title: "Bloopie: Open Panel"
      }
    ],
    statusBarItems: [
      {
        id: "boop",
        icon: "gauge",
        text: "Bloopie",
        command: "boop.open"
      }
    ],
    settings: [
      {
        key: "autoBoopEnabled",
        title: "Auto boop enabled",
        type: "boolean",
        default: true,
        description: "Master toggle for background dynamic & fallback auto-boop"
      },
      {
        key: "pollIntervalMinutes",
        title: "Poll interval minutes",
        type: "integer",
        default: 10,
        description: "Fallback polling interval (min 2, max 60)",
        minimum: 2,
        maximum: 60
      },
      {
        key: "postResetBufferMinutes",
        title: "Post reset buffer minutes",
        type: "integer",
        default: 2,
        description: "Delay after resetsAt before dynamic boop fires",
        minimum: 0,
        maximum: 1440
      },
      {
        key: "cooldownMinutes",
        title: "Cooldown minutes",
        type: "integer",
        default: 15,
        description: "Per-account anti-double-boop cooldown",
        minimum: 1,
        maximum: 1440
      },
      {
        key: "activeHoursStart",
        title: "Active hours start",
        type: "string",
        default: "00:00",
        description: "Start of allowed auto-boop window (HH:mm local time)"
      },
      {
        key: "activeHoursEnd",
        title: "Active hours end",
        type: "string",
        default: "23:59",
        description: "End of allowed auto-boop window (HH:mm local time)"
      },
      {
        key: "autoBoopMinWeeklyPercent",
        title: "Auto boop min weekly percent",
        type: "integer",
        default: 5,
        description: "Skip auto-boop if weekly remaining is at or below this % (when weekly reset > 24h)",
        minimum: 0,
        maximum: 100
      },
      {
        key: "sharedMinRemainingPercent",
        title: "Shared minimum remaining (%)",
        type: "integer",
        default: 15,
        description: "Minimum 5-hour quota remaining for a Shared account to be considered healthy",
        minimum: 1,
        maximum: 50
      },
      {
        key: "weeklyPaceGuardThresholdPercent",
        title: "Weekly pace guard threshold (%)",
        type: "integer",
        default: 20,
        description: "Hold auto-boop below this weekly quota when at least three days remain. Zero disables the guard.",
        minimum: 0,
        maximum: 50
      },
      {
        key: "staggeredBoopMinutes",
        title: "Staggered boop minutes",
        type: "integer",
        default: 0,
        description: "Space automatic boops for Personal accounts within each provider. Zero disables staggering.",
        minimum: 0,
        maximum: 180
      },
      {
        key: "recommendationQuotaThresholdPercent",
        title: "Recommendation quota threshold (%)",
        type: "integer",
        default: 5,
        description: "Skip recommendation and Auto-Switch candidates at or below this effective remaining quota",
        minimum: 0,
        maximum: 100
      },
      {
        key: "urgentResetMinutes",
        title: "Urgent reset minutes",
        type: "integer",
        default: 45,
        description: "Threshold for Tier 1A (5h Urgent Reset override)",
        minimum: 1,
        maximum: 1440
      },
      {
        key: "urgentMinRemainingPercent",
        title: "Urgent min remaining percent",
        type: "integer",
        default: 15,
        description: "Minimum effective remaining quota for Tier 1A override",
        minimum: 0,
        maximum: 100
      },
      {
        key: "weeklyUrgentHours",
        title: "Weekly urgent hours",
        type: "integer",
        default: 24,
        description: "Threshold for Tier 1B (Weekly Expiring Soon override)",
        minimum: 1,
        maximum: 1440
      },
      {
        key: "weeklyUrgentMinRemainingPercent",
        title: "Weekly urgent min remaining percent",
        type: "integer",
        default: 25,
        description: "Minimum weekly remaining quota for Tier 1B override",
        minimum: 0,
        maximum: 100
      },
      {
        key: "weeklyLowThresholdPercent",
        title: "Weekly low threshold percent",
        type: "integer",
        default: 10,
        description: "Weekly remaining threshold for Tier 3B (\u26A0\uFE0F Weekly Low) demotion",
        minimum: 0,
        maximum: 100
      },
      {
        key: "autoSwitchEnabled",
        title: "Auto switch enabled",
        type: "boolean",
        default: false,
        description: "Opt-in automatic orca account select when active account hits threshold or is idle"
      },
      {
        key: "autoSwitchThresholdPercent",
        title: "Auto switch threshold percent",
        type: "integer",
        default: 95,
        description: "5h or weekly used % that triggers opt-in Auto-Switch",
        minimum: 0,
        maximum: 100
      },
      {
        key: "boopPrompt",
        title: "Boop prompt",
        type: "string",
        default: "ok",
        description: "Minimal prompt sent to start a 5h window"
      },
      {
        key: "providerModels",
        title: "Provider models",
        type: "string",
        default: "{}",
        description: 'Map of providerId -> selected Orca built-in model ID (default "auto-lightest")'
      },
      {
        key: "providerCustomArgs",
        title: "Provider custom args",
        type: "string",
        default: "{}",
        description: "Optional custom CLI model/flag override per provider"
      },
      {
        key: "silentNotifications",
        title: "Silent notifications",
        type: "boolean",
        default: false,
        description: "When false, show 1 summary desktop notification per batch/switch; when true, notify on errors only"
      }
    ]
  },
  manifestVersion: 2,
  execution: "trusted-worker"
};

// src/shared/settings.ts
var defaults = {
  autoBoopEnabled: true,
  pollIntervalMinutes: 10,
  postResetBufferMinutes: 2,
  cooldownMinutes: 15,
  activeHoursStart: "00:00",
  activeHoursEnd: "23:59",
  autoBoopMinWeeklyPercent: 5,
  sharedMinRemainingPercent: 15,
  weeklyPaceGuardThresholdPercent: 20,
  staggeredBoopMinutes: 0,
  recommendationQuotaThresholdPercent: 5,
  urgentResetMinutes: 45,
  urgentMinRemainingPercent: 15,
  weeklyUrgentHours: 24,
  weeklyUrgentMinRemainingPercent: 25,
  weeklyLowThresholdPercent: 10,
  autoSwitchEnabled: false,
  autoSwitchThresholdPercent: 95,
  boopPrompt: "ok",
  providerModels: {},
  providerCustomArgs: {},
  silentNotifications: false
};
var settingsSchema = orca_plugin_default.contributes.settings;
function parseSettings(input) {
  const settings = { ...defaults };
  for (const rule of settingsSchema) {
    const key = rule.key;
    if (!Object.hasOwn(input, key)) continue;
    const value = input[key];
    const invalid = new Error(`Invalid setting: ${key}`);
    if (key === "providerModels" || key === "providerCustomArgs") {
      const map = typeof value === "string" ? JSON.parse(value) : value;
      if (!map || typeof map !== "object" || Array.isArray(map)) throw invalid;
      for (const [id, item] of Object.entries(map)) {
        if (!/^[a-z][a-z0-9-]*$/.test(id) || (key === "providerModels" ? typeof item !== "string" || !item.trim() || item.includes("\0") || item === "custom:" : !Array.isArray(item) || !item.every((arg) => typeof arg === "string" && !arg.includes("\0"))))
          throw invalid;
      }
      settings[key] = map;
    } else {
      if (typeof value !== typeof rule.default) throw invalid;
      if (typeof value === "number" && (!Number.isInteger(value) || value < (rule.minimum ?? 0) || value > (rule.maximum ?? Infinity)))
        throw invalid;
      if (typeof value === "string" && (key.startsWith("activeHours") ? !/^([01]\d|2[0-3]):[0-5]\d$/.test(value) : !value.trim() || value.includes("\0")))
        throw invalid;
      Object.assign(settings, { [key]: value });
    }
  }
  return settings;
}

// src/core/state.ts
var MAX_ACTIVITY = 20;
function defaultPersistedState() {
  return {
    isolatedAccounts: [],
    meta: {},
    ledger: {},
    uiViewState: { ...defaultView, providers: [], statuses: [] },
    activity: [],
    osScheduled: false,
    lastCheckAt: 0
  };
}
function getStateDir(env = process.env, platform = process.platform) {
  const configured = env.BLOOPIE_STATE_DIR || env.ORCA_BOOP_STATE_DIR;
  if (configured) return platform === "darwin" ? configured : path.resolve(configured);
  if (platform === "win32") {
    return path.resolve(env.LOCALAPPDATA ?? path.join(homedir(), "AppData", "Local"), "bloopie");
  }
  if (platform === "darwin") {
    return path.join(homedir(), "Library", "Application Support", "bloopie");
  }
  return path.resolve(env.XDG_STATE_HOME ?? path.join(homedir(), ".local", "state"), "bloopie");
}
function isStringArray(value) {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}
function sanitizeViewState(raw) {
  if (!raw || typeof raw !== "object") {
    return { ...defaultView, providers: [], statuses: [] };
  }
  const obj = raw;
  const validStatuses = new Set(statuses);
  const validGroups = new Set(groups);
  const validSorts = new Set(sorts);
  return {
    providers: isStringArray(obj.providers) ? obj.providers : [],
    model: typeof obj.model === "string" ? obj.model : "",
    statuses: isStringArray(obj.statuses) ? obj.statuses.filter((s) => validStatuses.has(s)) : [],
    search: typeof obj.search === "string" ? obj.search : "",
    groupBy: typeof obj.groupBy === "string" && validGroups.has(obj.groupBy) ? obj.groupBy : defaultView.groupBy,
    sortBy: typeof obj.sortBy === "string" && validSorts.has(obj.sortBy) ? obj.sortBy : defaultView.sortBy
  };
}
function sanitizePersistedState(raw) {
  if (!raw || typeof raw !== "object") return defaultPersistedState();
  const obj = raw;
  const meta = {};
  if (obj.meta && typeof obj.meta === "object" && !Array.isArray(obj.meta)) {
    for (const [key, value] of Object.entries(obj.meta)) {
      if (!value || typeof value !== "object") continue;
      const entry = value;
      meta[key] = {
        isShared: Boolean(entry.isShared),
        excludedFromAutoBoop: Boolean(entry.excludedFromAutoBoop),
        ...typeof entry.customNote === "string" ? { customNote: entry.customNote } : {}
      };
    }
  }
  const ledger = {};
  if (obj.ledger && typeof obj.ledger === "object" && !Array.isArray(obj.ledger)) {
    for (const [key, value] of Object.entries(obj.ledger)) {
      if (!value || typeof value !== "object") continue;
      const entry = value;
      if (typeof entry.lastBoopAt === "number" && typeof entry.lastCycleKey === "string") {
        ledger[key] = {
          lastBoopAt: entry.lastBoopAt,
          lastCycleKey: entry.lastCycleKey,
          ...entry.needsCheck === true ? { needsCheck: true } : {},
          ...typeof entry.recoveryAttemptedAt === "number" && Number.isFinite(entry.recoveryAttemptedAt) ? { recoveryAttemptedAt: entry.recoveryAttemptedAt } : {}
        };
      }
    }
  }
  const activity = [];
  if (Array.isArray(obj.activity)) {
    for (const item of obj.activity.slice(-MAX_ACTIVITY)) {
      if (!item || typeof item !== "object") continue;
      const entry = item;
      if (typeof entry.at === "number" && typeof entry.message === "string" && (entry.level === "info" || entry.level === "warning" || entry.level === "error")) {
        activity.push({ at: entry.at, message: entry.message, level: entry.level });
      }
    }
  }
  return {
    isolatedAccounts: isStringArray(obj.isolatedAccounts) ? obj.isolatedAccounts : [],
    meta,
    ledger,
    uiViewState: sanitizeViewState(obj.uiViewState),
    activity,
    osScheduled: Boolean(obj.osScheduled),
    lastCheckAt: typeof obj.lastCheckAt === "number" && Number.isFinite(obj.lastCheckAt) ? obj.lastCheckAt : 0
  };
}
function appendActivity(list, message, level, at) {
  return [...list, { at, message, level }].slice(-MAX_ACTIVITY);
}
async function atomicWriteJson(filePath, data) {
  await atomicWriteText(filePath, JSON.stringify(data, null, 2));
}
async function atomicWriteText(filePath, contents) {
  await mkdir(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${randomUUID()}.tmp`;
  await writeFile(tmp, contents, { mode: 384, flag: "wx" });
  try {
    await rename(tmp, filePath);
  } catch (error) {
    await unlink(tmp);
    throw error;
  }
}
async function loadDiskState(stateDir = getStateDir(), fallback = defaultPersistedState()) {
  try {
    const raw = await readFile(path.join(stateDir, "state.json"), "utf8");
    return sanitizePersistedState(JSON.parse(raw));
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    if (stateDir.endsWith("bloopie")) {
      const legacyDir = `${stateDir.slice(0, -"bloopie".length)}orca-boop`;
      try {
        const legacy = await readFile(path.join(legacyDir, "state.json"), "utf8");
        const migrated = sanitizePersistedState(JSON.parse(legacy));
        await atomicWriteJson(path.join(stateDir, "state.json"), migrated);
        return migrated;
      } catch (legacyError) {
        if (legacyError.code !== "ENOENT") throw legacyError;
      }
    }
    return fallback;
  }
}
async function saveDiskState(state, stateDir = getStateDir()) {
  await atomicWriteJson(path.join(stateDir, "state.json"), state);
}
async function saveDiskSettings(settings, stateDir = getStateDir()) {
  await atomicWriteJson(path.join(stateDir, "settings.json"), settings);
}
function createSerializer() {
  let chain = Promise.resolve();
  return (fn) => {
    const run = chain.then(fn, fn);
    chain = run.catch(() => void 0);
    return run;
  };
}
var sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
var LEGACY_LOCK_GRACE_MS = 6e4;
var errorCode = (error) => error.code;
function isWindowsLockContention(error) {
  return process.platform === "win32" && ["EPERM", "EACCES", "EBUSY"].includes(errorCode(error) ?? "");
}
async function retryWindowsLockOperation(operation) {
  for (let retries = 0; ; retries++) {
    try {
      return await operation();
    } catch (error) {
      if (retries === 8 || !isWindowsLockContention(error)) throw error;
      await sleep(10);
    }
  }
}
function ownerExited(pid) {
  if (!Number.isInteger(pid) || pid <= 0 || pid > 2147483647) return false;
  try {
    process.kill(pid, 0);
  } catch (error) {
    return errorCode(error) === "ESRCH";
  }
  return false;
}
async function removeLockOwner(lockPath, owner) {
  if (owner) {
    await retryWindowsLockOperation(() => unlink(path.join(lockPath, owner))).catch((error) => {
      if (errorCode(error) !== "ENOENT") throw error;
    });
  }
  await retryWindowsLockOperation(async () => {
    try {
      await rmdir(lockPath);
    } catch (error) {
      if (isWindowsLockContention(error) && (await readdir(lockPath)).length > 0) return;
      throw error;
    }
  }).catch((error) => {
    if (!["ENOENT", "ENOTEMPTY", "EEXIST"].includes(errorCode(error) ?? "")) throw error;
  });
}
async function recoverDiskLock(lockPath) {
  try {
    const entries = await retryWindowsLockOperation(() => readdir(lockPath));
    if (entries.length > 1) return false;
    const match = entries[0]?.match(/^owner-(\d+)-[a-f0-9-]{36}$/);
    if (entries.length && (!match || !ownerExited(Number(match[1])))) return false;
    await removeLockOwner(lockPath, entries[0]);
    return true;
  } catch (error) {
    if (errorCode(error) === "ENOENT") return true;
    throw error;
  }
}
async function recoverLegacyLock(lockPath) {
  try {
    const info = await lstat(lockPath);
    if (!info.isFile()) return false;
    const raw = await readFile(lockPath, "utf8");
    try {
      const owner = JSON.parse(raw);
      if (!owner || typeof owner.token !== "string" || !ownerExited(owner.pid ?? 0)) return false;
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      if (Date.now() - info.mtimeMs < LEGACY_LOCK_GRACE_MS) return false;
    }
    const current = await lstat(lockPath);
    if (!current.isFile() || current.ino !== info.ino || current.mtimeMs !== info.mtimeMs || current.ctimeMs !== info.ctimeMs || current.size !== info.size)
      return false;
    await unlink(lockPath);
    return true;
  } catch (error) {
    if (errorCode(error) === "ENOENT") return true;
    throw error;
  }
}
async function withDiskLock(stateDir, fn, options = {}) {
  const timeoutMs = options.timeoutMs ?? 15e3;
  const pollMs = options.pollMs ?? 50;
  const lockPath = path.join(stateDir, "boop.lock");
  const gate = `${lockPath}.d`;
  const owner = `owner-${process.pid}-${randomUUID()}`;
  const staging = `${gate}.${owner}.tmp`;
  const deadline = performance.now() + timeoutMs;
  const checkDeadline = () => {
    if (performance.now() >= deadline) throw new Error(`Timed out waiting for lock: ${lockPath}`);
  };
  await mkdir(stateDir, { recursive: true });
  await mkdir(staging, { mode: 448 });
  try {
    await writeFile(path.join(staging, owner), JSON.stringify({ pid: process.pid, token: owner }), {
      flag: "wx",
      mode: 384
    });
    while (true) {
      try {
        await rename(staging, gate);
        break;
      } catch (error) {
        if (!["EEXIST", "ENOTEMPTY"].includes(errorCode(error) ?? "") && !isWindowsLockContention(error))
          throw error;
        checkDeadline();
        if (!await recoverDiskLock(gate)) await sleep(pollMs);
      }
    }
  } catch (error) {
    await removeLockOwner(staging, owner);
    throw error;
  }
  try {
    while (true) {
      try {
        await link(path.join(gate, owner), lockPath);
        break;
      } catch (error) {
        if (errorCode(error) !== "EEXIST") throw error;
        checkDeadline();
        if (!await recoverLegacyLock(lockPath)) await sleep(pollMs);
      }
    }
    try {
      return await fn();
    } finally {
      const raw = await readFile(lockPath, "utf8");
      if (JSON.parse(raw)?.token === owner) await unlink(lockPath);
    }
  } finally {
    await removeLockOwner(gate, owner);
  }
}

// src/providers/quota-store.ts
var DEFAULT_READING_MAX_AGE_MS = 6 * 60 * 60 * 1e3;
function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
function roundPercent(value) {
  return Math.round(value * 100) / 100;
}
function normalizeUsedPercent(value) {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  return value >= 0 && value <= 100 ? value : null;
}
function computePercentPair(usedPercent2) {
  const normalized = normalizeUsedPercent(usedPercent2);
  if (normalized === null) {
    return { usedPercent: null, remainingPercent: null };
  }
  return {
    usedPercent: normalized,
    remainingPercent: roundPercent(100 - normalized)
  };
}
function epochToIso(value, unit) {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return null;
  const ms = unit === "s" ? value * 1e3 : value;
  const date = new Date(ms);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}
function parseUpdatedAtMs(value) {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    return value > 1e12 ? value : value * 1e3;
  }
  if (typeof value === "string" && value.trim()) {
    const parsed = Date.parse(value);
    return Number.isNaN(parsed) ? null : parsed;
  }
  return null;
}
function getOrcaDataRoot(platform = process.platform, env = process.env, homeDir = os.homedir()) {
  if (env.ORCA_USER_DATA_PATH && path2.isAbsolute(env.ORCA_USER_DATA_PATH))
    return env.ORCA_USER_DATA_PATH;
  if (platform === "win32") {
    return env.APPDATA ? path2.join(env.APPDATA, "Orca") : path2.join(homeDir, "AppData", "Roaming", "Orca");
  }
  if (platform === "darwin") {
    return path2.join(homeDir, "Library", "Application Support", "Orca");
  }
  return env.XDG_CONFIG_HOME ? path2.join(env.XDG_CONFIG_HOME, "orca") : path2.join(homeDir, ".config", "orca");
}
function isSafeAccountId(accountId) {
  if (!accountId || accountId.length > 200) return false;
  if (accountId.startsWith("-")) return false;
  if (/[<>:"/\\|?*]/.test(accountId) || /[. ]$/.test(accountId) || [...accountId].some((character) => character.charCodeAt(0) < 32))
    return false;
  if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(accountId)) return false;
  if (accountId === "." || accountId === ".." || accountId.includes("..")) return false;
  return true;
}
function parseUsageReadingsJson(raw) {
  try {
    const parsed = JSON.parse(raw);
    if (!isRecord(parsed) || parsed.version !== 1 || !isRecord(parsed.series)) return null;
    const series = {};
    for (const [key, entry] of Object.entries(parsed.series)) {
      if (!isRecord(entry) || !Array.isArray(entry.points)) continue;
      const points = [];
      for (const tuple of entry.points) {
        if (!Array.isArray(tuple) || tuple.length < 2) continue;
        const ts = tuple[0];
        const used = tuple[1];
        const reset = tuple.length >= 3 ? tuple[2] : null;
        if (typeof ts !== "number" || !Number.isFinite(ts)) continue;
        if (typeof used !== "number" || !Number.isFinite(used)) continue;
        if (reset !== null && (typeof reset !== "number" || !Number.isFinite(reset))) continue;
        points.push([ts, used, reset]);
      }
      if (points.length === 0) continue;
      series[key] = {
        windowMinutes: typeof entry.windowMinutes === "number" && Number.isFinite(entry.windowMinutes) ? entry.windowMinutes : void 0,
        points
      };
    }
    return { version: 1, series };
  } catch {
    return null;
  }
}
function lookupFallbackWindow(readings, provider, accountId, windowName, nowMs, maxAgeMs = DEFAULT_READING_MAX_AGE_MS) {
  if (!readings) return null;
  const key = `local|${provider}|${accountId}|${windowName}`;
  const entry = readings.series[key];
  if (!entry || entry.points.length === 0) return null;
  const last = entry.points[entry.points.length - 1];
  const [timestampSeconds, usedRaw, resetEpochSeconds] = last;
  const updatedAtMs = timestampSeconds * 1e3;
  if (!Number.isFinite(updatedAtMs) || updatedAtMs <= 0) return null;
  if (updatedAtMs > nowMs + 12e4 || nowMs - updatedAtMs > maxAgeMs) return null;
  if (resetEpochSeconds !== null && resetEpochSeconds * 1e3 <= nowMs) return null;
  const { usedPercent: usedPercent2, remainingPercent } = computePercentPair(usedRaw);
  const isAntigravitySession = provider === "antigravity" && (windowName === "session" || windowName.endsWith("-5h"));
  const resetsAt = resetEpochSeconds !== null ? epochToIso(resetEpochSeconds, "s") : null;
  return {
    usedPercent: usedPercent2,
    remainingPercent,
    resetsAt: isAntigravitySession ? antigravitySessionReset(usedPercent2, resetsAt, updatedAtMs) : resetsAt,
    updatedAtMs
  };
}
function emptyWindow() {
  return { usedPercent: null, remainingPercent: null, resetsAt: null, updatedAtMs: null };
}
function antigravitySessionReset(usedPercent2, resetsAt, updatedAtMs) {
  const resetMs = parseMs(resetsAt);
  return (usedPercent2 === null || usedPercent2 === 0) && updatedAtMs !== null && resetMs !== null && resetMs - updatedAtMs >= IDLE_RESET_THRESHOLD_MS ? null : resetsAt;
}
function parseRateWindow(window, updatedAtMs, nowMs, isAntigravitySession = false) {
  if (!window || !isRecord(window)) return emptyWindow();
  const resetsAtMs = typeof window.resetsAt === "number" && Number.isFinite(window.resetsAt) && window.resetsAt > 0 ? window.resetsAt : null;
  if (resetsAtMs !== null && resetsAtMs <= nowMs) return emptyWindow();
  const { usedPercent: usedPercent2, remainingPercent } = computePercentPair(
    typeof window.usedPercent === "number" ? window.usedPercent : null
  );
  const resetsAt = resetsAtMs !== null ? epochToIso(resetsAtMs, "ms") : null;
  return {
    usedPercent: usedPercent2,
    remainingPercent,
    resetsAt: isAntigravitySession ? antigravitySessionReset(usedPercent2, resetsAt, updatedAtMs) : resetsAt,
    updatedAtMs
  };
}
async function readUsageReadings(dataRoot = getOrcaDataRoot()) {
  try {
    const filePath = path2.join(dataRoot, "orca-usage-readings.json");
    const raw = await readFile2(filePath, "utf8");
    return parseUsageReadingsJson(raw);
  } catch {
    return null;
  }
}
async function storedQuotaReadings(provider, stateDir = getStateDir(), accountId, points) {
  const dir = path2.join(stateDir, "quota");
  const file = path2.join(dir, `${provider}.json`);
  const read = async () => parseUsageReadingsJson(await readFile2(file, "utf8").catch(() => "")) ?? {
    version: 1,
    series: {}
  };
  const current = await read();
  if (!accountId || !points) return current;
  const updates = Object.entries(points).flatMap(([name, point]) => {
    const [observed, used, reset] = point;
    if (!/^(session|weekly|(?:gemini|3p)-(?:5h|weekly))$/.test(name)) return [];
    if (epochToIso(observed, "s") === null || used < 0 || used > 100 || !Number.isFinite(used))
      return [];
    if (reset !== null && epochToIso(reset, "s") === null) return [];
    const key = `local|${provider}|${accountId}|${name}`;
    return [[key, point]];
  });
  if (!updates.some(([key, point]) => point[0] > (current.series[key]?.points.at(-1)?.[0] ?? 0)))
    return current;
  return withDiskLock(dir, async () => {
    const snapshots = await read();
    let changed = false;
    for (const [key, point] of updates) {
      if (point[0] <= (snapshots.series[key]?.points.at(-1)?.[0] ?? 0)) continue;
      snapshots.series[key] = { points: [point] };
      changed = true;
    }
    if (changed) await atomicWriteJson(file, snapshots);
    return snapshots;
  });
}
async function saveQuotaProbe(account, windows, stateDir = getStateDir()) {
  if (!/^(codex|antigravity|claude)$/.test(account.provider) || !isSafeAccountId(account.accountId) || account.accountId.includes("|"))
    return;
  await storedQuotaReadings(account.provider, stateDir, account.accountId, windows);
}
async function readProviderSnapshots(providerId, list, stateDir = getStateDir(), nowMs = Date.now(), persist = true) {
  const provider = list.providers[providerId];
  if (!persist || !provider) return storedQuotaReadings(providerId, stateDir);
  const direct = list.rateLimits[providerId];
  let snapshots = await storedQuotaReadings(providerId, stateDir);
  for (const account of provider.accounts) {
    const accountId = account.id;
    if (!isSafeAccountId(accountId) || accountId.includes("|")) continue;
    const cached = list.accountRateLimits?.[providerId]?.[accountId];
    const current = provider.activeAccountId === accountId && direct?.usageMetadata?.readingAccount?.accountId === accountId ? direct : void 0;
    const limit = (parseUpdatedAtMs(cached?.updatedAt) ?? 0) > (parseUpdatedAtMs(current?.updatedAt) ?? 0) ? cached : current ?? cached;
    const updated = parseUpdatedAtMs(limit?.updatedAt);
    if (!limit || limit.usageMetadata?.readingAccount?.accountId !== accountId || limit.error || limit.status && limit.status !== "ok" || updated === null || updated > nowMs + 12e4 || nowMs - updated > DEFAULT_READING_MAX_AGE_MS)
      continue;
    const windows = new Map(limit.buckets?.map((bucket) => [bucket.id, bucket]));
    windows.set("session", { id: "session", ...limit.session });
    windows.set("weekly", { id: "weekly", ...limit.weekly });
    const points = {};
    for (const [name, window] of windows) {
      const used = normalizeUsedPercent(window.usedPercent);
      const reset = window.resetsAt ?? null;
      if (used === null || reset !== null && epochToIso(reset, "ms") === null) continue;
      points[name] = [updated / 1e3, used, reset === null ? null : reset / 1e3];
    }
    snapshots = await storedQuotaReadings(providerId, stateDir, accountId, points);
  }
  return snapshots;
}
function mergeQuotaReadings(history, snapshots) {
  const series = { ...history?.series };
  for (const [key, entry] of Object.entries(snapshots.series)) {
    const points = [...series[key]?.points ?? [], ...entry.points];
    points.sort((a, b) => a[0] - b[0]);
    series[key] = { points };
  }
  return { version: 1, series };
}

// src/core/os-scheduler.ts
var execFileAsync = promisify(execFile);
var WINDOWS_TASK_NAME = "Bloopie";
var LEGACY_WINDOWS_TASK_NAME = "OrcaBoop";
var LAUNCHD_LABEL = "dev.orca.boop";
var CRON_MARKER = "# bloopie";
var LEGACY_CRON_MARKER = "# orca-boop";
var WINDOWS_SCHEDULE_CONFIG = "windows-schedule.json";
var defaultRun = async (file, args, options) => {
  if (options?.input !== void 0) {
    const { spawn: spawn2 } = await import("node:child_process");
    return await new Promise((resolve, reject) => {
      const child = spawn2(file, args, {
        env: options.env ?? process.env,
        windowsHide: true,
        stdio: ["pipe", "pipe", "pipe"]
      });
      let stdout2 = "";
      let stderr = "";
      child.stdout.on("data", (chunk) => {
        stdout2 += chunk.toString("utf8");
      });
      child.stderr.on("data", (chunk) => {
        stderr += chunk.toString("utf8");
      });
      child.on("error", reject);
      child.on("close", (code) => {
        if (code === 0) resolve(stdout2);
        else reject(new Error(`${file} exited ${code}: ${stderr.trim() || stdout2.trim()}`));
      });
      const timer = setTimeout(() => {
        child.kill();
        reject(new Error(`${file} timed out`));
      }, 15e3);
      child.once("close", () => clearTimeout(timer));
      child.once("error", () => clearTimeout(timer));
      child.stdin.on("error", reject);
      child.stdin.end(options.input, "utf8");
    });
  }
  const { stdout } = await execFileAsync(file, args, {
    env: options?.env ?? process.env,
    windowsHide: true,
    timeout: 15e3,
    maxBuffer: 1024 * 1024
  });
  return stdout;
};
function assertSafePath(value, label) {
  if (!value || /[\0\r\n]/.test(value)) {
    throw new Error(`Invalid ${label} path`);
  }
}
function clampInterval(minutes) {
  if (!Number.isInteger(minutes) || minutes < 2 || minutes > 60) {
    throw new Error(`Invalid intervalMinutes: ${minutes}`);
  }
  return minutes;
}
function shellQuote(value) {
  return `'${value.replaceAll("'", "'\\''")}'`;
}
function posixQuote(value) {
  return shellQuote(value).replaceAll("%", "\\%");
}
function xmlEscape(value) {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("'", "&apos;");
}
function buildCronLine(options) {
  clampInterval(options.intervalMinutes);
  assertSafePath(options.nodePath, "node");
  assertSafePath(options.scriptPath, "script");
  assertSafePath(options.logPath, "log");
  return `* * * * * ${posixQuote(options.nodePath)} ${posixQuote(options.scriptPath)} >> ${posixQuote(options.logPath)} 2>&1 ${CRON_MARKER}`;
}
function isBloopieCronLine(line) {
  return line.trimEnd().endsWith(CRON_MARKER) || line.trimEnd().endsWith(LEGACY_CRON_MARKER);
}
function updateCrontab(existing, cronLine) {
  const kept = existing.replace(/\r?\n$/, "").split(/\r?\n/).filter((line) => !isBloopieCronLine(line));
  if (!existing) kept.pop();
  if (cronLine) kept.push(cronLine);
  return kept.length > 0 ? `${kept.join("\n")}
` : "";
}
function isMissingCrontab(error) {
  const { code, stderr } = error;
  if (code !== 1 || typeof stderr !== "string") return false;
  return /^(?:no crontab for [^\r\n]+|crontab: can't open '[^'\r\n]+': No such file or directory)$/.test(
    stderr.trim()
  );
}
function scheduleEnvironment(stateDir, platform, home) {
  const command = process.env.ORCA_CLI_COMMAND ?? "";
  return {
    BLOOPIE_STATE_DIR: stateDir,
    ORCA_CLI_COMMAND: command.includes(path3.sep) || command.includes("/") ? path3.resolve(command) : command,
    ORCA_USER_DATA_PATH: path3.resolve(
      process.env.ORCA_USER_DATA_PATH || getOrcaDataRoot(platform, process.env, home)
    ),
    PATH: (process.env.PATH ?? "").split(path3.delimiter).filter(Boolean).map((dir) => path3.resolve(dir)).join(path3.delimiter)
  };
}
function buildLaunchdPlist(options) {
  const interval = clampInterval(options.intervalMinutes);
  assertSafePath(options.nodePath, "node");
  assertSafePath(options.scriptPath, "script");
  assertSafePath(options.logPath, "log");
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    "<dict>",
    "  <key>Label</key>",
    `  <string>${xmlEscape(LAUNCHD_LABEL)}</string>`,
    "  <key>ProgramArguments</key>",
    "  <array>",
    `    <string>${xmlEscape(options.nodePath)}</string>`,
    `    <string>${xmlEscape(options.scriptPath)}</string>`,
    "  </array>",
    "  <key>StartInterval</key>",
    `  <integer>${interval * 60}</integer>`,
    "  <key>StandardOutPath</key>",
    `  <string>${xmlEscape(options.logPath)}</string>`,
    "  <key>StandardErrorPath</key>",
    `  <string>${xmlEscape(options.logPath)}</string>`,
    "  <key>RunAtLoad</key>",
    "  <false/>",
    "</dict>",
    "</plist>",
    ""
  ].join("\n");
}
function buildWindowsTaskArgs(options, configPath) {
  if (!options.enabled) {
    return {
      file: "schtasks",
      args: ["/Delete", "/F", "/TN", WINDOWS_TASK_NAME]
    };
  }
  const interval = clampInterval(options.intervalMinutes);
  const nodePath = options.nodePath ?? process.execPath;
  assertSafePath(nodePath, "node");
  assertSafePath(options.scriptPath, "script");
  if (configPath) assertSafePath(configPath, "schedule configuration");
  const script = [
    "$ErrorActionPreference = 'Stop'",
    "$action = New-ScheduledTaskAction -Execute $env:BLOOPIE_NODE -Argument $env:BLOOPIE_ARGS",
    "$trigger = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(1) -RepetitionInterval (New-TimeSpan -Minutes ([int]$env:BLOOPIE_INTERVAL))",
    `$settings = New-ScheduledTaskSettingsSet${options.wake ? " -WakeToRun -StartWhenAvailable" : ""}`,
    `Register-ScheduledTask -TaskName '${WINDOWS_TASK_NAME}' -Action $action -Trigger $trigger -Settings $settings -Force | Out-Null`
  ].join("; ");
  return {
    file: "powershell.exe",
    args: ["-NoProfile", "-NonInteractive", "-Command", script],
    env: {
      ...process.env,
      BLOOPIE_NODE: nodePath,
      BLOOPIE_ARGS: `"${options.scriptPath}"${configPath ? ` --schedule-config="${configPath}"` : ""}`,
      BLOOPIE_INTERVAL: String(interval)
    }
  };
}
async function syncOsSchedule(options, deps = {}) {
  const platform = deps.platform ?? process.platform;
  const home = deps.homeDir ?? homedir2();
  const run = deps.run ?? defaultRun;
  const writeText = deps.writeText ?? ((p, c) => writeFile2(p, c, "utf8"));
  const removeFile = deps.removeFile ?? ((p) => unlink2(p));
  const ensureDir = deps.ensureDir ?? (async (d) => {
    await mkdir2(d, { recursive: true });
  });
  try {
    let nodePath = options.nodePath ?? (options.enabled && process.versions.electron ? (await execFileAsync("node", ["-p", "process.execPath"], {
      windowsHide: true,
      timeout: 5e3
    })).stdout.replace(/\r?\n$/, "") : process.execPath);
    let logPath = options.logPath ?? path3.join(path3.dirname(options.scriptPath), "cli-boop.log");
    if (platform === "darwin") {
      const agentsDir = path3.join(home, "Library", "LaunchAgents");
      const plistPath = path3.join(agentsDir, `${LAUNCHD_LABEL}.plist`);
      if (!options.enabled) {
        try {
          await run("launchctl", ["unload", "-w", plistPath]);
        } catch {
        }
        try {
          await removeFile(plistPath);
        } catch (error) {
          if (error.code !== "ENOENT") throw error;
        }
        return { ok: true };
      }
      await ensureDir(agentsDir);
      if (await isOsScheduleEnabled(deps)) await run("launchctl", ["unload", "-w", plistPath]);
      await writeText(
        plistPath,
        buildLaunchdPlist({
          intervalMinutes: options.intervalMinutes,
          nodePath,
          scriptPath: options.scriptPath,
          logPath
        })
      );
      await run("launchctl", ["load", "-w", plistPath]);
      return { ok: true };
    }
    const stateDir = path3.resolve(options.stateDir ?? getStateDir(process.env, platform));
    if (options.enabled) {
      assertSafePath(nodePath, "node");
      assertSafePath(options.scriptPath, "script");
      assertSafePath(logPath, "log");
    }
    const scriptPath = path3.resolve(options.scriptPath);
    nodePath = path3.resolve(nodePath);
    logPath = path3.resolve(logPath);
    if (platform === "win32") {
      const configPath = path3.join(stateDir, WINDOWS_SCHEDULE_CONFIG);
      const cmd = buildWindowsTaskArgs({ ...options, nodePath, scriptPath }, configPath);
      if (options.enabled) {
        await atomicWriteJson(configPath, scheduleEnvironment(stateDir, platform, home));
        await run(cmd.file, cmd.args, cmd.env ? { env: cmd.env } : void 0);
      }
      try {
        await run("schtasks", ["/Delete", "/F", "/TN", LEGACY_WINDOWS_TASK_NAME]);
      } catch {
      }
      if (!options.enabled) {
        await run(cmd.file, cmd.args);
        await removeFile(configPath).catch((error) => {
          if (error.code !== "ENOENT") throw error;
        });
      }
      return { ok: true };
    }
    let existing = "";
    try {
      existing = await run("crontab", ["-l"], { env: { ...process.env, LC_ALL: "C" } });
    } catch (error) {
      if (!isMissingCrontab(error)) throw error;
    }
    const launcher = path3.join(path3.dirname(logPath), "cron-poll.sh");
    let line = null;
    if (options.enabled) {
      const environment = Object.entries(scheduleEnvironment(stateDir, platform, home)).map(
        ([name, value]) => `export ${name}=${shellQuote(value)}`
      );
      line = buildCronLine({
        intervalMinutes: options.intervalMinutes,
        nodePath: "/bin/sh",
        scriptPath: launcher,
        logPath
      });
      await ensureDir(path3.dirname(launcher));
      await (deps.writeText ?? atomicWriteText)(
        launcher,
        [
          "#!/bin/sh",
          ...environment,
          `exec ${shellQuote(nodePath)} ${shellQuote(scriptPath)} --cron`,
          ""
        ].join("\n")
      );
    }
    const updated = updateCrontab(existing, line);
    if (updated !== existing) await run("crontab", ["-"], { input: updated });
    for (const file of options.enabled ? ["cron-launch.sh"] : ["cron-launch.sh", "cron-poll.sh"]) {
      try {
        await removeFile(path3.join(path3.dirname(logPath), file));
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
      }
    }
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}
async function isOsScheduleEnabled(deps = {}) {
  const platform = deps.platform ?? process.platform;
  const home = deps.homeDir ?? homedir2();
  const run = deps.run ?? defaultRun;
  const readText = deps.readText ?? ((p) => readFile3(p, "utf8"));
  try {
    if (platform === "win32") {
      await run("schtasks", ["/Query", "/TN", WINDOWS_TASK_NAME]);
      return true;
    }
    if (platform === "darwin") {
      const plistPath = path3.join(home, "Library", "LaunchAgents", `${LAUNCHD_LABEL}.plist`);
      const text = await readText(plistPath);
      return text.includes(LAUNCHD_LABEL);
    }
    const crontab = await run("crontab", ["-l"]);
    return crontab.split(/\r?\n/).some(isBloopieCronLine);
  } catch {
    return false;
  }
}

// src/providers/orca-cli.ts
import { execFile as execFile2 } from "node:child_process";
import { constants, realpathSync, statSync } from "node:fs";
import { access, mkdtemp, rm } from "node:fs/promises";
import os2 from "node:os";
import path4 from "node:path";
import { setTimeout as delay } from "node:timers/promises";

// src/providers/snapshot-builder.ts
function lookupAntigravityHistory(readings, accountId, nowMs) {
  function lookup(windowName) {
    const points = readings?.series[`local|antigravity|${accountId}|${windowName}`]?.points;
    let latestTimestamp = 0;
    let latest;
    for (const [timestamp, usedPercent2, reset] of points ?? []) {
      if (timestamp <= latestTimestamp || timestamp * 1e3 > nowMs) continue;
      const updatedAt = epochToIso(timestamp, "s");
      const { remainingPercent } = computePercentPair(usedPercent2);
      if (remainingPercent === null || updatedAt === null) continue;
      latestTimestamp = timestamp;
      const resetsAt = reset === null ? null : epochToIso(reset, "s");
      latest = { remainingPercent, updatedAt, ...resetsAt ? { resetsAt } : {} };
    }
    return latest;
  }
  for (const [bucket, poolLabel] of [
    ["gemini", "Gemini"],
    ["3p", "Claude / GPT"]
  ]) {
    const fiveHour = lookup(`${bucket}-5h`);
    const weekly = lookup(`${bucket}-weekly`);
    if (fiveHour || weekly) return { poolLabel, fiveHour, weekly };
  }
}
function buildProviderSnapshots(options) {
  const nowMs = options.nowMs ?? Date.now();
  const maxAgeMs = options.maxReadingAgeMs ?? DEFAULT_READING_MAX_AGE_MS;
  const weeklyMaxAgeMs = Math.min(maxAgeMs, WEEKLY_READING_MAX_AGE_MS);
  const fetchedAt = new Date(nowMs).toISOString();
  if (!options.listResult) {
    return [];
  }
  const providerEntry = options.listResult.providers[options.provider];
  if (!providerEntry || providerEntry.accounts.length === 0) {
    return [];
  }
  const activeId = providerEntry.activeAccountId ?? providerEntry.selectedAccountId ?? null;
  const providerLimit = options.listResult.rateLimits[options.provider] ?? null;
  const accountLimits = options.listResult.accountRateLimits?.[options.provider];
  return providerEntry.accounts.map((account) => {
    const direct = providerLimit?.usageMetadata?.readingAccount?.accountId === account.id ? providerLimit : null;
    const cached = accountLimits?.[account.id] ?? null;
    const rateLimit = (parseUpdatedAtMs(cached?.updatedAt) ?? 0) > (parseUpdatedAtMs(direct?.updatedAt) ?? 0) ? cached : direct ?? cached;
    const rateLimitUpdatedMs = parseUpdatedAtMs(rateLimit?.updatedAt);
    const rateLimitError = rateLimit?.error || (rateLimit?.status && rateLimit.status !== "ok" ? "Quota reading is unavailable" : void 0);
    const rateLimitIsFresh = rateLimitUpdatedMs !== null && rateLimitUpdatedMs <= nowMs + 12e4 && nowMs - rateLimitUpdatedMs <= maxAgeMs;
    const weeklyLimitIsFresh = rateLimitIsFresh && rateLimitUpdatedMs !== null && nowMs - rateLimitUpdatedMs <= weeklyMaxAgeMs;
    const isReadingMatch = rateLimit !== null && rateLimit.usageMetadata?.readingAccount?.accountId === account.id;
    const lookupFallback = (windowName, ageMs = windowName.endsWith("weekly") ? weeklyMaxAgeMs : maxAgeMs) => lookupFallbackWindow(
      options.readings,
      options.provider,
      account.id,
      windowName,
      nowMs,
      ageMs
    );
    let fiveHour = emptyWindow();
    let weekly = emptyWindow();
    let readError = options.listError;
    if (isReadingMatch && rateLimit) {
      if (rateLimitError) {
        readError = rateLimitError;
      } else if (!rateLimitIsFresh) {
        if (options.provider !== "antigravity") readError = "Quota reading is stale";
      } else {
        fiveHour = parseRateWindow(
          rateLimit.session,
          rateLimitUpdatedMs,
          nowMs,
          options.provider === "antigravity"
        );
        if (weeklyLimitIsFresh)
          weekly = parseRateWindow(rateLimit.weekly, rateLimitUpdatedMs, nowMs);
      }
    }
    const cachedFiveHour = lookupFallback("session");
    const cachedWeekly = lookupFallback("weekly");
    if (cachedFiveHour && (fiveHour.usedPercent === null && fiveHour.resetsAt === null || (cachedFiveHour.updatedAtMs ?? 0) >= (fiveHour.updatedAtMs ?? 0)))
      fiveHour = cachedFiveHour;
    if (cachedWeekly && (weekly.usedPercent === null || (cachedWeekly.updatedAtMs ?? 0) >= (weekly.updatedAtMs ?? 0)))
      weekly = cachedWeekly;
    if (readError && !options.listError && ((cachedFiveHour?.updatedAtMs ?? 0) > (rateLimitUpdatedMs ?? 0) || (cachedWeekly?.updatedAtMs ?? 0) > (rateLimitUpdatedMs ?? 0) || readError === "Quota reading is stale" && (cachedFiveHour || cachedWeekly)))
      readError = void 0;
    const matchingRateLimit = isReadingMatch && rateLimitIsFresh && !rateLimitError ? rateLimit : null;
    const modelPools = options.buildModelPools?.({
      account,
      matchingRateLimit: matchingRateLimit && !weeklyLimitIsFresh ? {
        ...matchingRateLimit,
        weekly: null,
        buckets: matchingRateLimit.buckets?.filter((bucket) => !bucket.id.endsWith("weekly"))
      } : matchingRateLimit,
      lookupFallback,
      availableModels: options.availableModels,
      defaultFiveHour: fiveHour,
      defaultWeekly: weekly
    });
    const defaultPool = modelPools?.[0];
    if (defaultPool && (defaultPool.poolId === "gemini" || fiveHour.usedPercent === null && fiveHour.resetsAt === null && weekly.usedPercent === null && weekly.resetsAt === null)) {
      const fromPool = (remainingPercent, resetsAt) => ({
        usedPercent: remainingPercent === null ? null : roundPercent(100 - remainingPercent),
        remainingPercent,
        resetsAt,
        updatedAtMs: null
      });
      fiveHour = fromPool(defaultPool.fiveHourRemainingPercent, defaultPool.fiveHourResetsAt);
      const weeklyName = defaultPool.poolId === "gemini" ? "gemini-weekly" : "3p-weekly";
      const directWeekly = weeklyLimitIsFresh ? parseRateWindow(
        matchingRateLimit?.buckets?.find((bucket) => bucket.id === weeklyName),
        rateLimitUpdatedMs,
        nowMs
      ) : null;
      const poolWeekly = lookupFallback(weeklyName);
      weekly = {
        ...fromPool(defaultPool.weeklyRemainingPercent, defaultPool.weeklyResetsAt),
        updatedAtMs: defaultPool.weeklyRemainingPercent === null ? null : Math.max(
          poolWeekly?.updatedAtMs ?? 0,
          directWeekly?.remainingPercent != null ? directWeekly.updatedAtMs ?? 0 : 0
        )
      };
    }
    if (!readError && fiveHour.usedPercent === null && fiveHour.resetsAt === null && weekly.remainingPercent === null) {
      readError = "No fresh quota reading available";
    }
    const label = account.workspaceLabel?.trim() || account.email?.trim() || account.id;
    const profileDir = options.resolveProfileDir(account);
    const weeklyNames = ["weekly"];
    if (options.provider === "antigravity") {
      if (defaultPool?.poolId !== "gemini") weeklyNames.unshift("3p-weekly");
      if (defaultPool?.poolId !== "claude-gpt") weeklyNames.unshift("gemini-weekly");
    }
    const weeklyHistory = weekly.remainingPercent === null ? weeklyNames.map((name) => lookupFallback(name, Number.POSITIVE_INFINITY)).find((window) => window?.resetsAt) : null;
    const weeklyLastResetAt = weekly.remainingPercent === null && !weeklyHistory ? weeklyNames.map((name) => {
      const point = options.readings?.series[`local|${options.provider}|${account.id}|${name}`]?.points.at(-1);
      const reset = point?.[2];
      return reset && point[0] * 1e3 <= nowMs && reset * 1e3 <= nowMs ? epochToIso(reset, "s") : null;
    }).find(Boolean) : null;
    const isActiveInOrca = activeId === account.id;
    const hasNoCurrentQuota = fiveHour.remainingPercent === null && fiveHour.resetsAt === null && weekly.remainingPercent === null && weekly.resetsAt === null;
    const antigravityHistory = options.provider === "antigravity" && (!isActiveInOrca || hasNoCurrentQuota) ? lookupAntigravityHistory(options.readings, account.id, nowMs) : void 0;
    const lastKnownQuota = options.provider === "antigravity" && hasNoCurrentQuota ? antigravityHistory : weeklyHistory?.resetsAt && weeklyHistory.remainingPercent !== null && weeklyHistory.updatedAtMs !== null && weeklyHistory.updatedAtMs <= nowMs ? {
      weekly: {
        remainingPercent: weeklyHistory.remainingPercent,
        updatedAt: new Date(weeklyHistory.updatedAtMs).toISOString(),
        resetsAt: weeklyHistory.resetsAt
      }
    } : void 0;
    return {
      provider: options.provider,
      accountId: account.id,
      label,
      email: account.email?.trim() || void 0,
      isActiveInOrca,
      profileDir,
      ...options.provider === "codex" && account.workspaceAccountId?.trim() ? { workspaceAccountId: account.workspaceAccountId.trim() } : {},
      fiveHourUsedPercent: fiveHour.usedPercent,
      fiveHourRemainingPercent: fiveHour.remainingPercent,
      fiveHourResetsAt: fiveHour.resetsAt,
      weeklyUsedPercent: weekly.usedPercent,
      weeklyRemainingPercent: weekly.remainingPercent,
      weeklyResetsAt: weekly.resetsAt,
      ...weekly.remainingPercent !== null && weekly.updatedAtMs ? { weeklyReadAt: new Date(weekly.updatedAtMs).toISOString() } : {},
      ...weeklyLastResetAt ? { weeklyLastResetAt } : {},
      effectiveRemainingPercent: computeEffectiveRemaining(
        fiveHour.remainingPercent,
        weekly.remainingPercent
      ),
      ...lastKnownQuota ? { lastKnownQuota } : {},
      ...!isActiveInOrca && antigravityHistory?.poolLabel === "Gemini" ? {
        quotaEstimate: {
          fiveHour: antigravityHistory.fiveHour,
          weekly: antigravityHistory.weekly
        }
      } : {},
      modelPools,
      availableModels: options.availableModels,
      fetchedAt,
      readError
    };
  });
}

// src/providers/orca-cli.ts
var DEFAULT_CLI_TIMEOUT_MS = 2e4;
var DEFAULT_LIST_CACHE_TTL_MS = 2e3;
var MAX_OUTPUT_BYTES = 2 * 1024 * 1024;
function isVaultPath(targetPath) {
  const segments = path4.normalize(targetPath).split(/[\\/]+/);
  return segments.some((segment) => segment.toLowerCase() === "vault");
}
function resolvePathInside(baseDir, ...segments) {
  if (!baseDir || segments.some((s) => !s || s.includes("\0"))) return null;
  const resolvedBase = path4.resolve(baseDir);
  const resolvedTarget = path4.resolve(resolvedBase, ...segments);
  const relative = path4.relative(resolvedBase, resolvedTarget);
  if (!relative || relative.startsWith("..") || path4.isAbsolute(relative)) return null;
  return resolvedTarget;
}
function verifyProfileDir(dir, allowedBaseDir) {
  if (!dir || typeof dir !== "string" || dir.includes("\0")) return null;
  if (!path4.isAbsolute(dir)) return null;
  if (isVaultPath(dir)) return null;
  const resolved = path4.resolve(dir);
  try {
    const real = realpathSync(resolved);
    if (isVaultPath(real) || !statSync(real).isDirectory()) return null;
    if (allowedBaseDir) {
      const relative = path4.relative(realpathSync(allowedBaseDir), real);
      if (!relative || relative.startsWith("..") || path4.isAbsolute(relative)) return null;
    }
    return real;
  } catch {
    return null;
  }
}
function resolveAccountProfileDir(provider, accountId, explicitProfileDir, dataRoot = getOrcaDataRoot()) {
  if (explicitProfileDir) {
    const verifiedExplicit = verifyProfileDir(explicitProfileDir);
    if (verifiedExplicit) return verifiedExplicit;
  }
  if (!isSafeAccountId(accountId)) return null;
  if (provider === "codex") {
    const base = path4.join(dataRoot, "codex-accounts");
    const candidate = resolvePathInside(base, accountId, "home");
    return candidate ? verifyProfileDir(candidate, base) : null;
  }
  if (provider === "claude") {
    const base = path4.join(dataRoot, "claude-accounts");
    const homeCandidate = resolvePathInside(base, accountId, "home");
    if (homeCandidate) {
      const verifiedHome = verifyProfileDir(homeCandidate, base);
      if (verifiedHome) return verifiedHome;
    }
    const directCandidate = resolvePathInside(base, accountId);
    return directCandidate ? verifyProfileDir(directCandidate, base) : null;
  }
  return null;
}
function parseRateLimit(limitValue) {
  const buckets = [];
  if (Array.isArray(limitValue.buckets)) {
    for (const item of limitValue.buckets) {
      if (!isRecord(item) || typeof item.id !== "string") continue;
      buckets.push({
        id: item.id,
        group: typeof item.group === "string" ? item.group : void 0,
        usedPercent: typeof item.usedPercent === "number" ? item.usedPercent : null,
        resetsAt: typeof item.resetsAt === "number" ? item.resetsAt : null,
        windowMinutes: typeof item.windowMinutes === "number" ? item.windowMinutes : null
      });
    }
  }
  const usageMeta = isRecord(limitValue.usageMetadata) ? limitValue.usageMetadata : null;
  const readingAcc = usageMeta && isRecord(usageMeta.readingAccount) ? usageMeta.readingAccount : null;
  const activeIdentity = usageMeta && isRecord(usageMeta.account) ? usageMeta.account : null;
  const accountId = readingAcc?.accountId ?? activeIdentity?.id;
  return {
    session: isRecord(limitValue.session) ? limitValue.session : null,
    weekly: isRecord(limitValue.weekly) ? limitValue.weekly : null,
    updatedAt: typeof limitValue.updatedAt === "number" || typeof limitValue.updatedAt === "string" ? limitValue.updatedAt : null,
    error: typeof limitValue.error === "string" ? limitValue.error : null,
    status: typeof limitValue.status === "string" ? limitValue.status : null,
    usageMetadata: typeof accountId === "string" ? {
      readingAccount: {
        accountId
      }
    } : null,
    buckets: buckets.length > 0 ? buckets : null
  };
}
function parseAccountListJson(raw) {
  try {
    const parsed = JSON.parse(raw);
    if (!isRecord(parsed) || parsed.ok !== true || !isRecord(parsed.result)) return null;
    const result = parsed.result;
    const providers = {};
    const rateLimits = {};
    const rawRateLimits = isRecord(result.rateLimits) ? result.rateLimits : {};
    for (const [provider, limitValue] of Object.entries(rawRateLimits)) {
      if (isRecord(limitValue)) rateLimits[provider] = parseRateLimit(limitValue);
    }
    const accountRateLimits = {};
    for (const [provider, field] of Object.entries({
      codex: "inactiveCodexAccounts",
      claude: "inactiveClaudeAccounts",
      antigravity: "antigravityAccounts"
    })) {
      const rows = rawRateLimits[field];
      if (!Array.isArray(rows)) continue;
      const byAccount = /* @__PURE__ */ Object.create(null);
      for (const row of rows) {
        if (!isRecord(row) || typeof row.accountId !== "string" || !isSafeAccountId(row.accountId) || !isRecord(row.rateLimits))
          continue;
        const reading = parseRateLimit(row.rateLimits);
        const identity = reading.usageMetadata?.readingAccount?.accountId;
        if (identity && identity !== row.accountId) continue;
        byAccount[row.accountId] = {
          ...reading,
          usageMetadata: { readingAccount: { accountId: row.accountId } }
        };
      }
      accountRateLimits[provider] = byAccount;
    }
    for (const [key, value] of Object.entries(result)) {
      if (key === "rateLimits" || !isRecord(value) || !Array.isArray(value.accounts)) continue;
      const accounts = [];
      for (const item of value.accounts) {
        if (!isRecord(item) || typeof item.id !== "string" || !isSafeAccountId(item.id)) continue;
        accounts.push({
          id: item.id,
          email: typeof item.email === "string" ? item.email : void 0,
          managedHomeRuntime: typeof item.managedHomeRuntime === "string" ? item.managedHomeRuntime : void 0,
          workspaceLabel: typeof item.workspaceLabel === "string" ? item.workspaceLabel : void 0,
          workspaceAccountId: typeof item.workspaceAccountId === "string" ? item.workspaceAccountId : void 0,
          profileDir: typeof item.profileDir === "string" ? item.profileDir : void 0
        });
      }
      providers[key] = {
        accounts,
        activeAccountId: typeof value.activeAccountId === "string" ? value.activeAccountId : null,
        selectedAccountId: typeof value.selectedAccountId === "string" ? value.selectedAccountId : null
      };
    }
    return { providers, rateLimits, accountRateLimits };
  } catch {
    return null;
  }
}
function parseModelsJson(raw) {
  try {
    const parsed = JSON.parse(raw);
    if (!isRecord(parsed) || parsed.ok !== true || !isRecord(parsed.result)) return [];
    const rawModels = parsed.result.models;
    if (!Array.isArray(rawModels)) return [];
    const models = [];
    for (const item of rawModels) {
      if (!isRecord(item) || typeof item.id !== "string" || !item.id.trim()) continue;
      const efforts = [];
      if (Array.isArray(item.efforts)) {
        for (const effort of item.efforts) {
          if (isRecord(effort) && typeof effort.value === "string" && effort.value.trim()) {
            efforts.push({ value: effort.value });
          }
        }
      }
      models.push({
        id: item.id,
        label: typeof item.label === "string" ? item.label : void 0,
        efforts: efforts.length > 0 ? efforts : void 0
      });
    }
    return models;
  } catch {
    return [];
  }
}
function mapCatalogModelToCli(modelId, models, preferredEffort = "low") {
  const match = models.find((model) => model.id === modelId);
  if (!match?.efforts || match.efforts.length === 0) return modelId;
  if (modelId.endsWith(`-${preferredEffort}`)) return modelId;
  const chosen = match.efforts.find((effort) => effort.value === preferredEffort) ?? match.efforts[0];
  return chosen ? `${modelId}-${chosen.value}` : modelId;
}
var LIGHT_MODEL_HINTS = [
  "flash-lite",
  "flash",
  "mini",
  "haiku",
  "helium",
  "nano",
  "lite",
  "small"
];
function pickLightestModel(models, provider) {
  if (models.length === 0) return void 0;
  const normalized = models.map((model) => ({
    id: model.id,
    lower: model.id.toLowerCase()
  }));
  for (const hint of LIGHT_MODEL_HINTS) {
    const found = normalized.find((model) => model.lower.includes(hint));
    if (found) {
      return provider === "antigravity" ? mapCatalogModelToCli(found.id, models, "low") : found.id;
    }
  }
  const fallback = models[0].id;
  return provider === "antigravity" ? mapCatalogModelToCli(fallback, models, "low") : fallback;
}
function sanitizeExtraArgs(extraArgs) {
  if (!extraArgs || extraArgs.length === 0) return [];
  return extraArgs.filter((arg) => typeof arg === "string" && !arg.includes("\0"));
}
async function resolveExecutable(command) {
  if (command.includes(path4.sep) || command.includes("/")) {
    try {
      await access(command, constants.X_OK);
      return command;
    } catch {
      return null;
    }
  }
  const pathEnv = process.env.PATH ?? "";
  const dirs = pathEnv.split(path4.delimiter).filter(Boolean);
  const extensions = process.platform === "win32" && !/\.(exe|com)$/i.test(command) ? [".exe", ".com"] : [""];
  for (const dir of dirs) {
    for (const ext of extensions) {
      const candidate = path4.join(dir, `${command}${ext}`);
      try {
        await access(candidate, process.platform === "win32" ? constants.F_OK : constants.X_OK);
        if (statSync(candidate).isFile()) return candidate;
      } catch {
      }
    }
  }
  return null;
}
async function resolveOrcaExecutable() {
  const configured = process.env.ORCA_CLI_COMMAND;
  if (configured) {
    const isLinuxShim = process.platform === "linux" && path4.basename(configured) === "orca" && path4.basename(path4.dirname(configured)) === "linux-orca-cli-shim";
    if (!isLinuxShim) {
      const executable = await resolveExecutable(configured);
      if (executable) return executable;
    }
  }
  if (process.platform === "linux") {
    for (const candidate of [
      path4.join(os2.homedir(), ".local", "bin", "orca-ide"),
      "orca-ide",
      path4.join(getOrcaDataRoot(), "linux-orca-cli-shim", "orca")
    ]) {
      const executable = await resolveExecutable(candidate);
      if (executable) return executable;
    }
    return null;
  }
  return await resolveExecutable("orca-ide") ?? await resolveExecutable("orca");
}
async function resolveCliInvocation(command) {
  const executable = command === "orca" ? await resolveOrcaExecutable() : await resolveExecutable(command);
  if (executable) return { executable, prefix: [] };
  if (process.platform !== "win32") return null;
  const packageEntry = command === "codex" ? ["@openai", "codex", "bin", "codex.js"] : command === "claude" ? ["@anthropic-ai", "claude-code", "cli.js"] : null;
  if (!packageEntry) return null;
  const node = await resolveExecutable("node");
  if (!node) return null;
  for (const directory of (process.env.PATH ?? "").split(path4.delimiter).filter(Boolean)) {
    const entry = path4.join(directory, "node_modules", ...packageEntry);
    try {
      if (statSync(entry).isFile()) return { executable: node, prefix: [entry] };
    } catch {
    }
  }
  return null;
}
async function isCommandInstalled(command) {
  return await resolveCliInvocation(command) !== null;
}
async function runCli(command, args, options = {}) {
  const invocation = await resolveCliInvocation(command);
  if (!invocation) return { ok: false, stdout: "", error: `${command} CLI missing from PATH` };
  const { executable, prefix } = invocation;
  const childEnv = command === "orca" ? { ...process.env, ...options.env, ORCA_CLI_COMMAND: void 0, ORCA_CLI_HANDOFF: void 0 } : options.env;
  return new Promise((resolve) => {
    const child = execFile2(
      executable,
      [...prefix, ...args],
      {
        ...options,
        ...childEnv ? { env: childEnv } : {},
        timeout: options.timeoutMs ?? DEFAULT_CLI_TIMEOUT_MS,
        killSignal: "SIGKILL",
        windowsHide: true,
        maxBuffer: MAX_OUTPUT_BYTES,
        encoding: "utf8"
      },
      (error, stdout, stderr) => resolve(
        error ? {
          ok: false,
          stdout: "",
          error: error.killed ? `${command} timed out` : `${command} failed (${error.code ?? "unknown"})${stderr?.trim() ? `: ${stderr.trim().slice(0, 400)}` : ""}`
        } : { ok: true, stdout }
      )
    );
    child.stdin?.on("error", () => void 0);
    child.stdin?.end();
  });
}
async function withTempCwd(fn) {
  const dir = await mkdtemp(path4.join(os2.tmpdir(), "bloopie-"));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => void 0);
  }
}
var cachedList = null;
var inFlightList = null;
function invalidateAccountListCache() {
  cachedList = null;
  inFlightList = null;
}
async function fetchOrcaAccountList(options) {
  const now = Date.now();
  if (!options?.forceRefresh && cachedList && now - cachedList.at < DEFAULT_LIST_CACHE_TTL_MS) {
    return cachedList.result;
  }
  if (!options?.forceRefresh && inFlightList) {
    return inFlightList;
  }
  const request = (async () => {
    const list = () => runCli("orca", ["account", "list", "--json"], {
      timeoutMs: options?.timeoutMs ?? DEFAULT_CLI_TIMEOUT_MS
    });
    let res = await list();
    if (!res.ok && res.error && /failed \(\d+\)$/.test(res.error)) {
      await delay(300);
      res = await list();
    }
    if (!res.ok) {
      return { data: null, error: res.error || "Failed to list Orca accounts" };
    }
    const parsed = parseAccountListJson(res.stdout);
    if (!parsed) {
      return { data: null, error: "Invalid JSON from orca account list --json" };
    }
    return { data: parsed };
  })();
  inFlightList = request;
  try {
    const result = await request;
    if (result.data && inFlightList === request) cachedList = { at: Date.now(), result };
    return result;
  } finally {
    if (inFlightList === request) {
      inFlightList = null;
    }
  }
}
async function fetchOrcaModelCatalog(agentId, timeoutMs = DEFAULT_CLI_TIMEOUT_MS) {
  if (!/^[a-z][a-z0-9-]*$/.test(agentId)) return [];
  const res = await runCli("orca", ["agent", "models", "--agent", agentId, "--json"], {
    timeoutMs
  });
  if (!res.ok) return [];
  return parseModelsJson(res.stdout);
}
async function selectOrcaAccount(agentId, accountId, timeoutMs = DEFAULT_CLI_TIMEOUT_MS) {
  if (!/^[a-z][a-z0-9-]*$/.test(agentId)) {
    return { ok: false, error: `Invalid provider id: ${agentId}` };
  }
  if (!isSafeAccountId(accountId)) {
    return { ok: false, error: "Invalid account id" };
  }
  if (agentId === "antigravity" || agentId === "claude" || agentId === "codex") {
    const { data } = await fetchOrcaAccountList({ forceRefresh: true, timeoutMs });
    if (data) await readProviderSnapshots(agentId, data).catch(() => void 0);
  }
  const res = await runCli(
    "orca",
    ["account", "select", "--agent", agentId, "--account", accountId],
    { timeoutMs }
  );
  invalidateAccountListCache();
  if (!res.ok) {
    return { ok: false, error: res.error || "Failed to switch account in Orca" };
  }
  return { ok: true };
}
function createAdapter(id, displayName, command, args, profileEnv, buildModelPools) {
  let catalog = [];
  let loading;
  let catalogReadAt = 0;
  function listAvailableModels() {
    if (Date.now() - catalogReadAt < (catalog.length ? 5 : 1) * 6e4)
      return Promise.resolve(catalog.map((model) => model.id));
    loading ??= fetchOrcaModelCatalog(id).then((models) => {
      if (models.length) catalog = models;
      catalogReadAt = Date.now();
      return catalog.map((model) => model.id);
    }).finally(() => {
      loading = void 0;
    });
    return loading;
  }
  return {
    id,
    displayName,
    listAvailableModels,
    isInstalled: () => isCommandInstalled(command),
    supportsIsolatedProfile: () => Boolean(profileEnv),
    switchAccount: (accountId) => selectOrcaAccount(id, accountId),
    async fetchAccounts(options) {
      const [list, readings, availableModels] = await Promise.all([
        fetchOrcaAccountList(),
        options?.readings ?? readUsageReadings(),
        listAvailableModels()
      ]);
      const listResult = list.data;
      if (!listResult) throw new Error(list.error ?? "Unable to list Orca accounts");
      const snapshots = await readProviderSnapshots(
        id,
        listResult,
        void 0,
        void 0,
        options?.persistQuota
      ).catch(() => {
        console.warn(`Bloopie could not save the ${id} quota snapshot`);
        return storedQuotaReadings(id);
      });
      const quotaReadings = mergeQuotaReadings(readings, snapshots);
      return buildProviderSnapshots({
        provider: id,
        listResult,
        readings: quotaReadings,
        availableModels,
        buildModelPools,
        resolveProfileDir: (account) => profileEnv && account.managedHomeRuntime !== "wsl" ? resolveAccountProfileDir(id, account.id, account.profileDir) ?? void 0 : void 0
      });
    },
    async sendBoop(account, options) {
      const start = Date.now();
      const base = {
        provider: id,
        accountId: account.accountId,
        executedAt: new Date(start).toISOString()
      };
      const env = { ...process.env };
      if (profileEnv) {
        const dir = verifyProfileDir(account.profileDir);
        if (!dir)
          return { ...base, status: "skipped", reason: "no_verified_profile", durationMs: 0 };
        const authKeys = /* @__PURE__ */ new Set([
          "OPENAI_API_KEY",
          "CODEX_API_KEY",
          "OPENAI_BASE_URL",
          "OPENAI_API_BASE",
          "OPENAI_ORG_ID",
          "OPENAI_ORGANIZATION",
          "OPENAI_PROJECT_ID",
          "OPENAI_PROJECT",
          "CODEX_AUTH_TOKEN",
          "CHATGPT_ACCESS_TOKEN",
          "AZURE_OPENAI_API_KEY",
          "ANTHROPIC_API_KEY",
          "ANTHROPIC_AUTH_TOKEN",
          "CLAUDE_CODE_OAUTH_TOKEN",
          "ANTHROPIC_BASE_URL"
        ]);
        for (const name of Object.keys(env)) {
          const normalized = process.platform === "win32" ? name.toUpperCase() : name;
          if (authKeys.has(normalized) || normalized === profileEnv) delete env[name];
        }
        env[profileEnv] = dir;
      } else {
        const { data } = await fetchOrcaAccountList({ forceRefresh: true });
        if (!account.isActiveInOrca || data?.providers[id]?.activeAccountId !== account.accountId)
          return { ...base, status: "skipped", reason: "no_verified_profile", durationMs: 0 };
      }
      const chosen = options.model && options.model !== "auto-lightest" ? options.model : id === "claude" ? "haiku" : pickLightestModel(catalog, id);
      const model = chosen?.startsWith("custom:") ? chosen.slice(7) : chosen && id === "antigravity" ? mapCatalogModelToCli(chosen, catalog) : chosen;
      const result = await withTempCwd(
        (cwd) => runCli(command, args(options.prompt, model, sanitizeExtraArgs(options.extraArgs)), {
          cwd,
          env,
          timeoutMs: options.timeoutMs
        })
      );
      if (id === "antigravity") invalidateAccountListCache();
      return {
        ...base,
        status: result.ok ? "booped" : "failed",
        reason: result.error,
        modelUsed: model,
        durationMs: Date.now() - start
      };
    }
  };
}

// src/core/quota-refresh.ts
function quotaRefreshAt(account, attempt) {
  const readAt = parseMs(account.weeklyReadAt);
  const deadline = readAt === null ? 0 : Math.min(readAt + WEEKLY_READING_MAX_AGE_MS, parseMs(account.weeklyResetsAt) ?? Infinity);
  return Math.max(deadline, attempt?.retryAt ?? 0);
}
function quotaAttemptAfter(now, foundWeekly, previous) {
  if (foundWeekly) return { failures: 0, retryAt: now + 6e4 };
  const failures = (previous?.failures ?? 0) + 1;
  return { failures, retryAt: now + (failures === 1 ? 30 : 120) * 6e4 };
}

// src/core/scheduler.ts
function shouldStaggerBoop(account, accounts, ledger, now, staggeredBoopMinutes) {
  if (account.isShared || staggeredBoopMinutes <= 0) return false;
  const cutoff = now - staggeredBoopMinutes * 6e4;
  return accounts.some((other) => {
    if (other.provider !== account.provider || other.isShared || other.accountId === account.accountId)
      return false;
    const record = ledger[accountKey(other)];
    return !!record && record.lastBoopAt > cutoff;
  });
}
var MAX_TIMEOUT_MS = 2147483647;
function computeNextTargets(accounts, settings, now) {
  const bufferMs = settings.postResetBufferMinutes * 6e4;
  const targets = [];
  for (const account of accounts) {
    if (account.excludedFromAutoBoop || account.readError) continue;
    const candidates = [];
    const fiveMs = parseMs(account.fiveHourResetsAt);
    if (fiveMs !== null && fiveMs > now && fiveMs - now < IDLE_RESET_THRESHOLD_MS && account.fiveHourResetsAt) {
      candidates.push({ iso: account.fiveHourResetsAt, fireAt: fiveMs + bufferMs });
    }
    const weeklyMs = parseMs(account.weeklyResetsAt);
    if (weeklyMs !== null && weeklyMs > now && account.weeklyResetsAt && account.weeklyRemainingPercent !== null && account.weeklyRemainingPercent <= settings.autoBoopMinWeeklyPercent) {
      candidates.push({ iso: account.weeklyResetsAt, fireAt: weeklyMs + bufferMs });
    }
    if (candidates.length === 0) continue;
    candidates.sort((a, b) => a.fireAt - b.fireAt);
    const earliest = candidates[0];
    targets.push({ key: accountKey(account), targetIso: earliest.iso, fireAt: earliest.fireAt });
  }
  return targets.sort((a, b) => a.fireAt - b.fireAt);
}
var DynamicScheduler = class {
  now;
  setTimeoutFn;
  clearTimeoutFn;
  setIntervalFn;
  clearIntervalFn;
  onDue;
  onPoll;
  settings;
  accounts = [];
  timers = /* @__PURE__ */ new Map();
  pending = /* @__PURE__ */ new Map();
  pollHandle = null;
  retries = /* @__PURE__ */ new Map();
  armedSignature = "";
  lastCheckAt;
  stopped = false;
  constructor(settings, deps, initialLastCheckAt) {
    this.settings = settings;
    this.now = deps.now ?? (() => Date.now());
    this.setTimeoutFn = deps.setTimeoutFn ?? ((fn, ms) => setTimeout(fn, ms));
    this.clearTimeoutFn = deps.clearTimeoutFn ?? ((handle) => clearTimeout(handle));
    this.setIntervalFn = deps.setIntervalFn ?? ((fn, ms) => setInterval(fn, ms));
    this.clearIntervalFn = deps.clearIntervalFn ?? ((handle) => clearInterval(handle));
    this.onDue = deps.onDue;
    this.onPoll = deps.onPoll;
    this.lastCheckAt = initialLastCheckAt ?? this.now();
  }
  update(settings, accounts) {
    const changePoll = this.pollHandle === null || settings.pollIntervalMinutes !== this.settings.pollIntervalMinutes;
    this.settings = settings;
    this.accounts = accounts;
    if (this.stopped) return;
    if (changePoll) this.armPoll();
    this.armTargets();
  }
  awaitingVerification(key) {
    const target = this.pending.get(key);
    const now = this.now();
    return this.retries.has(key) || !!target && target.fireAt > now && Date.parse(target.targetIso) <= now;
  }
  markChecked(at = this.now()) {
    this.lastCheckAt = at;
  }
  async onWakeEvent() {
    if (this.stopped) return false;
    const now = this.now();
    const pollMs = this.settings.pollIntervalMinutes * 6e4;
    if (now - this.lastCheckAt < pollMs) return false;
    this.lastCheckAt = now;
    await this.onPoll({
      reason: "wake",
      inActiveHours: isWithinActiveHours(
        now,
        this.settings.activeHoursStart,
        this.settings.activeHoursEnd
      )
    });
    return true;
  }
  stop() {
    this.stopped = true;
    this.clearTargets();
    if (this.pollHandle !== null) {
      this.clearIntervalFn(this.pollHandle);
      this.pollHandle = null;
    }
  }
  armPoll() {
    if (this.pollHandle !== null) {
      this.clearIntervalFn(this.pollHandle);
      this.pollHandle = null;
    }
    const pollMs = this.settings.pollIntervalMinutes * 6e4;
    this.pollHandle = this.setIntervalFn(() => {
      if (this.stopped) return;
      const now = this.now();
      this.lastCheckAt = now;
      void this.onPoll({
        reason: "poll",
        inActiveHours: isWithinActiveHours(
          now,
          this.settings.activeHoursStart,
          this.settings.activeHoursEnd
        )
      });
    }, pollMs);
  }
  clearTargets() {
    for (const handle of this.timers.values()) {
      this.clearTimeoutFn(handle);
    }
    this.timers.clear();
    this.armedSignature = "";
  }
  armTargets() {
    if (!this.settings.autoBoopEnabled) {
      this.clearTargets();
      this.retries.clear();
      this.pending.clear();
      return;
    }
    const targets = computeNextTargets(this.accounts, this.settings, this.now());
    const now = this.now();
    for (const [key, target] of this.pending) {
      if (Date.parse(target.targetIso) > now || target.fireAt <= now) this.pending.delete(key);
    }
    for (const target of targets)
      if (!this.pending.has(target.key)) this.pending.set(target.key, target);
    const signature = [...this.pending.values(), ...this.retries.values()].sort((a, b) => a.key.localeCompare(b.key)).map((target) => `${target.key}|${target.targetIso}|${target.fireAt}`).join(";");
    const nowForVerification = this.now();
    const needsVerificationRearm = [...this.pending.values()].some(
      (target) => Date.parse(target.targetIso) <= nowForVerification && target.fireAt > nowForVerification
    );
    if (!needsVerificationRearm && signature === this.armedSignature && this.timers.size === this.pending.size + this.retries.size)
      return;
    this.clearTargets();
    this.armedSignature = signature;
    for (const target of this.pending.values())
      if (!this.retries.has(target.key)) this.scheduleTarget(target, false);
    for (const retry of this.retries.values()) this.scheduleTarget(retry, true);
  }
  scheduleTarget(target, isRetry) {
    const existing = this.timers.get(target.key);
    if (existing !== void 0) this.clearTimeoutFn(existing);
    const delay2 = Math.max(0, target.fireAt - this.now());
    if (delay2 > MAX_TIMEOUT_MS) {
      const handle2 = this.setTimeoutFn(() => {
        if (!this.stopped) this.scheduleTarget(target, isRetry);
      }, MAX_TIMEOUT_MS);
      this.timers.set(target.key, handle2);
      return;
    }
    const handle = this.setTimeoutFn(() => {
      this.timers.delete(target.key);
      this.pending.delete(target.key);
      if (this.stopped) return;
      void this.fireTarget(target, isRetry);
    }, delay2);
    this.timers.set(target.key, handle);
  }
  async fireTarget(target, isRetry) {
    const now = this.now();
    this.lastCheckAt = now;
    const inActiveHours = isWithinActiveHours(
      now,
      this.settings.activeHoursStart,
      this.settings.activeHoursEnd
    );
    if (isRetry) this.retries.delete(target.key);
    const outcome = await this.onDue(target, { isRetry, inActiveHours });
    if (this.stopped) return;
    if (outcome === "retry" && !isRetry) {
      const retryDelayMs = 2 * 6e4;
      const retry = { ...target, fireAt: this.now() + retryDelayMs };
      this.retries.set(target.key, retry);
      this.scheduleTarget(retry, true);
      return;
    }
  }
};

// src/core/switcher.ts
function usedPercent(used, remaining) {
  if (typeof used === "number" && Number.isFinite(used)) return used;
  if (typeof remaining === "number" && Number.isFinite(remaining)) {
    return Math.max(0, Math.min(100, 100 - remaining));
  }
  return null;
}
function hasFreshWeeklyQuota(account, now, requireTimestamp) {
  if (account.weeklyRemainingPercent === null) return false;
  if (!account.weeklyReadAt) return !requireTimestamp;
  const readAt = Date.parse(account.weeklyReadAt);
  return Number.isFinite(readAt) && now - readAt <= WEEKLY_READING_MAX_AGE_MS;
}
function evaluateAutoSwitch(input, selection) {
  if (!input.settings.autoSwitchEnabled) {
    return { shouldSwitch: false, reason: "disabled" };
  }
  const selected = selection ?? selectBestAccount(
    input.accounts.filter((account) => account.provider === input.provider),
    input.settings,
    input.now,
    { projectConfiguredModel: true }
  );
  const requireWeeklyTimestamp = input.accounts.some(
    (account) => account.weeklyReadAt !== void 0
  );
  const best = selected.candidates.find(
    (candidate) => candidate.bucket !== "ineligible" && hasFreshWeeklyQuota(candidate, input.now, requireWeeklyTimestamp)
  ) ?? selected.best;
  const current = selected.active;
  if (!best) {
    return { shouldSwitch: false, reason: "no_best" };
  }
  const route = { from: current, to: best };
  if (current && current.accountId === best.accountId) {
    return { shouldSwitch: false, ...route, reason: "already_optimal" };
  }
  if (input.providerActive !== true && input.providerActive !== false) {
    return { shouldSwitch: false, ...route, reason: "session_unknown" };
  }
  if (current?.staleReset) {
    return { shouldSwitch: false, ...route, reason: "stale_reset" };
  }
  const threshold = input.settings.autoSwitchThresholdPercent;
  if (!current || current.bucket === "ineligible" || (usedPercent(current.fiveHourUsedPercent, current.fiveHourRemainingPercent) ?? -Infinity) >= threshold || (usedPercent(current.weeklyUsedPercent, current.weeklyRemainingPercent) ?? -Infinity) >= threshold) {
    return { shouldSwitch: true, ...route, reason: "active_threshold_reached" };
  }
  if (input.providerActive) {
    return { shouldSwitch: false, ...route, reason: "session_active" };
  }
  if (BUCKET_ORDER[best.bucket] < BUCKET_ORDER[current.bucket]) {
    return { shouldSwitch: true, ...route, reason: "idle_better_tier" };
  }
  return { shouldSwitch: false, ...route, reason: "already_optimal" };
}
async function switchAccount(adapter, accountId) {
  try {
    return await adapter.switchAccount(accountId);
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}
var defaultExecCli = async (file, args, timeoutMs) => {
  const result = await runCli(file, args, { timeoutMs });
  if (!result.ok) throw new Error(result.error);
  return result.stdout;
};
function parseAgentListActive(raw, provider) {
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return null;
    const result = parsed.result;
    if (!result || typeof result !== "object") return null;
    const { agents, truncated } = result;
    if (truncated === true || !Array.isArray(agents)) return null;
    let anyActive = false;
    for (const entry of agents) {
      if (!entry || typeof entry !== "object") return null;
      const { agent, state } = entry;
      if (typeof agent !== "string" || typeof state !== "string") return null;
      if (agent === provider && state !== "done") {
        anyActive = true;
      }
    }
    return anyActive;
  } catch {
    return null;
  }
}
async function detectProviderActive(provider, execCli = defaultExecCli, timeoutMs = 5e3) {
  try {
    const stdout = await execCli("orca", ["agent", "list", "--json"], timeoutMs);
    return parseAgentListActive(stdout, provider);
  } catch {
    return null;
  }
}

// src/core/runner-core.ts
function applyMetaAndLedger(snapshots, state, now, settings, reconcile = true) {
  const { cooldownMinutes } = settings;
  return snapshots.map((snap) => {
    const key = accountKey(snap);
    const meta = state.meta[key] ?? { isShared: false, excludedFromAutoBoop: false };
    const temp = { ...snap, ...meta };
    const record = state.ledger[key];
    const reconciled = reconcileNeedsCheck(boopQuota(temp, settings), record, now, cooldownMinutes);
    if (reconcile && reconciled) state.ledger[key] = reconciled;
    const cooldownUntil = reconciled && now - reconciled.lastBoopAt < cooldownMinutes * 6e4 ? reconciled.lastBoopAt + cooldownMinutes * 6e4 : void 0;
    return {
      ...temp,
      needsCheck: reconciled?.needsCheck === true,
      ...cooldownUntil !== void 0 ? { cooldownUntil } : {}
    };
  });
}
function resolveBoopModel(account, settings, onFallback) {
  const configured = settings.providerModels[account.provider];
  if (!configured || configured === "auto-lightest") return void 0;
  if (configured.startsWith("custom:")) return configured;
  if (account.availableModels.length > 0 && !account.availableModels.includes(configured)) {
    onFallback?.(
      `Model "${configured}" unavailable for ${accountKey(account)}; falling back to lightest`
    );
    return void 0;
  }
  return configured;
}
async function evaluateAndBoopAccount(target, deps) {
  const { adapter, accounts, settings, state, stateDir, log, force = false } = deps;
  const key = accountKey(target);
  const previous = state.ledger[key];
  const isolated = adapter.supportsIsolatedProfile() && !!target.profileDir;
  const providerActive = deps.providerActive === void 0 && isolated ? await detectProviderActive(target.provider) : deps.providerActive;
  const now = Date.now();
  const guard = shouldBoop(boopQuota(target, settings), settings, now, {
    force,
    providerActive,
    supportsIsolatedProfile: isolated,
    record: previous
  });
  if (!guard.eligible) {
    if (guard.reason !== "not_idle")
      log(
        `Skipped ${key}: ${guard.reason}`,
        [
          "read_error",
          "unreadable_quota",
          "skipped_active_session",
          "weekly_exhausted",
          "weekly_too_low",
          "weekly_pace_guard"
        ].includes(guard.reason) ? "warning" : "info"
      );
    return "skipped";
  }
  if (deps.automatic && !isWithinActiveHours(now, settings.activeHoursStart, settings.activeHoursEnd))
    return "skipped";
  if (!force && shouldStaggerBoop(target, accounts, state.ledger, now, settings.staggeredBoopMinutes)) {
    log(`Skipped ${key}: staggered`, "info");
    return "skipped";
  }
  if (deps.dryRun) {
    process.stdout.write(`[dry-run] would boop ${key}
`);
    state.ledger[key] = recordBoopAttempt(guard.cycleKey, now, previous);
    return "skipped";
  }
  const result = await adapter.sendBoop(target, {
    prompt: settings.boopPrompt,
    model: resolveBoopModel(target, settings, (message) => log(message, "warning")),
    extraArgs: settings.providerCustomArgs[target.provider],
    timeoutMs: 6e4
  });
  if (result.status === "booped" || result.status === "failed") {
    state.ledger[key] = recordBoopAttempt(guard.cycleKey, Date.now(), previous);
    await saveDiskState(state, stateDir);
  }
  if (result.status === "booped") {
    log(`Booped ${key}${result.modelUsed ? ` (${result.modelUsed})` : ""}`, "info");
  } else if (result.status === "failed") {
    log(`Boop failed for ${key}: ${result.reason ?? "unknown error"}`, "error");
  } else {
    log(`Skipped ${key}: ${result.reason ?? "skipped"}`, "info");
  }
  return result.status;
}

// src/providers/antigravity.ts
var ALLOWED_QUOTA_KEYS = /* @__PURE__ */ new Set(["gemini-5h", "gemini-weekly", "3p-5h", "3p-weekly"]);
function isRecord2(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
function normalizeEmail(value) {
  if (typeof value !== "string") return null;
  const normalized = value.trim().toLowerCase();
  return normalized.length > 0 ? normalized : null;
}
function nonEmptyString(value) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}
function roundPercent2(value) {
  const rounded = Math.round(value * 100) / 100;
  return rounded === 0 ? 0 : rounded;
}
function parseIsoToEpochSeconds(value) {
  if (value === void 0 || value === null) return { ok: true, seconds: null };
  if (typeof value !== "string") return { ok: false };
  const trimmed = value.trim();
  if (!trimmed) return { ok: true, seconds: null };
  const ms = Date.parse(trimmed);
  if (!Number.isFinite(ms) || ms <= 0) return { ok: false };
  return { ok: true, seconds: Math.floor(ms / 1e3) };
}
function resolveQuotaKey(id, groupName, windowName) {
  if (typeof id === "string" && ALLOWED_QUOTA_KEYS.has(id)) return id;
  if (typeof groupName !== "string" || typeof windowName !== "string") return null;
  const groupLower = groupName.toLowerCase();
  const windowLower = windowName.toLowerCase();
  const pool = groupLower.includes("gemini") ? "gemini" : groupLower.includes("claude") || groupLower.includes("gpt") || groupLower.includes("3p") ? "3p" : null;
  if (!pool) return null;
  const window = windowLower === "5h" || windowLower.includes("five hour") || windowLower.includes("5-hour") ? "5h" : windowLower.includes("weekly") ? "weekly" : null;
  return window ? `${pool}-${window}` : null;
}
function verifyActiveAntigravityIdentity(rawOrcaListJson, account) {
  if (!account.isActiveInOrca || !isSafeAccountId(account.accountId)) return false;
  let parsed;
  try {
    parsed = JSON.parse(rawOrcaListJson);
  } catch {
    return false;
  }
  if (!isRecord2(parsed) || parsed.ok !== true || !isRecord2(parsed.result)) return false;
  const ag = parsed.result.antigravity;
  if (!isRecord2(ag) || !Array.isArray(ag.accounts)) return false;
  if (ag.activeAccountId !== account.accountId) return false;
  if (typeof ag.selectedAccountId === "string" && ag.selectedAccountId !== ag.activeAccountId) {
    return false;
  }
  if (ag.chatUsesAgy === false || ag.chatAgySignedOut === true) return false;
  const currentAccount = ag.currentAccount;
  if (!isRecord2(currentAccount) || currentAccount.identityKnown !== true) return false;
  const entry = ag.accounts.find(
    (item) => isRecord2(item) && item.id === account.accountId
  );
  if (!entry) return false;
  const currentSubject = nonEmptyString(currentAccount.subject);
  const entrySubject = nonEmptyString(entry.subject);
  if (currentSubject && entrySubject && currentSubject !== entrySubject) return false;
  const subjectMatched = Boolean(currentSubject && entrySubject && currentSubject === entrySubject);
  const currentEmail = normalizeEmail(currentAccount.email);
  const entryEmail = normalizeEmail(entry.email);
  const requestedEmail = normalizeEmail(account.email);
  if (currentEmail && entryEmail && currentEmail !== entryEmail) return false;
  if (requestedEmail && currentEmail && requestedEmail !== currentEmail) return false;
  if (requestedEmail && entryEmail && requestedEmail !== entryEmail) return false;
  const emailMatched = Boolean(currentEmail && entryEmail && currentEmail === entryEmail);
  if (!subjectMatched && !emailMatched) return false;
  const rateLimits = parsed.result.rateLimits;
  if (isRecord2(rateLimits) && isRecord2(rateLimits.antigravity)) {
    const meta = rateLimits.antigravity.usageMetadata;
    const readingAccount = isRecord2(meta) ? meta.readingAccount : null;
    if (isRecord2(readingAccount)) {
      const runtime = nonEmptyString(readingAccount.runtime);
      if (runtime && runtime !== "host") return false;
    }
  }
  return true;
}
function parseUsageResponseTsv(response, observedSeconds) {
  const result = {};
  for (const line of response.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const cols = trimmed.split("	");
    if (cols.length < 3) continue;
    const key = resolveQuotaKey(null, cols[0], cols[1]);
    if (!key) continue;
    const pctMatch = /^(\d+(?:\.\d+)?)%$/.exec(cols[2].trim());
    if (!pctMatch) continue;
    const remainingPercent = Number(pctMatch[1]);
    if (!Number.isFinite(remainingPercent) || remainingPercent < 0 || remainingPercent > 100) {
      continue;
    }
    const reset = parseIsoToEpochSeconds(cols[3]);
    if (!reset.ok) continue;
    result[key] = [observedSeconds, roundPercent2(100 - remainingPercent), reset.seconds];
  }
  return result;
}
function parseAntigravityUsageJson(rawJson, nowMs = Date.now()) {
  const observedSeconds = Math.floor(nowMs / 1e3);
  if (!Number.isFinite(observedSeconds) || observedSeconds <= 0) return null;
  let parsed;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return null;
  }
  if (!isRecord2(parsed)) return null;
  if (parsed.status !== void 0 && parsed.status !== "SUCCESS") return null;
  const command = isRecord2(parsed.command) ? parsed.command : null;
  if (command && command.name !== void 0 && command.name !== "usage") return null;
  const result = {};
  const data = command && isRecord2(command.data) ? command.data : null;
  if (data && Array.isArray(data.groups)) {
    for (const group of data.groups) {
      if (!isRecord2(group) || !Array.isArray(group.buckets)) continue;
      for (const bucket of group.buckets) {
        if (!isRecord2(bucket)) continue;
        const key = resolveQuotaKey(bucket.id, group.name, bucket.window);
        if (!key) continue;
        const fraction = bucket.remaining_fraction;
        if (typeof fraction !== "number" || !Number.isFinite(fraction)) continue;
        if (fraction < 0 || fraction > 1) continue;
        const reset = parseIsoToEpochSeconds(bucket.reset_time);
        if (!reset.ok) continue;
        const usedPercent2 = roundPercent2((1 - fraction) * 100);
        result[key] = [observedSeconds, usedPercent2, reset.seconds];
      }
    }
  }
  if (Object.keys(result).length === 0 && typeof parsed.response === "string") {
    Object.assign(result, parseUsageResponseTsv(parsed.response, observedSeconds));
  }
  return Object.keys(result).length > 0 ? result : null;
}
async function readAntigravityQuota(account) {
  if (!account.isActiveInOrca || !isSafeAccountId(account.accountId)) return null;
  const beforeList = await runCli("orca", ["account", "list", "--json"]);
  if (!beforeList.ok || !verifyActiveAntigravityIdentity(beforeList.stdout, account)) {
    return null;
  }
  const parsed = {};
  for (let attempt = 0; attempt < 2; attempt++) {
    const usageResult = await withTempCwd((cwd) => runCli("agy", ["usage", "--json"], { cwd }));
    if (usageResult.ok) Object.assign(parsed, parseAntigravityUsageJson(usageResult.stdout) ?? {});
    const hasFiveHour = Object.keys(parsed).some((key) => key.endsWith("-5h"));
    const hasWeekly = Object.keys(parsed).some((key) => key.endsWith("-weekly"));
    if (hasFiveHour && hasWeekly || attempt === 1) break;
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  if (Object.keys(parsed).length === 0) return null;
  const afterList = await runCli("orca", ["account", "list", "--json"]);
  if (!afterList.ok || !verifyActiveAntigravityIdentity(afterList.stdout, account)) {
    return null;
  }
  return parsed;
}
function isThirdPartyModel(modelId) {
  const lower = modelId.toLowerCase();
  return lower.includes("claude") || lower.includes("opus") || lower.includes("sonnet") || lower.includes("haiku") || lower.includes("gpt");
}
function isGeminiModel(modelId) {
  return modelId.toLowerCase().includes("gemini");
}
function resolveBucketWindow(rateLimit, bucketId, lookupFallback, nowMs) {
  const bucket = rateLimit?.buckets?.find((item) => item.id === bucketId);
  const fallback = lookupFallback(bucketId);
  if (bucket) {
    const parsed = parseRateWindow(
      bucket,
      parseUpdatedAtMs(rateLimit?.updatedAt),
      nowMs,
      bucketId.endsWith("-5h")
    );
    if ((parsed.usedPercent !== null || parsed.resetsAt !== null) && (parsed.updatedAtMs ?? 0) >= (fallback?.updatedAtMs ?? 0)) {
      return parsed;
    }
  }
  return fallback ?? {
    usedPercent: null,
    remainingPercent: null,
    resetsAt: null,
    updatedAtMs: null
  };
}
function parseAntigravityPools(rateLimit, lookupFallback, availableModels, nowMs = Date.now()) {
  const geminiFiveHour = resolveBucketWindow(rateLimit, "gemini-5h", lookupFallback, nowMs);
  const geminiWeekly = resolveBucketWindow(rateLimit, "gemini-weekly", lookupFallback, nowMs);
  const thirdPartyFiveHour = resolveBucketWindow(rateLimit, "3p-5h", lookupFallback, nowMs);
  const thirdPartyWeekly = resolveBucketWindow(rateLimit, "3p-weekly", lookupFallback, nowMs);
  const hasGemini = geminiFiveHour.remainingPercent !== null || geminiFiveHour.resetsAt !== null || geminiWeekly.remainingPercent !== null || geminiWeekly.resetsAt !== null;
  const hasThirdParty = thirdPartyFiveHour.remainingPercent !== null || thirdPartyFiveHour.resetsAt !== null || thirdPartyWeekly.remainingPercent !== null || thirdPartyWeekly.resetsAt !== null;
  if (!hasGemini && !hasThirdParty) return void 0;
  const geminiModels = availableModels.filter(isGeminiModel);
  const thirdPartyModels = availableModels.filter(isThirdPartyModel);
  const pools = [];
  if (hasGemini) {
    pools.push({
      poolId: "gemini",
      label: "Gemini",
      models: geminiModels.length > 0 ? geminiModels : ["gemini"],
      fiveHourRemainingPercent: geminiFiveHour.remainingPercent,
      fiveHourResetsAt: geminiFiveHour.resetsAt,
      weeklyRemainingPercent: geminiWeekly.remainingPercent,
      weeklyResetsAt: geminiWeekly.resetsAt
    });
  }
  if (hasThirdParty) {
    pools.push({
      poolId: "claude-gpt",
      label: "Claude / GPT",
      models: thirdPartyModels.length > 0 ? thirdPartyModels : ["claude", "gpt"],
      fiveHourRemainingPercent: thirdPartyFiveHour.remainingPercent,
      fiveHourResetsAt: thirdPartyFiveHour.resetsAt,
      weeklyRemainingPercent: thirdPartyWeekly.remainingPercent,
      weeklyResetsAt: thirdPartyWeekly.resetsAt
    });
  }
  return pools;
}
var antigravity = createAdapter(
  "antigravity",
  "Antigravity",
  "agy",
  (prompt, model, extra) => [
    "--no-server",
    "--sandbox",
    ...model ? ["--model", model] : [],
    ...extra,
    "-p",
    prompt
  ],
  void 0,
  ({ matchingRateLimit, lookupFallback, availableModels }) => parseAntigravityPools(matchingRateLimit, lookupFallback, availableModels)
);

// src/providers/claude.ts
var claude = createAdapter(
  "claude",
  "Claude Code",
  "claude",
  (prompt, model, extra) => [
    "--tools",
    "",
    ...model ? ["--model", model] : [],
    ...extra,
    "-p",
    prompt
  ],
  "CLAUDE_CONFIG_DIR"
);

// src/providers/codex-quota.ts
import { spawn } from "node:child_process";
import { realpathSync as realpathSync2 } from "node:fs";
import os3 from "node:os";
import path5 from "node:path";
var DEFAULT_CODEX_QUOTA_TIMEOUT_MS = 1e4;
var MAX_STDOUT_BYTES = 1024 * 1024;
var SESSION_WINDOW_MINUTES = 300;
var WEEKLY_WINDOW_MINUTES = 10080;
var STRIPPED_AUTH_ENV_VARS = /* @__PURE__ */ new Set([
  "OPENAI_API_KEY",
  "CODEX_API_KEY",
  "OPENAI_BASE_URL",
  "OPENAI_API_BASE",
  "OPENAI_ORG_ID",
  "OPENAI_ORGANIZATION",
  "OPENAI_PROJECT_ID",
  "OPENAI_PROJECT",
  "CODEX_AUTH_TOKEN",
  "CHATGPT_ACCESS_TOKEN",
  "AZURE_OPENAI_API_KEY",
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "CLAUDE_CODE_OAUTH_TOKEN"
]);
function isRecord3(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
function nonEmptyString2(value) {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}
function normalizeEmail2(value) {
  const str = nonEmptyString2(value);
  return str ? str.toLowerCase() : null;
}
function isSamePath(a, b, platform = process.platform) {
  const resolvedA = path5.resolve(a);
  const resolvedB = path5.resolve(b);
  return platform === "win32" ? resolvedA.toLowerCase() === resolvedB.toLowerCase() : resolvedA === resolvedB;
}
function tryRealpath(targetPath) {
  try {
    return realpathSync2(targetPath);
  } catch {
    return null;
  }
}
function resolveIsolatedCodexHome(account, options = {}) {
  const homeDir = options.homeDir ?? os3.homedir();
  const defaultCodexHome = path5.resolve(homeDir, ".codex");
  const verified = account.profileDir !== void 0 ? verifyProfileDir(account.profileDir) : resolveAccountProfileDir("codex", account.accountId, void 0, options.dataRoot);
  if (!verified) return null;
  const realProfile = tryRealpath(verified);
  if (!realProfile) return null;
  const realDefault = tryRealpath(defaultCodexHome);
  if (isSamePath(realProfile, defaultCodexHome)) return null;
  if (realDefault && isSamePath(realProfile, realDefault)) return null;
  return realProfile;
}
function buildCodexProbeEnv(profileDir, baseEnv = process.env, platform = process.platform) {
  const env = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    const checkKey = platform === "win32" ? key.toUpperCase() : key;
    if (STRIPPED_AUTH_ENV_VARS.has(checkKey)) continue;
    if (checkKey === "CODEX_HOME") continue;
    env[key] = value;
  }
  env.CODEX_HOME = profileDir;
  return env;
}
function verifyAccountReadIdentity(account, result) {
  if (!isRecord3(result) || !isRecord3(result.account)) return null;
  if (result.account.type !== "chatgpt") return null;
  const expectedEmail = normalizeEmail2(account.email);
  const readEmail = normalizeEmail2(result.account.email);
  const readUserId = nonEmptyString2(result.userId);
  const expectedAccountId = nonEmptyString2(account.accountId);
  const expectedWorkspaceId = nonEmptyString2(account.workspaceAccountId);
  const readWorkspaceId = isRecord3(result.workspaceRouting) ? nonEmptyString2(result.workspaceRouting.chatgptAccountId) : null;
  if (account.requireWorkspaceMatch && !expectedWorkspaceId) return null;
  if (expectedWorkspaceId && readWorkspaceId && readWorkspaceId !== expectedWorkspaceId) {
    return null;
  }
  const workspaceVerified = Boolean(
    expectedWorkspaceId && readWorkspaceId && readWorkspaceId === expectedWorkspaceId
  );
  if (expectedEmail) {
    if (!readEmail || readEmail !== expectedEmail) return null;
    return {
      email: readEmail,
      userId: readUserId,
      workspaceAccountId: readWorkspaceId,
      workspaceVerified
    };
  }
  if (expectedAccountId && readUserId && readUserId === expectedAccountId) {
    return {
      email: readEmail,
      userId: readUserId,
      workspaceAccountId: readWorkspaceId,
      workspaceVerified
    };
  }
  return null;
}
function verifyRateLimitsIdentity(account, verifiedIdentity, result) {
  if (!isRecord3(result)) return false;
  const expectedWorkspaceId = nonEmptyString2(account.workspaceAccountId);
  const rlAccountId = nonEmptyString2(result.accountId);
  if (expectedWorkspaceId && rlAccountId && rlAccountId !== expectedWorkspaceId) {
    return false;
  }
  if (verifiedIdentity.workspaceAccountId && rlAccountId && rlAccountId !== verifiedIdentity.workspaceAccountId) {
    return false;
  }
  if (account.requireWorkspaceMatch) {
    if (!expectedWorkspaceId) return false;
    const rlVerified = rlAccountId !== null && rlAccountId === expectedWorkspaceId;
    return verifiedIdentity.workspaceVerified || rlVerified;
  }
  return true;
}
function selectCodexSnapshot(result) {
  if (isRecord3(result.rateLimitsByLimitId)) {
    const direct = result.rateLimitsByLimitId.codex;
    if (isRecord3(direct)) return direct;
    for (const candidate of Object.values(result.rateLimitsByLimitId)) {
      if (isRecord3(candidate) && candidate.limitId === "codex") return candidate;
    }
  }
  if (isRecord3(result.rateLimits)) {
    const limitId = result.rateLimits.limitId;
    if (limitId === null || limitId === void 0 || limitId === "codex") {
      return result.rateLimits;
    }
  }
  return null;
}
function parseCodexWindow(window, observedAtSeconds) {
  if (!isRecord3(window)) return null;
  const usedPercent2 = window.usedPercent;
  if (typeof usedPercent2 !== "number" || !Number.isFinite(usedPercent2)) return null;
  if (usedPercent2 < 0 || usedPercent2 > 100) return null;
  const duration = window.windowDurationMins;
  let key = null;
  if (duration === SESSION_WINDOW_MINUTES) key = "session";
  else if (duration === WEEKLY_WINDOW_MINUTES) key = "weekly";
  if (!key) return null;
  const rawReset = window.resetsAt;
  const resetEpochSeconds = typeof rawReset === "number" && Number.isFinite(rawReset) && rawReset > 0 ? Math.floor(rawReset) : null;
  return { key, tuple: [observedAtSeconds, usedPercent2, resetEpochSeconds] };
}
function extractCodexRateLimitWindows(result, observedAtSeconds) {
  if (!isRecord3(result)) return null;
  const snapshot = selectCodexSnapshot(result);
  if (!snapshot) return null;
  const output = {};
  for (const candidate of [snapshot.primary, snapshot.secondary]) {
    const parsed = parseCodexWindow(candidate, observedAtSeconds);
    if (parsed && !(parsed.key in output)) {
      output[parsed.key] = parsed.tuple;
    }
  }
  return Object.keys(output).length > 0 ? output : null;
}
async function readCodexQuota(account, options = {}) {
  const profileDir = resolveIsolatedCodexHome(account, options);
  if (!profileDir) return null;
  const timeoutMs = typeof options.timeoutMs === "number" && options.timeoutMs > 0 ? options.timeoutMs : DEFAULT_CODEX_QUOTA_TIMEOUT_MS;
  const observedAtSeconds = Math.floor((options.nowMs ?? Date.now()) / 1e3);
  const env = buildCodexProbeEnv(profileDir, options.env ?? process.env);
  const command = options.command ?? "codex";
  const invocation = options.spawnProcess ? { executable: command, prefix: [] } : await resolveCliInvocation(command);
  if (!invocation) return null;
  const spawnFn = options.spawnProcess ?? spawn;
  try {
    return await withTempCwd(async (cwd) => {
      return await new Promise((resolve) => {
        let settled = false;
        let buffer = "";
        let totalBytes = 0;
        let verifiedIdentity = null;
        let child = null;
        const finish = (value) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          if (child) {
            child.stdout?.removeAllListeners("data");
            child.stderr?.removeAllListeners("data");
            child.removeAllListeners("exit");
            try {
              child.stdin?.destroy();
            } catch {
            }
            try {
              child.stdout?.destroy();
            } catch {
            }
            try {
              child.stderr?.destroy();
            } catch {
            }
            try {
              child.kill("SIGKILL");
            } catch {
            }
            try {
              child.unref?.();
            } catch {
            }
          }
          resolve(value);
        };
        const send = (payload) => {
          if (settled || !child?.stdin || child.stdin.destroyed) return;
          try {
            child.stdin.write(`${JSON.stringify(payload)}
`);
          } catch {
            finish(null);
          }
        };
        const timer = setTimeout(() => finish(null), timeoutMs);
        try {
          child = spawnFn(
            invocation.executable,
            [...invocation.prefix, "app-server", "--listen", "stdio://"],
            {
              cwd,
              env,
              stdio: ["pipe", "pipe", "pipe"],
              windowsHide: true
            }
          );
        } catch {
          finish(null);
          return;
        }
        child.on("error", () => finish(null));
        child.on("exit", () => finish(null));
        child.stdin?.on("error", () => finish(null));
        child.stdout?.on("error", () => finish(null));
        child.stderr?.on("error", () => void 0);
        child.stderr?.on("data", () => void 0);
        child.stdout?.on("data", (chunk) => {
          if (settled) return;
          const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
          totalBytes += Buffer.byteLength(text, "utf8");
          if (totalBytes > MAX_STDOUT_BYTES) {
            finish(null);
            return;
          }
          buffer += text;
          let newlineIndex = buffer.indexOf("\n");
          while (newlineIndex !== -1 && !settled) {
            const line = buffer.slice(0, newlineIndex).trim();
            buffer = buffer.slice(newlineIndex + 1);
            newlineIndex = buffer.indexOf("\n");
            if (!line) continue;
            let message;
            try {
              message = JSON.parse(line);
            } catch {
              continue;
            }
            if (!isRecord3(message)) continue;
            if (message.method === "account/updated" && verifiedIdentity) {
              const params = isRecord3(message.params) ? message.params : null;
              if (params && "account" in params) {
                const updatedAccount = isRecord3(params.account) ? params.account : null;
                if (updatedAccount?.type !== "chatgpt") {
                  finish(null);
                  return;
                }
                const updatedEmail = normalizeEmail2(updatedAccount.email);
                if (verifiedIdentity.email && updatedEmail !== verifiedIdentity.email) {
                  finish(null);
                  return;
                }
              } else if (params && "authMode" in params && params.authMode !== "chatgpt") {
                finish(null);
                return;
              }
            }
            if (message.id === 1) {
              if (message.error || !isRecord3(message.result)) {
                finish(null);
                return;
              }
              send({ method: "initialized" });
              send({ id: 2, method: "account/read", params: { refreshToken: false } });
            } else if (message.id === 2) {
              if (message.error || !isRecord3(message.result)) {
                finish(null);
                return;
              }
              const identity = verifyAccountReadIdentity(account, message.result);
              if (!identity) {
                finish(null);
                return;
              }
              verifiedIdentity = identity;
              send({
                id: 3,
                method: "account/rateLimits/read",
                params: { excludeResetCreditDetails: true, supportsLunaReserve: false }
              });
            } else if (message.id === 3) {
              if (!verifiedIdentity || message.error || !isRecord3(message.result)) {
                finish(null);
                return;
              }
              if (!verifyRateLimitsIdentity(account, verifiedIdentity, message.result)) {
                finish(null);
                return;
              }
              finish(extractCodexRateLimitWindows(message.result, observedAtSeconds));
              return;
            }
          }
        });
        send({
          id: 1,
          method: "initialize",
          params: {
            clientInfo: { name: "bloopie", title: "Bloopie", version: "1.4.0" },
            capabilities: { experimentalApi: false }
          }
        });
      });
    });
  } catch {
    return null;
  }
}

// src/providers/codex.ts
var codex = createAdapter(
  "codex",
  "Codex",
  "codex",
  (prompt, model, extra) => [
    "exec",
    "--skip-git-repo-check",
    "--ephemeral",
    "--sandbox",
    "read-only",
    ...model ? ["--model", model] : [],
    ...extra,
    "--",
    prompt
  ],
  "CODEX_HOME"
);

// src/main.ts
var ADAPTERS = [antigravity, claude, codex];
var adapterMap = new Map(ADAPTERS.map((a) => [a.id, a]));
var activeCleanup = null;
function resolveCliBoopPath() {
  const here = path6.dirname(fileURLToPath(import.meta.url));
  return path6.join(here, "cli-boop.mjs");
}
function toHostSettingValue(key, value) {
  if (key === "providerModels" || key === "providerCustomArgs") {
    return JSON.stringify(value);
  }
  return value;
}
function selectForAutoSwitch(accounts, provider, settings, now, refresh) {
  const scoped = accounts.filter((account) => account.provider === provider);
  const selection = selectBestAccount(scoped, settings, now, { projectConfiguredModel: true });
  if (selection.staleKeys.length) refresh(selection.staleKeys);
  return selection;
}
function formatStatusBar(accounts, settings, now) {
  const ranked = [];
  for (const provider of new Set(accounts.map((a) => a.provider))) {
    const scoped = accounts.filter((a) => a.provider === provider);
    const selection = selectBestAccount(scoped, settings, now, { projectConfiguredModel: true });
    ranked.push(...selection.candidates);
    const decision = evaluateAutoSwitch(
      {
        provider,
        accounts: scoped,
        settings: { ...settings, autoSwitchEnabled: true },
        now,
        providerActive: false
      },
      selection
    );
    if (!decision.shouldSwitch || !selection.best) continue;
    const best = selection.best;
    const resets = [best.fiveHourResetsAt, best.weeklyResetsAt].map((t) => t ? Date.parse(t) - now : NaN).filter((ms) => ms > 0);
    const suffix = best.bucket === "expiring_high_value" && resets.length ? ` (Reset ${Math.round(Math.min(...resets) / 6e4)}m)` : "";
    return {
      text: `\u{1F525} Bloopie \xB7 Switch?${suffix}`,
      tone: "warning",
      tooltip: `Recommended for ${provider}: ${best.label}`
    };
  }
  const idleCount = ranked.filter((a) => a.status === "idle").length;
  if (idleCount > 0) {
    return {
      text: `\u{1FAE7} Bloopie \xB7 ${idleCount} idle`,
      tone: "neutral",
      tooltip: `${idleCount} account(s) have unstarted 5h windows`
    };
  }
  if (!ranked.length || ranked.some((a) => a.tier === "4"))
    return {
      text: ranked.length ? "Bloopie \xB7 Check quotas" : "Bloopie \xB7 No accounts",
      tone: "neutral",
      tooltip: "Open Bloopie to review quotas"
    };
  return {
    text: "\u{1FAE7} Bloopie \xB7 All active",
    tone: "success",
    tooltip: "All readable accounts are active and optimal"
  };
}
async function activate(orca, detectActive = detectProviderActive) {
  const stateDir = getStateDir();
  const orcaDataPath = process.env.ORCA_USER_DATA_PATH;
  if ((process.platform === "win32" || process.platform === "linux") && orcaDataPath && !path6.isAbsolute(orcaDataPath)) {
    process.env.ORCA_USER_DATA_PATH = path6.resolve(orcaDataPath);
  }
  const serialize = createSerializer();
  const disposables = [];
  const scheduleEnabled = isOsScheduleEnabled();
  const hostSettings = readHostSettings();
  let settings = { ...defaults };
  let persisted = await loadDiskState(stateDir);
  let accounts = [];
  const models = Object.fromEntries(ADAPTERS.map((a) => [a.id, []]));
  let accountLoadError;
  let accountLoadAttempted = false;
  let quotaBatch;
  let disposed = false;
  const quotaAttempts = /* @__PURE__ */ new Map();
  try {
    const stored = await orca.storage.get("state");
    if (stored) {
      const fromHost = sanitizePersistedState(stored);
      persisted = {
        ...fromHost,
        meta: { ...fromHost.meta, ...persisted.meta },
        ledger: { ...fromHost.ledger, ...persisted.ledger },
        activity: persisted.activity.length >= fromHost.activity.length ? persisted.activity : fromHost.activity,
        lastCheckAt: Math.max(fromHost.lastCheckAt, persisted.lastCheckAt)
      };
    }
  } catch (err) {
    orca.log(`Failed to read storage state: ${String(err)}`);
  }
  async function readHostSettings() {
    try {
      const raw = await orca.settings.get();
      return parseSettings(raw);
    } catch (err) {
      orca.log(`Invalid plugin settings, automation paused: ${String(err)}`);
      return { ...defaults, autoBoopEnabled: false };
    }
  }
  settings = await hostSettings;
  await saveDiskSettings(settings, stateDir);
  persisted.osScheduled = await scheduleEnabled;
  async function persist() {
    await saveDiskState(persisted, stateDir);
    try {
      await orca.storage.set("state", persisted);
    } catch (err) {
      orca.log(`Failed to write host storage: ${String(err)}`);
    }
  }
  function logEvent(message, level) {
    persisted.activity = appendActivity(persisted.activity, message, level, Date.now());
    orca.log(`[${level}] ${message}`);
  }
  async function notify(title, body, level) {
    if (settings.silentNotifications && level !== "error") return;
    try {
      await orca.host.call("notifications.show", { title, body });
    } catch {
    }
  }
  const pendingActions = /* @__PURE__ */ new Map();
  let operationSequence = 0;
  async function panelOperation(key, operation, deduplicate = true) {
    const token = deduplicate ? key : `${key}:${++operationSequence}`;
    if (pendingActions.has(token)) return panelState();
    let deferred = false;
    let timer;
    const running = Promise.resolve().then(operation).catch(async (error) => {
      if (!deferred) throw error;
      const message = error instanceof Error ? error.message : String(error);
      logEvent(message, "error");
      await notify("Orca Boop", message, "error");
      return panelState();
    }).finally(() => {
      pendingActions.delete(token);
      if (!disposed) emit();
    });
    pendingActions.set(token, key);
    try {
      return await Promise.race([
        running.then(() => panelState()),
        new Promise((resolve) => {
          timer = setTimeout(() => {
            deferred = true;
            resolve(panelState());
          }, 18e3);
        })
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
  function panelState() {
    const quotaDeadline = quotaBatch ? void 0 : dueQuotaAccounts()[0]?.at;
    const state = {
      accounts: accounts.map(
        ({ profileDir: _profileDir, workspaceAccountId: _workspaceAccountId, ...a }) => a
      ),
      accountLoadError,
      ...quotaDeadline === void 0 ? {} : { nextQuotaRefreshAt: quotaDeadline },
      ...quotaBatch ? { quotaRefreshing: true } : {},
      ...pendingActions.size ? { pendingAction: pendingActions.values().next().value } : {},
      settings,
      uiViewState: persisted.uiViewState,
      activity: persisted.activity,
      models,
      osScheduled: persisted.osScheduled
    };
    return JSON.parse(JSON.stringify(state));
  }
  function emit() {
    const state = panelState();
    orca.panels.post("boop.changed", state);
    const bar = formatStatusBar(accounts, settings, Date.now());
    void orca.host.call("statusBar.update", {
      id: "boop",
      text: bar.text,
      tone: bar.tone,
      tooltip: bar.tooltip
    }).catch(() => void 0);
    return state;
  }
  function readAccounts() {
    const readings = readUsageReadings();
    return Promise.all(
      ADAPTERS.map(async (adapter) => {
        try {
          const [snaps, available] = await Promise.all([
            adapter.fetchAccounts({ readings }),
            adapter.listAvailableModels().catch(() => [])
          ]);
          return { id: adapter.id, snaps, available };
        } catch (err) {
          return {
            id: adapter.id,
            error: `Failed to fetch ${adapter.displayName}: ${err instanceof Error ? err.message : String(err)}`
          };
        }
      })
    );
  }
  let panelRefresh;
  let accountReadId = 0;
  let appliedAccountReadId = 0;
  async function updateAccounts(reconcile) {
    const readId = ++accountReadId;
    const results = await readAccounts();
    if (!reconcile && readId < appliedAccountReadId) return;
    appliedAccountReadId = Math.max(appliedAccountReadId, readId);
    const now = Date.now();
    const collected = [];
    let failed = false;
    for (const result of results) {
      if (result.snaps) {
        collected.push(...result.snaps);
        models[result.id] = result.available;
      } else {
        failed = true;
        collected.push(
          ...accounts.filter((a) => a.provider === result.id).map((a) => ({ ...a, readError: "Quota refresh failed" }))
        );
        if (reconcile) logEvent(result.error, "error");
        else orca.log(result.error);
      }
    }
    accountLoadAttempted = true;
    accountLoadError = failed ? "Some Orca accounts could not be loaded. Try Refresh Quotas again." : void 0;
    accounts = applyMetaAndLedger(collected, persisted, now, settings, reconcile);
    if (!reconcile) return;
    persisted.isolatedAccounts = collected.filter((a) => a.profileDir && !a.readError).map(accountKey);
    persisted.lastCheckAt = now;
    scheduler.markChecked(now);
    updateSchedule();
  }
  function refreshPanel() {
    panelRefresh ??= updateAccounts(false).then(emit).finally(() => {
      panelRefresh = void 0;
    });
    return panelRefresh;
  }
  function dueQuotaAccounts() {
    const codexEmailCounts = /* @__PURE__ */ new Map();
    for (const account of accounts) {
      if (account.provider !== "codex" || !account.email) continue;
      const email = account.email.toLowerCase();
      codexEmailCounts.set(email, (codexEmailCounts.get(email) ?? 0) + 1);
    }
    return accounts.flatMap((account) => {
      const codexEmailCount = codexEmailCounts.get(account.email?.toLowerCase() ?? "") ?? 0;
      const probe = account.provider === "codex" && account.profileDir && account.email ? () => readCodexQuota({ ...account, requireWorkspaceMatch: codexEmailCount > 1 }) : account.provider === "antigravity" && account.isActiveInOrca && account.email ? () => readAntigravityQuota(account) : null;
      if (!probe) return [];
      const key = accountKey(account);
      return [{ account, key, probe, at: quotaRefreshAt(account, quotaAttempts.get(key)) }];
    }).sort((a, b) => a.at - b.at);
  }
  function startQuotaRefresh(switchedKey, staleKeys = []) {
    if (disposed) return;
    if (quotaBatch) {
      if (switchedKey || staleKeys.length)
        void quotaBatch.then(() => startQuotaRefresh(switchedKey, staleKeys));
      return;
    }
    const due = dueQuotaAccounts().filter(
      ({ key, at }) => switchedKey ? key === switchedKey : staleKeys.length ? staleKeys.includes(key) : at <= Date.now()
    );
    if (!due.length) return;
    quotaBatch = Promise.resolve().then(async () => {
      let changed = false;
      for (const { account, key, probe } of due) {
        if (disposed) return;
        let foundWeekly = false;
        try {
          const windows = await probe();
          if (disposed) return;
          if (windows && Object.keys(windows).length) {
            await saveQuotaProbe(account, windows, stateDir);
            changed = true;
            foundWeekly = Object.entries(windows).some(
              ([name, [, , reset]]) => name.endsWith("weekly") && (reset === null || reset * 1e3 > Date.now())
            );
          }
        } catch {
          orca.log(`Could not refresh ${account.provider} quota; keeping the last reading`);
        }
        quotaAttempts.set(
          key,
          quotaAttemptAfter(Date.now(), foundWeekly, quotaAttempts.get(key))
        );
        if (switchedKey && !foundWeekly) {
          await notify(
            "Bloopie",
            "Switched accounts, but weekly quota could not be verified.",
            "warning"
          );
        }
      }
      if (changed && !disposed) {
        await panelRefresh;
        await refreshPanel();
      }
    }).catch(() => {
      orca.log("Could not update the quota panel after reading provider quotas");
    }).finally(() => {
      quotaBatch = void 0;
      if (!disposed) emit();
    });
  }
  async function refreshFromPanel() {
    await refreshPanel();
    startQuotaRefresh();
    return panelState();
  }
  function fetchAllLocked() {
    return updateAccounts(true);
  }
  async function runAutoSwitchLocked() {
    if (!settings.autoSwitchEnabled) return;
    const now = Date.now();
    const providers = [...new Set(accounts.map((a) => a.provider))];
    for (const provider of providers) {
      const adapter = adapterMap.get(provider);
      if (!adapter) continue;
      const selection = selectForAutoSwitch(
        accounts,
        provider,
        settings,
        now,
        (keys) => startQuotaRefresh(void 0, keys)
      );
      if (!selection.best || selection.active?.accountId === selection.best.accountId) continue;
      const providerActive = await detectActive(provider);
      const decision = evaluateAutoSwitch(
        { provider, accounts, settings, now, providerActive },
        selection
      );
      if (!decision.shouldSwitch || !decision.to) continue;
      const res = await switchAccount(adapter, decision.to.accountId);
      if (res.ok) await fetchAllLocked();
      if (res.ok && accounts.some(
        (a) => a.provider === provider && a.isActiveInOrca && a.accountId === decision.to?.accountId
      )) {
        const msg = `Auto-switched ${provider} to ${decision.to.label} (${decision.reason})`;
        logEvent(msg, "info");
        await notify("Bloopie \xB7 Account Switched", msg, "info");
      } else {
        const msg = `Auto-switch failed for ${provider}: ${res.error ?? "unknown error"}`;
        logEvent(msg, "error");
        await notify("Bloopie \xB7 Switch Failed", msg, "error");
      }
    }
  }
  async function boopAccountLocked(target, force, automatic = false) {
    const adapter = adapterMap.get(target.provider);
    if (!adapter || !await adapter.isInstalled()) return "skipped";
    return evaluateAndBoopAccount(target, {
      adapter,
      accounts,
      settings,
      state: persisted,
      stateDir,
      force,
      log: logEvent,
      automatic,
      providerActive: adapter.supportsIsolatedProfile() && target.profileDir ? await detectActive(target.provider) : void 0
    });
  }
  function transaction(fn) {
    return serialize(
      () => withDiskLock(stateDir, async () => {
        persisted = await loadDiskState(stateDir, persisted);
        return fn();
      })
    );
  }
  function refreshAll(automatic, inHours, manualBatch = false) {
    return transaction(async () => {
      await fetchAllLocked();
      if (manualBatch || automatic && settings.autoBoopEnabled && inHours) {
        let booped = 0, failed = 0;
        for (const account of accounts) {
          if (!manualBatch && scheduler.awaitingVerification(accountKey(account))) continue;
          if (!manualBatch && (!settings.autoBoopEnabled || !isWithinActiveHours(Date.now(), settings.activeHoursStart, settings.activeHoursEnd)))
            break;
          const result = await boopAccountLocked(account, false, !manualBatch);
          if (result === "booped") booped++;
          if (result === "failed") failed++;
        }
        if (booped || failed) await fetchAllLocked();
        if (manualBatch || booped || failed) {
          const summary = `Boop batch: ${booped} booped, ${accounts.length - booped - failed} skipped, ${failed} failed`;
          const level = failed ? "error" : "info";
          logEvent(summary, level);
          await notify("Bloopie", summary, level);
        }
      }
      if (!manualBatch) await runAutoSwitchLocked();
      await persist();
      return emit();
    });
  }
  async function boopOne(key, force) {
    return transaction(async () => {
      await fetchAllLocked();
      const target = accounts.find((a) => accountKey(a) === key);
      if (!target) throw new Error(`Account not found: ${key}`);
      const status = await boopAccountLocked(target, force);
      const reason = persisted.activity.at(-1)?.message;
      if (status !== "skipped") await fetchAllLocked();
      await persist();
      emit();
      if (status === "failed") {
        await notify("Bloopie \xB7 Failed", `Failed to boop ${key}`, "error");
      }
      if (status !== "booped") throw new Error(reason ?? "Boop skipped");
      return panelState();
    });
  }
  async function switchOne(key) {
    return transaction(async () => {
      const target = accounts.find((a) => accountKey(a) === key);
      if (!target) throw new Error(`Account not found: ${key}`);
      const adapter = adapterMap.get(target.provider);
      if (!adapter) throw new Error(`Unknown provider: ${target.provider}`);
      const res = await switchAccount(adapter, target.accountId);
      if (!res.ok) {
        const msg2 = `Switch failed for ${key}: ${res.error ?? "unknown error"}`;
        logEvent(msg2, "error");
        await notify("Bloopie \xB7 Switch Failed", msg2, "error");
        await persist();
        emit();
        throw new Error(msg2);
      }
      await fetchAllLocked();
      if (!accounts.some((a) => accountKey(a) === key && a.isActiveInOrca)) {
        const message = "Orca did not confirm the selected account. Refresh quotas to check.";
        logEvent(message, "error");
        await persist();
        emit();
        await notify("Bloopie", message, "error");
        throw new Error(message);
      }
      const msg = `Switched ${target.provider} to ${target.label}`;
      startQuotaRefresh(key);
      logEvent(msg, "info");
      await notify("Bloopie \xB7 Switched", msg, "info");
      await persist();
      return emit();
    });
  }
  async function applySettingsPatch(patch) {
    return serialize(async () => {
      const merged = parseSettings({ ...settings, ...patch });
      for (const key of Object.keys(patch)) {
        if (Object.hasOwn(merged, key) && JSON.stringify(settings[key]) !== JSON.stringify(merged[key])) {
          await orca.settings.set(key, toHostSettingValue(key, merged[key]));
        }
      }
      settings = merged;
      await saveDiskSettings(settings, stateDir);
      updateSchedule();
      return emit();
    });
  }
  async function handleDue(target, context) {
    if (!settings.autoBoopEnabled || !context.inActiveHours) return "deferred";
    return transaction(async () => {
      await fetchAllLocked();
      const account = accounts.find((a) => accountKey(a) === target.key);
      if (!account) return "done";
      if (!settings.autoBoopEnabled || !isWithinActiveHours(Date.now(), settings.activeHoursStart, settings.activeHoursEnd))
        return "deferred";
      const status = await boopAccountLocked(account, false, true);
      if (status === "booped") {
        await fetchAllLocked();
        await persist();
        emit();
        await notify("Bloopie", `Dynamic boop fired for ${account.label}`, "info");
        return "done";
      }
      await persist();
      emit();
      if (status === "failed") await notify("Bloopie", `Boop failed for ${account.label}`, "error");
      const stillOldReset = !!account.readError || account.fiveHourResetsAt === target.targetIso || account.weeklyResetsAt === target.targetIso;
      return stillOldReset && !context.isRetry ? "retry" : "done";
    });
  }
  const scheduler = new DynamicScheduler(
    settings,
    {
      onDue: (target, context) => handleDue(target, context).catch((error) => {
        orca.log(String(error));
        return "deferred";
      }),
      onPoll: async (ctx) => {
        await refreshAll(true, ctx.inActiveHours).catch((error) => orca.log(String(error)));
      }
    },
    persisted.lastCheckAt || Date.now()
  );
  function updateSchedule() {
    scheduler.update(
      settings,
      accounts.map((a) => boopQuota(a, settings))
    );
  }
  function schedule(enabled, wake = false) {
    return transaction(async () => {
      if (typeof enabled !== "boolean" || typeof wake !== "boolean")
        throw new Error("Invalid schedule");
      const result = await syncOsSchedule({
        enabled,
        wake,
        intervalMinutes: settings.pollIntervalMinutes,
        scriptPath: resolveCliBoopPath(),
        logPath: path6.join(stateDir, "cli-boop.log"),
        stateDir
      });
      const message = result.ok ? enabled ? "OS scheduler synced" : "OS scheduler removed" : `OS scheduler sync failed: ${result.error}`;
      if (result.ok) persisted.osScheduled = enabled;
      logEvent(message, result.ok ? "info" : "error");
      await persist();
      emit();
      await notify("Bloopie", message, result.ok ? "info" : "error");
      if (!result.ok) throw new Error(message);
      return panelState();
    });
  }
  disposables.push(
    orca.settings.onDidChange(() => {
      void serialize(async () => {
        settings = await readHostSettings();
        await saveDiskSettings(settings, stateDir);
        updateSchedule();
        emit();
      }).catch((error) => orca.log(String(error)));
    }),
    orca.events.on("agent.status.changed", () => {
      void scheduler.onWakeEvent();
    }),
    orca.events.on("workspace.changed", () => {
      void scheduler.onWakeEvent();
    }),
    orca.panels.handle("boop.action", async (action) => {
      switch (action.type) {
        case "state":
          return accountLoadAttempted ? panelState() : panelOperation("refresh", refreshPanel);
        case "refresh":
          return panelOperation("refresh", refreshFromPanel);
        case "boopAll":
          return panelOperation("boopAll", () => refreshAll(false, true, true));
        case "boop":
          return panelOperation(
            `boop:${action.key}`,
            () => boopOne(action.key, action.force === true)
          );
        case "switch":
          return panelOperation(`switch:${action.key}`, () => switchOne(action.key));
        case "meta": {
          return panelOperation(
            `meta:${action.key}`,
            () => transaction(async () => {
              if (!accounts.some((a) => accountKey(a) === action.key))
                throw new Error("Unknown account");
              const prev = persisted.meta[action.key] ?? {
                isShared: false,
                excludedFromAutoBoop: false
              };
              persisted.meta[action.key] = {
                isShared: typeof action.patch.isShared === "boolean" ? action.patch.isShared : prev.isShared,
                excludedFromAutoBoop: typeof action.patch.excludedFromAutoBoop === "boolean" ? action.patch.excludedFromAutoBoop : prev.excludedFromAutoBoop,
                ...typeof action.patch.customNote === "string" ? { customNote: action.patch.customNote } : prev.customNote !== void 0 ? { customNote: prev.customNote } : {}
              };
              accounts = applyMetaAndLedger(accounts, persisted, Date.now(), settings);
              updateSchedule();
              await persist();
              return emit();
            }),
            false
          );
        }
        case "settings":
          return panelOperation("settings", () => applySettingsPatch(action.patch), false);
        case "view": {
          return panelOperation(
            "view",
            () => transaction(async () => {
              persisted.uiViewState = sanitizeViewState(action.view);
              await persist();
              return emit();
            }),
            false
          );
        }
        case "schedule":
          return panelOperation("schedule", () => schedule(action.enabled, action.wake), false);
        default:
          throw new Error("Unknown action");
      }
    }),
    orca.commands.register("boop.boopAll", async () => {
      await refreshAll(false, true, true);
      return "Bloopie: finished booping eligible idle accounts";
    }),
    orca.commands.register("boop.switchRecommended", async () => {
      const view = explore(accounts, persisted.uiViewState, settings, Date.now());
      if (!view.best) return "Bloopie: no eligible recommended account";
      await switchOne(accountKey(view.best));
      return `Bloopie: switched to ${view.best.label}`;
    }),
    orca.commands.register("boop.refresh", async () => {
      await refreshFromPanel();
      if (accountLoadError) return accountLoadError;
      return `Bloopie: refreshed ${accounts.length} account(s)`;
    }),
    orca.commands.register("boop.toggleAuto", async () => {
      const next = !settings.autoBoopEnabled;
      await applySettingsPatch({ autoBoopEnabled: next });
      return `Bloopie: auto-boop ${next ? "enabled" : "disabled"}`;
    }),
    orca.commands.register("boop.syncOsSchedule", async () => {
      await schedule(true);
      return "Bloopie: OS scheduler synced";
    }),
    orca.commands.register("boop.open", async () => {
      const result = await runCli(
        "orca",
        ["plugin", "open", "alifadwitiyap.boop", "--panel", "boop", "--json"],
        { timeoutMs: 1e4 }
      );
      if (!result.ok) throw new Error(result.error);
      return "Bloopie: panel opened";
    })
  );
  activeCleanup = () => {
    disposed = true;
    scheduler.stop();
    for (const d of disposables) d.dispose();
    disposables.length = 0;
  };
  updateSchedule();
  void refreshPanel().catch((error) => orca.log(String(error)));
  void refreshAll(
    true,
    isWithinActiveHours(Date.now(), settings.activeHoursStart, settings.activeHoursEnd)
  ).catch((error) => orca.log(String(error)));
}
async function deactivate() {
  activeCleanup?.();
  activeCleanup = null;
}
export {
  deactivate,
  activate as default,
  formatStatusBar,
  selectForAutoSwitch
};
