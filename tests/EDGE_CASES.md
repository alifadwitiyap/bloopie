# Orca Boop — Edge-Case Test Matrix

Covers every guard, timer, tier, active-hours/wake path, auto-switch gate, `explore()` filter/group/sort/hero rule, concurrency lock, and CLI/OS scheduler safety check.

## 1. Eligibility Guards (`src/core/guard.ts`)

| ID  | Scenario                                          | Input / Setup                                                                               | Expected                                                            |
| :-- | :------------------------------------------------ | :------------------------------------------------------------------------------------------ | :------------------------------------------------------------------ |
| G1  | Read error present                                | `readError: "timeout"`, `fiveHourUsedPercent: 0`                                            | `eligible: false`, `reason: "read_error"`                           |
| G2  | Unreadable quota                                  | `fiveHourUsedPercent: null`, `fiveHourResetsAt: null`                                       | `eligible: false`, `reason: "unreadable_quota"`                     |
| G3  | Invalid reset timestamp + null used               | `fiveHourUsedPercent: null`, `fiveHourResetsAt: "bad"`                                      | `eligible: false`, `reason: "unreadable_quota"`                     |
| G4  | Excluded account                                  | `excludedFromAutoBoop: true`, idle 0%                                                       | `eligible: false`, `reason: "excluded"`                             |
| G5  | Weekly exhausted                                  | `weeklyRemainingPercent: 0`, idle 0%                                                        | `eligible: false`, `reason: "weekly_exhausted"`                     |
| G6  | Weekly too low (`<= 5%`, reset > 24h)             | `weeklyRemainingPercent: 5`, `weeklyResetsAt: now + 30h`                                    | `eligible: false`, `reason: "weekly_too_low"`                       |
| G7  | Weekly low boundary (`<= 5%`, reset <= 24h)       | `weeklyRemainingPercent: 5`, `weeklyResetsAt: now + 20h`                                    | `eligible: true`, `reason: "ok"` (allowed near weekly reset)        |
| G8  | Weekly low + unreadable weekly reset              | `weeklyRemainingPercent: 3`, `weeklyResetsAt: null`                                         | `eligible: false`, `reason: "weekly_too_low"` (fail closed)         |
| G9  | Weekly just above floor                           | `weeklyRemainingPercent: 6`, `weeklyResetsAt: now + 72h`, idle 0%                           | `eligible: true`, `reason: "ok"`                                    |
| G10 | Active 5h window (not idle)                       | `fiveHourUsedPercent: 10`, `fiveHourResetsAt: now + 4h`                                     | `eligible: false`, `reason: "not_idle"`                             |
| G11 | Shifting idle placeholder (`>= 4h 59m`)           | `fiveHourUsedPercent: null`, `fiveHourResetsAt: now + 299m`                                 | `eligible: true`, `reason: "ok"`, `cycleKey: "idle"`                |
| G12 | Just under placeholder (`4h 58m 59s`)             | `fiveHourUsedPercent: 1`, `fiveHourResetsAt: now + 299m - 1000`                             | `eligible: false`, `reason: "not_idle"`, `cycleKey: "reset:..."`    |
| G13 | Within 15m cooldown (`cooldownUntil`)             | `cooldownUntil: now + 60_000`                                                               | `eligible: false`, `reason: "cooldown"`                             |
| G14 | Within 15m cooldown (ledger)                      | `record.lastBoopAt = now - 14m`                                                             | `eligible: false`, `reason: "cooldown"`                             |
| G15 | Cooldown expired, still idle (`cycleKey: "idle"`) | `record: { lastBoopAt: now - 16m, lastCycleKey: "idle" }`                                   | `eligible: false`, `reason: "needs_check"`                          |
| G16 | `reconcileNeedsCheck` marks persistent 0%         | idle + `lastCycleKey: "idle"` + elapsed >= 15m                                              | `record.needsCheck === true`                                        |
| G17 | `reconcileNeedsCheck` clears when usage > 0%      | `fiveHourUsedPercent: 5`, `resetsIn: 3h`, `record.needsCheck: true`                         | `record.needsCheck === false`                                       |
| G18 | Same real reset cycle already booped              | `record: { lastBoopAt: now - 20m, lastCycleKey: "reset:<iso>" }`                            | `eligible: false`, `reason: "already_booped_cycle"`                 |
| G19 | Non-isolated adapter + active session             | `supportsIsolatedProfile: false`, `providerActive: true`                                    | `eligible: false`, `reason: "skipped_active_session"`               |
| G20 | Non-isolated adapter + unknown session            | `supportsIsolatedProfile: false`, `providerActive: null`                                    | `eligible: false`, `reason: "skipped_active_session"` (fail closed) |
| G21 | Non-isolated adapter + confirmed idle             | `supportsIsolatedProfile: false`, `providerActive: false`                                   | `eligible: true`, `reason: "ok"`                                    |
| G22 | Isolated adapter ignores active session           | `supportsIsolatedProfile: true`, `providerActive: true`                                     | `eligible: true`, `reason: "ok"`                                    |
| G23 | Manual force bypasses guards                      | `force: true` on `readError` / `weekly_exhausted` / `needs_check` / `cooldown` / `excluded` | `eligible: true`, `reason: "forced"`                                |
| G24 | Force attempt clears `needs_check`                | `recordBoopAttempt(cycleKey, now)`                                                          | `needsCheck: false`, `lastBoopAt: now`                              |

