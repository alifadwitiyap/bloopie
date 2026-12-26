// src/cli-boop.ts
import { readFile as readFile3 } from "node:fs/promises";
import { isAbsolute } from "node:path";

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
var PANEL_SNAPSHOT_TTL_MS = 24 * 60 * 60 * 1e3;
function invalidSnapshot() {
  throw new TypeError("Invalid panel snapshot");
}
function record(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return invalidSnapshot();
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return invalidSnapshot();
  return value;
}
function fields(schema) {
  return (value) => {
    const input = record(value);
    const output = {};
    for (const key in schema) {
      const field = schema[key](Object.hasOwn(input, key) ? input[key] : void 0);
      if (field !== void 0) output[key] = field;
    }
    return output;
  };
}
var text = (value) => typeof value === "string" ? value : invalidSnapshot();
var bool = (value) => typeof value === "boolean" ? value : invalidSnapshot();
var finite = (value) => typeof value === "number" && Number.isFinite(value) ? value : invalidSnapshot();
var percent = (value) => {
  const number = finite(value);
  return number >= 0 && number <= 100 ? number : invalidSnapshot();
};
var isoTimestamp = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;
var date = (value) => {
  const timestamp = text(value);
  return isoTimestamp.test(timestamp) && Number.isFinite(Date.parse(timestamp)) ? timestamp : invalidSnapshot();
};
var optional = (read) => (value) => value === void 0 ? void 0 : read(value);
var nullable = (read) => (value) => value === null ? null : read(value);
var array = (read) => (value) => Array.isArray(value) ? Array.from(value, read) : invalidSnapshot();
var oneOf = (choices) => (value) => choices.find((choice) => choice === value) ?? invalidSnapshot();
var nullablePercent = nullable(percent);
var nullableDate = nullable(date);
var strings = array(text);
var quotaWindowFields = {
  fiveHourRemainingPercent: nullablePercent,
  fiveHourResetsAt: nullableDate,
  weeklyRemainingPercent: nullablePercent,
  weeklyResetsAt: nullableDate
};
var readModelPool = fields({
  ...quotaWindowFields,
  poolId: text,
  label: text,
  models: strings
});
var readHistoricalWindow = fields({
  remainingPercent: percent,
  updatedAt: date,
  resetsAt: optional(date)
});
var historicalWindowFields = {
  fiveHour: optional(readHistoricalWindow),
  weekly: optional(readHistoricalWindow)
};
var readAccount = fields({
  ...quotaWindowFields,
  provider: text,
  accountId: text,
  label: text,
  email: optional(text),
  isActiveInOrca: bool,
  fiveHourUsedPercent: nullablePercent,
  weeklyUsedPercent: nullablePercent,
  weeklyReadAt: optional(date),
  weeklyLastResetAt: optional(date),
  effectiveRemainingPercent: nullablePercent,
  lastKnownQuota: optional(
    fields({ ...historicalWindowFields, poolLabel: optional(text) })
  ),
  quotaEstimate: optional(fields(historicalWindowFields)),
  modelPools: optional(array(readModelPool)),
  availableModels: strings,
  fetchedAt: date,
  readError: optional(text),
  isShared: bool,
  excludedFromAutoBoop: bool,
  customNote: optional(text),
  needsCheck: optional(bool),
  cooldownUntil: optional(finite),
  stealthRetryAt: optional(finite),
  rolloverEligible: optional(bool),
  rolloverLastBoopAt: optional(finite),
  rolloverCycleBlocked: optional(bool),
  rolloverQueuedUntil: optional(finite)
});
var readView = fields({
  providers: strings,
  model: text,
  statuses: array(oneOf(statuses)),
  search: text,
  groupBy: oneOf(groups),
  sortBy: oneOf(sorts)
});
var readAccounts = array(readAccount);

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
  const record2 = options.record;
  const cooldownMs = settings.cooldownMinutes * 6e4;
  if (!idle) {
    return { eligible: false, reason: "not_idle", cycleKey };
  }
  if (!isFreshWeeklyQuota(account, now)) {
    return { eligible: false, reason: "unreadable_quota", cycleKey };
  }
  if (account.needsCheck || record2?.needsCheck) {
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
  if (record2) {
    const elapsed = now - record2.lastBoopAt;
    if (elapsed < cooldownMs) {
      return { eligible: false, reason: "cooldown", cycleKey };
    }
    if (record2.recoveryAttemptedAt === record2.lastBoopAt) {
      return { eligible: false, reason: "needs_check", cycleKey };
    }
    if (record2.lastCycleKey === cycleKey && !isRecoveryPending(record2)) {
      return {
        eligible: false,
        reason: cycleKey === "idle" ? "needs_check" : "already_booped_cycle",
        cycleKey
      };
    }
  }
  return { eligible: true, reason: "ok", cycleKey };
}
function isRecoveryPending(record2) {
  return !!record2 && !record2.needsCheck && record2.recoveryAttemptedAt !== void 0 && record2.recoveryAttemptedAt > record2.lastBoopAt;
}
function reconcileNeedsCheck(account, record2, now, cooldownMinutes) {
  if (!record2) return void 0;
  if (!isReadableQuota(account)) return record2;
  if (!isUnstarted(account, now)) {
    return {
      lastBoopAt: record2.lastBoopAt,
      lastCycleKey: parseMs(account.fiveHourResetsAt) === null ? "active" : deriveCycleKey(account, now),
      needsCheck: false
    };
  }
  const cooldownMs = cooldownMinutes * 6e4;
  if (isRecoveryPending(record2)) return record2;
  if (record2.needsCheck && now - record2.lastBoopAt >= 2 * cooldownMs && (record2.recoveryAttemptedAt === void 0 || record2.recoveryAttemptedAt < record2.lastBoopAt)) {
    return { ...record2, needsCheck: false, recoveryAttemptedAt: now };
  }
  if (!record2.needsCheck && (record2.recoveryAttemptedAt === record2.lastBoopAt || record2.lastCycleKey === "idle" || record2.lastCycleKey === deriveCycleKey(account, now)) && now - record2.lastBoopAt >= cooldownMs) {
    return { ...record2, needsCheck: true };
  }
  return record2;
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
  const date2 = new Date(now);
  const current = date2.getHours() * 60 + date2.getMinutes();
  if (startMin <= endMin) {
    return current >= startMin && current <= endMin;
  }
  return current >= startMin || current <= endMin;
}