## 2. Dynamic Timers & Scheduler (`src/core/scheduler.ts`)

| ID  | Scenario                                       | Input / Setup                                              | Expected                                                     |
| :-- | :--------------------------------------------- | :--------------------------------------------------------- | :----------------------------------------------------------- |
| T1  | Active reset armed at `resetsAt + buffer`      | `fiveHourResetsAt: now + 90m`, `postResetBufferMinutes: 2` | `fireAt === now + 92m`                                       |
| T2  | Buffer 0m                                      | `postResetBufferMinutes: 0`                                | `fireAt === resetsAt`                                        |
| T3  | Idle placeholder excluded from dynamic timer   | `fiveHourResetsAt: now + 299m`                             | Not in `computeNextTargets()`                                |
| T4  | Weekly exhausted account armed at weekly reset | `weeklyRemainingPercent: 0`, `weeklyResetsAt: now + 48h`   | `fireAt === weeklyResetsAt + buffer`                         |
| T5  | Both 5h and weekly candidates                  | Picks earliest `fireAt`                                    | Single target per account                                    |
| T6  | Excluded or `readError` account                | `excludedFromAutoBoop: true` or `readError: "err"`         | Skipped from targets                                         |
| T7  | Long weekly delay > `MAX_TIMEOUT_MS`           | `fireAt - now > 2_147_483_647`                             | Chunks timer at `MAX_TIMEOUT_MS` and re-arms                 |
| T8  | Server clock skew retry once                   | `onDue` returns `"retry"` on first call                    | Schedules 1 retry at `+2m`; second `"retry"` does NOT re-arm |
| T9  | `stop()` cleans up timers & poll interval      | Call `scheduler.stop()`                                    | All pending handles cleared; later callbacks ignored         |
| T10 | `autoBoopEnabled: false`                       | `update(disabledSettings, accounts)`                       | Clears dynamic targets; fallback poll still runs             |

## 3. Priority Ranking — All 6 Tiers (`src/core/priority.ts`)

| ID  | Scenario                              | Input / Setup                                                    | Expected                                                         |
| :-- | :------------------------------------ | :--------------------------------------------------------------- | :--------------------------------------------------------------- |
| P1  | Tier 1A — 5h Urgent Reset             | active, `5hResetsIn: 45m`, `effective: 15%`, `weekly: 50%`       | `tier: "1A"`, `status: "active"`                                 |
| P2  | Tier 1A blocked by `effective < 15%`  | `5hRem: 80%`, `weeklyRem: 8%`, `5hResetsIn: 20m`                 | `effective: 8%`, NOT `1A` (falls to `3B` or `2`)                 |
| P3  | Tier 1A ignores past reset (`< 0`)    | `5hResetsIn: -1m`                                                | NOT `1A`                                                         |
| P4  | Tier 1A tie-break order               | Equal `5hResetsIn`, `effective: 60%` vs `40%`, then `isShared`   | Higher effective first, then `isShared: true`, then `accountKey` |
| P5  | Tier 1B — Weekly Expiring Soon        | active, `weeklyResetsIn: 24h`, `weeklyRem: 25%`                  | `tier: "1B"`, outranks Tier 2                                    |
| P6  | Tier 1B blocked by `weeklyRem < 25%`  | `weeklyResetsIn: 12h`, `weeklyRem: 24%`                          | NOT `1B`                                                         |
| P7  | Tier 2 — Shared                       | active, `isShared: true`, `weeklyRem: 5%`, `weeklyResetsIn: 72h` | Remains `tier: "2"` (NOT demoted to `3B`)                        |
| P8  | Tier 3A — Regular Healthy             | active, `isShared: false`, `weeklyRem: 11%`                      | `tier: "3A"`                                                     |
| P9  | Tier 3A — Weekly Low but reset <= 24h | `isShared: false`, `weeklyRem: 8%`, `weeklyResetsIn: 20h`        | `tier: "3A"` (not demoted because reset soon)                    |
| P10 | Tier 3B — Regular Weekly Low          | `isShared: false`, `weeklyRem: 10%`, `weeklyResetsIn: 48h`       | `tier: "3B"`, sorts highest `weeklyRemaining` first              |
| P11 | Tier 4 — Idle                         | `fiveHourUsedPercent: 0`, `weeklyRem: 80%`                       | `tier: "4"`, `status: "idle"`                                    |
| P12 | Tier 4 — Needs Check                  | `needsCheck: true`                                               | `tier: "4"`, `status: "needs_check"`                             |
| P13 | Tier 4 — Unreadable                   | `readError: "err"` or all metrics `null`                         | `tier: "4"`, `status: "unreadable"`                              |
| P14 | Tier 4 — Limit (5h or weekly = 0)     | `weeklyRemainingPercent: 0`, even if 5h is 0% idle               | `tier: "4"`, `status: "limit"`                                   |
| P15 | Tier 4 internal order                 | Mix of `idle`, `needs_check`, `unreadable`, `limit`              | `idle < needs_check < unreadable < limit`                        |
| P16 | Full tier ordering                    | All 6 tiers present                                              | `1A > 1B > 2 > 3A > 3B > 4`                                      |
| P17 | Single metric available               | `fiveHourRem: 40%`, `weeklyRem: null`                            | `effectiveRemainingPercent: 40%`                                 |
| P18 | `NaN` metric sanitized                | `fiveHourRem: Number.NaN`                                        | Treated as `null`                                                |

## 4. Active Hours & Sleep / Wake Catch-Up (`src/core/guard.ts`, `src/core/scheduler.ts`)