// src/core/rollover.ts
var MINUTE_MS = 6e4;
var WINDOW_MS = 300 * MINUTE_MS;
function upcomingResetMs(resetsAt, now) {
  const reset = parseMs(resetsAt);
  return reset !== null && reset > now ? reset - now : null;
}
function computeWeeklyPressure(account, now) {
  const remaining = account.weeklyRemainingPercent;
  const reset = upcomingResetMs(account.weeklyResetsAt, now);
  if (remaining === null || !Number.isFinite(remaining) || remaining <= 0 || reset === null)
    return null;
  return remaining / Math.max(0.25, reset / 36e5);
}
function compareWeeklyPressure(a, b, now) {
  const pressureA = computeWeeklyPressure(a, now) ?? 0;
  const pressureB = computeWeeklyPressure(b, now) ?? 0;
  const resetA = upcomingResetMs(a.weeklyResetsAt, now) ?? Infinity;
  const resetB = upcomingResetMs(b.weeklyResetsAt, now) ?? Infinity;
  return pressureB - pressureA || resetA - resetB || (b.weeklyRemainingPercent ?? -1) - (a.weeklyRemainingPercent ?? -1);
}
function resolveProviderStrategy(provider, settings) {
  if (Object.hasOwn(settings.providerStrategies, provider))
    return settings.providerStrategies[provider];
  return settings.staggeredBoopMinutes > 0 ? { mode: "rollover", manualGapMinutes: settings.staggeredBoopMinutes } : { mode: "instant" };
}
function computeRolloverPlan(provider, accounts, settings, ledger, now) {
  const strategy = resolveProviderStrategy(provider, settings);
  const plan = {
    mode: strategy.mode,
    gapMinutes: 0,
    eligibleCount: 0,
    entries: /* @__PURE__ */ new Map()
  };
  const occupiedStarts = [];
  const idle = [];
  for (const account of accounts) {
    if (account.provider !== provider || account.isShared || account.excludedFromAutoBoop || account.rolloverEligible === false)
      continue;
    const key = accountKey(account);
    if (!isReadableQuota(account)) continue;
    const record2 = ledger[key];
    const lastBoopAt = record2?.lastBoopAt ?? account.rolloverLastBoopAt;
    const recent = lastBoopAt !== void 0 && lastBoopAt <= now && now - lastBoopAt < WINDOW_MS;
    if (!isUnstarted(account, now)) {
      plan.eligibleCount++;
      const reset = upcomingResetMs(account.fiveHourResetsAt, now);
      if (reset !== null) occupiedStarts.push(now + reset - WINDOW_MS);
      else if (recent) occupiedStarts.push(lastBoopAt);
      continue;
    }
    const guard = shouldBoop(account, settings, now, {
      supportsIsolatedProfile: true,
      providerActive: false,
      record: record2
    });
    const anchored = recent && !account.needsCheck && !record2?.needsCheck;
    if (anchored) occupiedStarts.push(lastBoopAt);
    const cycleBlocked = guard.reason === "already_booped_cycle" || guard.reason === "needs_check" || guard.eligible && account.rolloverCycleBlocked;
    if (guard.eligible && !cycleBlocked) {
      idle.push(account);
      plan.eligibleCount++;
    } else if (guard.reason === "cooldown" || anchored && cycleBlocked) {
      plan.eligibleCount++;
    }
  }
  if (strategy.mode !== "rollover" || plan.eligibleCount <= 1) return plan;
  plan.gapMinutes = strategy.manualGapMinutes ?? Math.max(1, Math.min(180, Math.floor(300 / plan.eligibleCount)));
  const gapMs = plan.gapMinutes * MINUTE_MS;
  occupiedStarts.sort((a, b) => a - b);
  idle.sort(
    (a, b) => compareWeeklyPressure(a, b, now) || accountKey(a).localeCompare(accountKey(b))
  );
  let cursor = now;
  for (const account of idle) {
    for (const start of occupiedStarts) {
      if (Math.abs(cursor - start) < gapMs) cursor = start + gapMs;
    }
    const key = accountKey(account);
    plan.entries.set(key, {
      key,
      status: cursor === now ? "ready" : "queued",
      nextBoopAt: cursor,
      gapMinutes: plan.gapMinutes
    });
    cursor += gapMs;
  }
  return plan;
}