| ID  | Scenario                             | Input / Setup                                                         | Expected                                                                                 |
| :-- | :----------------------------------- | :-------------------------------------------------------------------- | :--------------------------------------------------------------------------------------- |
| A1  | Default all-day window               | `00:00`–`23:59` at `00:00`, `12:30`, `23:59`                          | Always `true`                                                                            |
| A2  | Normal daytime window                | `05:00`–`23:00` at `04:59` / `05:00` / `23:00` / `23:01`              | `false` / `true` / `true` / `false`                                                      |
| A3  | Overnight wrap window                | `22:00`–`06:00` at `21:59` / `22:00` / `02:00` / `06:00` / `06:01`    | `false` / `true` / `true` / `true` / `false`                                             |
| A4  | Wake event before poll interval      | `now - lastCheckAt < pollIntervalMs`                                  | Returns `false`, no poll triggered                                                       |
| A5  | Wake event after sleep past interval | `now - lastCheckAt >= pollIntervalMs`                                 | Updates `lastCheckAt`, calls `onPoll({ reason: "wake", inActiveHours })`, returns `true` |
| A6  | Wake outside active hours            | `now - lastCheckAt >= pollIntervalMs` at `03:00` with `05:00`–`23:00` | Calls `onPoll({ reason: "wake", inActiveHours: false })` (refresh only, no auto-boop)    |

## 5. Auto-Switch Gates (`src/core/switcher.ts`)

| ID  | Scenario                                         | Input / Setup                                                                                        | Expected                                                         |
| :-- | :----------------------------------------------- | :--------------------------------------------------------------------------------------------------- | :--------------------------------------------------------------- |
| S1  | Disabled by default                              | `autoSwitchEnabled: false`                                                                           | `shouldSwitch: false`, `reason: "disabled"`                      |
| S2  | No non-Tier-4 account                            | Only idle/limit accounts                                                                             | `shouldSwitch: false`, `reason: "no_best"`                       |
| S3  | Already on #1 account                            | `current.accountId === best.accountId`                                                               | `shouldSwitch: false`, `reason: "already_optimal"`               |
| S4  | Active hits 5h threshold (even mid-turn)         | `fiveHourUsed: 95`, `providerActive: true`                                                           | `shouldSwitch: true`, `reason: "active_threshold_reached"`       |
| S5  | Active hits weekly threshold                     | `weeklyUsed: 95`, `providerActive: null`                                                             | `shouldSwitch: true`, `reason: "active_threshold_reached"`       |
| S6  | Below threshold + active session                 | `used: 50`, `providerActive: true`                                                                   | `shouldSwitch: false`, `reason: "session_active"`                |
| S7  | Below threshold + unknown session                | `used: 50`, `providerActive: null`                                                                   | `shouldSwitch: false`, `reason: "session_unknown"` (fail closed) |
| S8  | Below threshold + idle + strictly higher tier    | `current` Tier 3A, `best` Tier 1A/1B/2, `providerActive: false`                                      | `shouldSwitch: true`, `reason: "idle_better_tier"`               |
| S9  | Below threshold + idle + same tier               | `current` Tier 3A, `best` Tier 3A, `providerActive: false`                                           | `shouldSwitch: false`, `reason: "already_optimal"` (no churn)    |
| S10 | No currently active account + idle               | `current: undefined`, `best` Tier 2, `providerActive: false`                                         | `shouldSwitch: false` (no current tier to compare)               |
| S11 | CLI parse: active agent                          | `{ result: { agents: [{ agent: "claude", state: "working", hostId: "local" }], truncated: false } }` | `true`                                                           |
| S12 | CLI parse: all done                              | `{ result: { agents: [{ agent: "claude", state: "done", hostId: "local" }], truncated: false } }`    | `false`                                                          |
| S13 | CLI parse: truncated                             | `truncated: true`                                                                                    | `null` (fail closed)                                             |
| S14 | CLI parse: invalid JSON / error / missing fields | Corrupt output or CLI throw                                                                          | `null` (fail closed)                                             |

## 6. Explore Engine (`src/core/explore.ts`)

| ID  | Scenario                                    | Input / Setup                                         | Expected                                                                                                 |
| :-- | :------------------------------------------ | :---------------------------------------------------- | :------------------------------------------------------------------------------------------------------- |
| E1  | Empty view                                  | `defaultView`                                         | Single `"All"` group sorted by priority; `best` is top non-Tier-4; `active` is active of `best.provider` |
| E2  | Provider filter                             | `providers: ["antigravity"]`                          | Both list and Hero (`best`/`active`) scoped to `antigravity` only                                        |
| E3  | `view.model` matches `poolId`               | `model: "gemini"`                                     | Projects `gemini` pool's 5h/weekly/effective quota onto account & re-ranks                               |
| E4  | `view.model` matches model ID inside pool   | `model: "claude-sonnet-4"`                            | Finds containing pool and projects its quota                                                             |
| E5  | `view.model` matches `availableModels` only | Account has no `modelPools`, lists model              | Keeps account with account-level quota                                                                   |
| E6  | `view.model` excludes non-matching accounts | Neither pool nor `availableModels` matches            | Excluded from both list and Hero                                                                         |
| E7  | Status chips multi-select OR                | `statuses: ["idle", "shared"]`                        | Matches accounts that are `idle` OR `isShared`                                                           |
| E8  | Quick search                                | `search: "alpha"`                                     | Case-insensitive match on `label`, `email`, or `customNote`                                              |
| E9  | Hero ignores status & search filters        | `statuses: ["idle"]`, `search: "nomatch"`             | `matched: 0`, `groups: []`, Hero `best`/`active` STILL computed from provider+model scope                |
| E10 | Hero never returns Tier 4 `best`            | All scoped accounts are Tier 4                        | `best: undefined`, `active`: active account in scope (if any)                                            |
| E11 | Hero `active` matches winner's provider     | Cross-provider accounts active in both                | `active` has `provider === best.provider`                                                                |
| E12 | `groupBy: "provider"`                       | Mixed providers                                       | Sorted provider groups with internal `sortBy`                                                            |
| E13 | `groupBy: "model"` with & without pools     | One provider with pools, one without                  | Pool-projected groups + `"All Models"` fallback group                                                    |
| E14 | `groupBy: "tier"`                           | Accounts across tiers                                 | Ordered `1A → 1B → 2 → 3A → 3B → 4`                                                                      |
| E15 | `groupBy: "ownership"`                      | Shared and personal                                   | `"Shared"` before `"Personal"`, omits empty group                                                        |
| E16 | `sortBy` modes                              | `"priority"`, `"fiveHour"`, `"weekly"`, `"effective"` | Null timestamps/values sort last; deterministic `compareRanked` tie-break                                |

## 7. Persistence, Locking, OS Scheduler & Worker Contracts

| ID  | Scenario                                       | Expected                                                                                                                                  |
| :-- | :--------------------------------------------- | :---------------------------------------------------------------------------------------------------------------------------------------- |
| O1  | `withDiskLock` serializes concurrent callers   | Second caller waits for a live owner to release the lock; an exited owner's lock is reclaimed immediately                                 |
| O2  | `createSerializer` serializes in-process calls | Promises execute sequentially even when prior rejects                                                                                     |
| O3  | `appendActivity` caps at 20 items              | Oldest entries evicted                                                                                                                    |
| O4  | Settings stringify for host API                | `providerModels` and `providerCustomArgs` written via `JSON.stringify` to `orca.settings.set`, parsed via `parseSettings`                 |
| O5  | OS scheduler escaping                          | No shell interpolation; Windows `wake` passes paths via env vars; Linux crontab single-quotes POSIX paths; macOS plist XML-escapes values |
| O6  | Model deprecation fallback                     | Configured model absent from `availableModels` logs warning and passes `undefined` (lightest) to `sendBoop`                               |
| O7  | `cli-boop --dry-run`                           | Never calls `sendBoop` or writes `state.json`                                                                                             |

## v1.4 selection and boop cases

- Stale reset: a reset at or before now is ineligible and requests a quota refresh.
- Shared floor: 15% remains healthy; 4% is fallback.
- Expiring override: an eligible high-value expiring personal account outranks a healthy shared account.
- Weekly pace: under 20% and more than three days to reset blocks boop.
- Auto-heal: after two cooldown periods allow one retry; persistent idle requires review again.