// src/core/priority.ts
function finiteOrNull(value) {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}
function computeEffectiveRemaining(fiveHourRemaining, weeklyRemaining) {
  const five = finiteOrNull(fiveHourRemaining);
  const weekly = finiteOrNull(weeklyRemaining);
  if (five !== null && weekly !== null) return Math.min(five, weekly);
  return five ?? weekly;
}

// src/core/selector.ts
var EXPIRING_FIVE_HOUR_MS = 30 * 6e4;
var EXPIRING_WEEKLY_MS = 6 * 36e5;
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
    orca: ">=1.4.274"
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
        icon: {
          path: "M2 14 C2 9 5 7 9 7 C14 7 15 11 16 13 C17 14 19 13 19 11 C17 11 16 9 16 7 C18 7 19 8 20 9 C20 7 21 6 23 6 C23 9 22 10 21 11 C21 17 16 20 10 20 C5 20 2 18 2 14 Z M7 13 L7 13.5 M9 4 Q8 2 6 2 M11 4 Q12 2 14 2"
        }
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
        key: "antigravityStealthRefreshEnabled",
        title: "Antigravity stealth auto-refresh",
        type: "boolean",
        default: true,
        description: "Refresh inactive Antigravity accounts while Orca is idle"
      },
      {
        key: "antigravityStealthRefreshIntervalMinutes",
        title: "Antigravity stealth refresh interval (minutes)",
        type: "integer",
        default: 20,
        description: "Average minutes between idle refreshes during active hours",
        minimum: 10,
        maximum: 120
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
        description: "Legacy Rollover gap in minutes for providers without an explicit strategy. Zero disables the fallback.",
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
        key: "providerStrategies",
        title: "Provider Bloop strategies",
        type: "string",
        default: "{}",
        description: "Map of provider ID to Instant or Rollover mode and an optional manual gap (1\u2013180 minutes)"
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
  antigravityStealthRefreshEnabled: true,
  antigravityStealthRefreshIntervalMinutes: 20,
  postResetBufferMinutes: 2,
  cooldownMinutes: 15,
  activeHoursStart: "00:00",
  activeHoursEnd: "23:59",
  autoBoopMinWeeklyPercent: 5,
  sharedMinRemainingPercent: 15,
  weeklyPaceGuardThresholdPercent: 20,
  staggeredBoopMinutes: 0,
  providerStrategies: {},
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
    let value = input[key];
    if (key === "antigravityStealthRefreshIntervalMinutes" && typeof value === "number" && Number.isInteger(value) && value >= 1 && value < 10)
      value = 10;
    const invalid = new Error(`Invalid setting: ${key}`);
    if (key === "providerStrategies") {
      const map = typeof value === "string" ? JSON.parse(value) : value;
      if (!map || typeof map !== "object" || Array.isArray(map)) throw invalid;
      const strategies = {};
      for (const [id, item] of Object.entries(map)) {
        if (!/^[a-z][a-z0-9-]*$/.test(id) || !item || typeof item !== "object" || Array.isArray(item) || !("mode" in item) || item.mode !== "instant" && item.mode !== "rollover")
          throw invalid;
        const manualGapMinutes = "manualGapMinutes" in item ? item.manualGapMinutes : void 0;
        if (manualGapMinutes !== void 0 && (typeof manualGapMinutes !== "number" || !Number.isInteger(manualGapMinutes) || manualGapMinutes < 1 || manualGapMinutes > 180))
          throw invalid;
        strategies[id] = {
          mode: item.mode,
          ...manualGapMinutes === void 0 ? {} : { manualGapMinutes }
        };
      }
      settings.providerStrategies = strategies;
    } else if (key === "providerModels" || key === "providerCustomArgs") {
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
var SCHEDULE_ENV_KEYS = [
  "BLOOPIE_STATE_DIR",
  "ORCA_CLI_COMMAND",
  "ORCA_USER_DATA_PATH",
  "PATH"
];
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
    lastCheckAt: typeof obj.lastCheckAt === "number" && Number.isFinite(obj.lastCheckAt) ? obj.lastCheckAt : 0,
    ...sanitizeStealthRestore(obj.pendingStealthRestore)
  };
}
function sanitizeStealthRestore(raw) {
  if (!raw || typeof raw !== "object") return {};
  const { provider, originAccountId, targetAccountId, startedAt } = raw;
  if (provider !== "antigravity" || typeof originAccountId !== "string" || !originAccountId.trim() || typeof targetAccountId !== "string" || !targetAccountId.trim() || originAccountId === targetAccountId || typeof startedAt !== "number" || !Number.isSafeInteger(startedAt) || startedAt < 0)
    return {};
  return { pendingStealthRestore: { provider, originAccountId, targetAccountId, startedAt } };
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
async function loadDiskSettings(stateDir = getStateDir()) {
  let raw;
  try {
    raw = JSON.parse(await readFile(path.join(stateDir, "settings.json"), "utf8"));
  } catch (error) {
    if (error.code !== "ENOENT" || !stateDir.endsWith("bloopie"))
      throw error;
    const legacyDir = `${stateDir.slice(0, -"bloopie".length)}orca-boop`;
    raw = JSON.parse(await readFile(path.join(legacyDir, "settings.json"), "utf8"));
    await atomicWriteJson(path.join(stateDir, "settings.json"), raw);
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw) || typeof raw.autoBoopEnabled !== "boolean")
    throw new Error("Invalid stored settings");
  return parseSettings(raw);
}
async function claimCronPoll(stateDir, now, intervalMinutes) {
  const file = path.join(stateDir, "cron-last-poll.json");
  const minute = Math.floor(now / 6e4);
  try {
    const previous = JSON.parse(await readFile(file, "utf8"));
    if (typeof previous !== "number" || !Number.isSafeInteger(previous)) {
      throw new Error("Invalid stored cron timestamp");
    }
    if (minute >= previous && minute - previous < intervalMinutes) return false;
  } catch (error) {
    if (errorCode(error) !== "ENOENT") throw error;
  }
  await atomicWriteJson(file, minute);
  return true;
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

// src/providers/orca-cli.ts
import { execFile } from "node:child_process";
import { constants, realpathSync, statSync } from "node:fs";
import { access, mkdtemp, rm } from "node:fs/promises";
import os2 from "node:os";
import path3 from "node:path";
import { setTimeout as delay } from "node:timers/promises";

// src/providers/quota-store.ts
import { readFile as readFile2 } from "node:fs/promises";
import os from "node:os";
import path2 from "node:path";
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
function computePercentPair(usedPercent) {
  const normalized = normalizeUsedPercent(usedPercent);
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
  const date2 = new Date(ms);
  return Number.isNaN(date2.getTime()) ? null : date2.toISOString();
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
  const { usedPercent, remainingPercent } = computePercentPair(usedRaw);
  const isAntigravitySession = provider === "antigravity" && (windowName === "session" || windowName.endsWith("-5h"));
  const resetsAt = resetEpochSeconds !== null ? epochToIso(resetEpochSeconds, "s") : null;
  return {
    usedPercent,
    remainingPercent,
    resetsAt: isAntigravitySession ? antigravitySessionReset(usedPercent, resetsAt, updatedAtMs) : resetsAt,
    updatedAtMs
  };
}
function emptyWindow() {
  return { usedPercent: null, remainingPercent: null, resetsAt: null, updatedAtMs: null };
}
function antigravitySessionReset(usedPercent, resetsAt, updatedAtMs) {
  const resetMs = parseMs(resetsAt);
  return (usedPercent === null || usedPercent === 0) && updatedAtMs !== null && resetMs !== null && resetMs - updatedAtMs >= IDLE_RESET_THRESHOLD_MS ? null : resetsAt;
}
function parseRateWindow(window, updatedAtMs, nowMs, isAntigravitySession = false) {
  if (!window || !isRecord(window)) return emptyWindow();
  const resetsAtMs = typeof window.resetsAt === "number" && Number.isFinite(window.resetsAt) && window.resetsAt > 0 ? window.resetsAt : null;
  if (resetsAtMs !== null && resetsAtMs <= nowMs) return emptyWindow();
  const { usedPercent, remainingPercent } = computePercentPair(
    typeof window.usedPercent === "number" ? window.usedPercent : null
  );
  const resetsAt = resetsAtMs !== null ? epochToIso(resetsAtMs, "ms") : null;
  return {
    usedPercent,
    remainingPercent,
    resetsAt: isAntigravitySession ? antigravitySessionReset(usedPercent, resetsAt, updatedAtMs) : resetsAt,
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
async function readProviderQuotaHistory(provider, stateDir = getStateDir()) {
  const [history, snapshots] = await Promise.all([
    readUsageReadings(),
    storedQuotaReadings(provider, stateDir)
  ]);
  return mergeQuotaReadings(history, snapshots);
}

// src/providers/snapshot-builder.ts
function lookupAntigravityHistory(readings, accountId, nowMs) {
  function lookup(windowName) {
    const points = readings?.series[`local|antigravity|${accountId}|${windowName}`]?.points;
    let latestTimestamp = 0;
    let latest;
    for (const [timestamp, usedPercent, reset] of points ?? []) {
      if (timestamp <= latestTimestamp || timestamp * 1e3 > nowMs) continue;
      const updatedAt = epochToIso(timestamp, "s");
      const { remainingPercent } = computePercentPair(usedPercent);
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
var DEFAULT_LIST_CACHE_TTL_MS = 5e3;
var MAX_OUTPUT_BYTES = 2 * 1024 * 1024;
function isVaultPath(targetPath) {
  const segments = path3.normalize(targetPath).split(/[\\/]+/);
  return segments.some((segment) => segment.toLowerCase() === "vault");
}
function resolvePathInside(baseDir, ...segments) {
  if (!baseDir || segments.some((s) => !s || s.includes("\0"))) return null;
  const resolvedBase = path3.resolve(baseDir);
  const resolvedTarget = path3.resolve(resolvedBase, ...segments);
  const relative = path3.relative(resolvedBase, resolvedTarget);
  if (!relative || relative.startsWith("..") || path3.isAbsolute(relative)) return null;
  return resolvedTarget;
}
function verifyProfileDir(dir, allowedBaseDir) {
  if (!dir || typeof dir !== "string" || dir.includes("\0")) return null;
  if (!path3.isAbsolute(dir)) return null;
  if (isVaultPath(dir)) return null;
  const resolved = path3.resolve(dir);
  try {
    const real = realpathSync(resolved);
    if (isVaultPath(real) || !statSync(real).isDirectory()) return null;
    if (allowedBaseDir) {
      const relative = path3.relative(realpathSync(allowedBaseDir), real);
      if (!relative || relative.startsWith("..") || path3.isAbsolute(relative)) return null;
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
    const base = path3.join(dataRoot, "codex-accounts");
    const candidate = resolvePathInside(base, accountId, "home");
    return candidate ? verifyProfileDir(candidate, base) : null;
  }
  if (provider === "claude") {
    const base = path3.join(dataRoot, "claude-accounts");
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
function newResolutionCache(key) {
  return {
    key,
    revision: 0,
    executables: /* @__PURE__ */ new Map(),
    invocations: /* @__PURE__ */ new Map()
  };
}
var resolutionCache = newResolutionCache("");
function getResolutionCache() {
  const key = JSON.stringify([
    process.env.PATH,
    process.env.ORCA_CLI_COMMAND,
    process.cwd(),
    ...process.platform === "linux" ? [os2.homedir(), getOrcaDataRoot()] : []
  ]);
  if (resolutionCache.key !== key) resolutionCache = newResolutionCache(key);
  return resolutionCache;
}
function invalidateCliInvocation(command) {
  const { executables, invocations } = getResolutionCache();
  const executable = invocations.get(command)?.executable ?? executables.get(command);
  resolutionCache.revision++;
  executables.delete(command);
  invocations.delete(command);
  if (!executable) return;
  for (const [alias, resolved] of executables) {
    if (resolved === executable) executables.delete(alias);
  }
  for (const [alias, invocation] of invocations) {
    if (invocation.executable === executable) invocations.delete(alias);
  }
}
async function resolveExecutable(command) {
  const cache = getResolutionCache();
  const cached = cache.executables.get(command);
  if (cached) return cached;
  const revision = cache.revision;
  const executable = await findExecutable(command);
  if (executable && cache.revision === revision) cache.executables.set(command, executable);
  return executable;
}
async function findExecutable(command) {
  if (command.includes(path3.sep) || command.includes("/")) {
    try {
      await access(command, constants.X_OK);
      return command;
    } catch {
      return null;
    }
  }
  const pathEnv = process.env.PATH ?? "";
  const dirs = pathEnv.split(path3.delimiter).filter(Boolean);
  const extensions = process.platform === "win32" && !/\.(exe|com)$/i.test(command) ? [".exe", ".com"] : [""];
  for (const dir of dirs) {
    for (const ext of extensions) {
      const candidate = path3.join(dir, `${command}${ext}`);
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
    const isLinuxShim = process.platform === "linux" && path3.basename(configured) === "orca" && path3.basename(path3.dirname(configured)) === "linux-orca-cli-shim";
    if (!isLinuxShim) {
      const executable = await resolveExecutable(configured);
      if (executable) return executable;
    }
  }
  if (process.platform === "linux") {
    for (const candidate of [
      path3.join(os2.homedir(), ".local", "bin", "orca-ide"),
      "orca-ide",
      path3.join(getOrcaDataRoot(), "linux-orca-cli-shim", "orca")
    ]) {
      const executable = await resolveExecutable(candidate);
      if (executable) return executable;
    }
    return null;
  }
  return await resolveExecutable("orca-ide") ?? await resolveExecutable("orca");
}
async function resolveCliInvocation(command) {
  const cache = getResolutionCache();
  const cached = cache.invocations.get(command);
  if (cached) return { executable: cached.executable, prefix: [...cached.prefix] };
  const revision = cache.revision;
  const invocation = await findCliInvocation(command);
  if (invocation && cache.revision === revision) {
    cache.invocations.set(command, {
      executable: invocation.executable,
      prefix: [...invocation.prefix]
    });
  }
  return invocation;
}
async function findCliInvocation(command) {
  const executable = command === "orca" ? await resolveOrcaExecutable() : await resolveExecutable(command);
  if (executable) return { executable, prefix: [] };
  if (process.platform !== "win32") return null;
  const packageEntry = command === "codex" ? ["@openai", "codex", "bin", "codex.js"] : command === "claude" ? ["@anthropic-ai", "claude-code", "cli.js"] : null;
  if (!packageEntry) return null;
  const node = await resolveExecutable("node");
  if (!node) return null;
  for (const directory of (process.env.PATH ?? "").split(path3.delimiter).filter(Boolean)) {
    const entry = path3.join(directory, "node_modules", ...packageEntry);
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
  if (options.signal?.aborted) return { ok: false, stdout: "", error: "Cancelled" };
  if (!invocation) return { ok: false, stdout: "", error: `${command} CLI missing from PATH` };
  const { executable, prefix } = invocation;
  const childEnv = command === "orca" ? { ...process.env, ...options.env, ORCA_CLI_COMMAND: void 0, ORCA_CLI_HANDOFF: void 0 } : options.env;
  return new Promise((resolve) => {
    const child = execFile(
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
      (error, stdout, stderr) => {
        if (error?.code === "ENOENT") invalidateCliInvocation(command);
        resolve(
          error ? {
            ok: false,
            stdout: "",
            error: error.killed ? `${command} timed out` : `${command} failed (${error.code ?? "unknown"})${stderr?.trim() ? `: ${stderr.trim().slice(0, 400)}` : ""}`
          } : { ok: true, stdout }
        );
      }
    );
    child.stdin?.on("error", () => void 0);
    child.stdin?.end();
  });
}
async function withTempCwd(fn) {
  const dir = await mkdtemp(path3.join(os2.tmpdir(), "bloopie-"));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => void 0);
  }
}
var cachedList = null;
var inFlightList = null;
function invalidateAccountList() {
  cachedList = null;
  inFlightList = null;
}
async function fetchOrcaAccountList(options) {
  const now = Date.now();
  if (!options?.forceRefresh && !options?.independent) {
    if (cachedList && now - cachedList.at < DEFAULT_LIST_CACHE_TTL_MS) return cachedList.result;
    if (inFlightList && now - inFlightList.at < DEFAULT_LIST_CACHE_TTL_MS) {
      return inFlightList.request;
    }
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
    return { data: parsed, rawJson: res.stdout };
  })();
  const flight = { at: now, request };
  inFlightList = flight;
  try {
    const result = await request;
    if (result.data && inFlightList === flight) cachedList = { at: now, result };
    return result;
  } finally {
    if (inFlightList === flight) {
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
  invalidateAccountList();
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
        options?.accountList ?? fetchOrcaAccountList(),
        options?.readings ?? readUsageReadings(),
        options?.availableModels ?? listAvailableModels()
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
          timeoutMs: options.timeoutMs,
          signal: options.signal
        })
      );
      if (id === "antigravity") invalidateAccountList();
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

// src/core/switcher.ts
var defaultExecCli = async (file, args, timeoutMs) => {
  const result = await runCli(file, args, { timeoutMs });
  if (!result.ok) throw new Error(result.error);
  return result.stdout;
};
function parseAgentListActive(raw, provider) {
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return null;
    if ("ok" in parsed && parsed.ok !== true) return null;
    const result = parsed.result;
    if (!result || typeof result !== "object") return null;
    const { agents, truncated } = result;
    if (truncated !== void 0 && truncated !== false || !Array.isArray(agents)) return null;
    let anyActive = false;
    for (const entry of agents) {
      if (!entry || typeof entry !== "object") return null;
      const { agent, state } = entry;
      if (typeof agent !== "string" || !agent.trim() || typeof state !== "string" || !state.trim())
        return null;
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
    const record2 = state.ledger[key];
    const reconciled = reconcileNeedsCheck(boopQuota(temp, settings), record2, now, cooldownMinutes);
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
function rolloverQuotaAccounts(accounts, settings, now) {
  return accounts.flatMap((account) => {
    const projected = boopQuota(account, settings);
    if (projected.profileDir || !isUnstarted(projected, now)) return [projected];
    if (resolveProviderStrategy(projected.provider, settings).mode === "rollover") return [];
    return [{ ...projected, rolloverEligible: false }];
  });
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
  if (!force && !deps.bypassRollover && !target.isShared && resolveProviderStrategy(target.provider, settings).mode === "rollover") {
    const entry = computeRolloverPlan(
      target.provider,
      rolloverQuotaAccounts(accounts, settings, now),
      settings,
      state.ledger,
      now
    ).entries.get(key);
    if (entry?.status === "queued") {
      log(
        `Skipped ${key}: rollover queued (${Math.ceil((entry.nextBoopAt - now) / 6e4)}m)`,
        "info"
      );
      deps.onRolloverQueued?.();
      return "skipped";
    }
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
var MAX_STDOUT_BYTES = 1024 * 1024;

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

// src/cli-boop.ts
var ADAPTERS = [antigravity, claude, codex];
async function runCliBoop() {
  const dryRun = process.argv.includes("--dry-run");
  const configArg = process.argv.find((arg) => arg.startsWith("--schedule-config="));
  if (configArg) {
    const environment = JSON.parse(
      await readFile3(configArg.slice("--schedule-config=".length), "utf8")
    );
    for (const key of SCHEDULE_ENV_KEYS) {
      const value = environment?.[key];
      if (typeof value !== "string" || value.includes("\0") || (key === "BLOOPIE_STATE_DIR" || key === "ORCA_USER_DATA_PATH") && !isAbsolute(value)) {
        throw new Error(`Invalid schedule configuration: ${key}`);
      }
      process.env[key] = value;
    }
  }
  const cron = !dryRun && process.argv.includes("--cron");
  const stateDir = getStateDir();
  await withDiskLock(stateDir, async () => {
    const now = Date.now();
    const settings = await loadDiskSettings(stateDir);
    const loadedState = cron ? void 0 : await loadDiskState(stateDir);
    if (!settings.autoBoopEnabled) {
      return;
    }
    if (!isWithinActiveHours(now, settings.activeHoursStart, settings.activeHoursEnd)) {
      return;
    }
    if (cron && !await claimCronPoll(stateDir, now, settings.pollIntervalMinutes)) return;
    const state = loadedState ?? await loadDiskState(stateDir);
    let booped = 0;
    let failed = 0;
    for (const adapter of ADAPTERS) {
      try {
        if (!await adapter.isInstalled()) continue;
        const snapshots = await adapter.fetchAccounts({ persistQuota: !dryRun }).catch(async (error) => {
          if (!adapter.supportsIsolatedProfile()) throw error;
          const accounts2 = state.isolatedAccounts.filter((key) => key.startsWith(`${adapter.id}:`)).map((key) => ({ id: key.slice(adapter.id.length + 1) })).filter((a) => isSafeAccountId(a.id));
          if (!accounts2.length) throw error;
          return buildProviderSnapshots({
            provider: adapter.id,
            listResult: { providers: { [adapter.id]: { accounts: accounts2 } }, rateLimits: {} },
            readings: await readProviderQuotaHistory(adapter.id, stateDir),
            availableModels: [],
            resolveProfileDir: (a) => resolveAccountProfileDir(adapter.id, a.id) ?? void 0
          });
        });
        const accounts = applyMetaAndLedger(snapshots, state, Date.now(), settings, true);
        const providerActive = await detectProviderActive(adapter.id);
        for (const account of accounts) {
          const status = await evaluateAndBoopAccount(account, {
            adapter,
            accounts,
            settings,
            state,
            stateDir,
            providerActive,
            dryRun,
            automatic: true,
            log: (message, level) => {
              state.activity = appendActivity(
                state.activity,
                `[cli] ${message}`,
                level,
                Date.now()
              );
            }
          });
          if (status === "booped") booped++;
          if (status === "failed") failed++;
        }
      } catch (err) {
        failed++;
        state.activity = appendActivity(
          state.activity,
          `[cli] ${adapter.displayName} error: ${err instanceof Error ? err.message : String(err)}`,
          "error",
          now
        );
      }
    }
    state.lastCheckAt = now;
    if (!dryRun) {
      await saveDiskState(state, stateDir);
    }
    process.stdout.write(`cli-boop: ${booped} booped, ${failed} failed
`);
  });
}
runCliBoop().catch((err) => {
  process.stderr.write(`cli-boop fatal: ${err instanceof Error ? err.message : String(err)}
`);
  process.exitCode = 1;
});
