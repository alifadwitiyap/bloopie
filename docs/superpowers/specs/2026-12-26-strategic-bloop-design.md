# Strategic Bloop, Weekly Pressure Priority & Excluded Group — Design Spec

**Date:** 2026-12-26  
**Project:** Bloopie (`D:\project\orca-boop`)  
**Status:** Ready for user approval (builder check passed)

---

## 1. Intent & Why

Bloopie currently treats all idle accounts uniformly: whenever an account's 5-hour timer is unstarted, Auto-Boop pings it immediately. Although a hidden `staggeredBoopMinutes` setting exists in `orca-plugin.json` and `src/core/scheduler.ts`, it is disabled by default (`0`), not exposed in the panel UI, and only checks `lastBoopAt` in Bloopie's local ledger—so manual account usage breaks spacing and there is no exact timer or UI feedback.

**Strategic Bloop** upgrades Bloopie from a uniform auto-pinger into a quota rhythm manager:
- **Instant** mode maximizes parallel 5-hour cycles by booping idle accounts immediately.
- **Rollover** mode creates an evenly spaced conveyor belt of 5-hour resets across Personal accounts in a provider so resets happen continuously and deep-work sessions avoid hitting *All Orcas Resting* simultaneously.
- **Weekly Pressure** balances weekly reset urgency (accounts with substantial remaining weekly quota nearing reset) against 5-hour window urgency, both when deciding which idle account wakes up first in Rollover and when ranking active accounts for **Orca King**.
- **Excluded** accounts are cleanly separated into a bottom collapsed dropdown and kept out of Rollover math and Orca King / Auto-Switch promotion.

---

## 2. Goals, Non-Goals & Anti-Goals

### Goals
1. **Per-provider strategy (`instant` | `rollover`)**, defaulting to `instant`.
2. **Auto-Space Rollover** (`floor(300 / eligiblePersonalCount)` minutes) as default in Rollover mode, with an optional per-provider manual minute override (`1–180` minutes).
3. **Real-timer anchoring & self-healing**: anchor Rollover spacing from real `fiveHourResetsAt` timestamps (falling back to `lastBoopAt`), so manual account usage and laptop sleep automatically re-align within one cycle.
4. **Shared accounts always bypass Rollover** (behave as `instant`) so shared quota is claimed immediately.
5. **Weekly Pressure priority**:
   - Rollover queue order sorts idle accounts by highest **Weekly Pressure** (`weeklyRemainingPercent / hoursUntilWeeklyReset`).
   - `Tier 1B` sorts by highest **Weekly Pressure**.
   - `Tier 3A` balances **60% Weekly Pressure + 40% 5-Hour Urgency**.
   - `Tier 1A` (5-hour reset `<= urgentResetMinutes`) remains top priority.
6. **Precision scheduling + headless parity**: `DynamicScheduler` arms exact `setTimeout` targets for queued Rollover slots while the plugin is open, and `cli-boop.ts` enforces the exact same Rollover rules when Orca is closed.
7. **Clear manual override semantics**:
   - Single-account `Boop` always overrides Rollover immediately.
   - Panel `Boop All` shows an inline confirmation bar when Rollover is active and accounts are queued; approving bypasses Rollover for all idle eligible accounts (still respecting `excluded`, `weekly_exhausted`, and `cooldown`).
   - Command Palette `Bloopie: Boop All Idle Accounts` respects Rollover without breaking the schedule.
8. **Low-clutter UI visibility**:
   - Per-provider Strategic Bloop controls in `SettingsDrawer`.
   - Compact `Rollover · Xm` pill in the provider tab header (only when Rollover is active; clicking opens Settings).
   - Subtle `Queued · ~Xm` hint on queued `AccountRow`s.
   - Hero Card v2 strictly unchanged (max 2 blocks in all states).
9. **Excluded dropdown group**: all `excludedFromAutoBoop === true` accounts are placed in a dedicated bottom collapsible group labeled `Excluded` (default collapsed), excluded from Auto-Space `N`, and excluded from Orca King / Auto-Switch promotion (still displayed in `Swimming Now` if manually active).

### Non-Goals
- Usage-triggered "Relay / Lazy" strategy (waiting until active account drops below X% before waking backups) — deferred to a future iteration.
- Modifying Hero Card v2 layout, color tokens, or aquatic copy.
- Persisting an explicit Rollover queue or slot table in `state.json`.

### Anti-Goals
- `Boop All` must never silently shatter an active Rollover schedule without explicit user confirmation in the panel.
- `Boop All` override must never accidentally boop `excludedFromAutoBoop` or `weekly_exhausted` accounts (bypass Rollover only, not safety guards).
- The `Queued · ~Xm` UI countdown must never disagree with the exact time `DynamicScheduler` fires.
- `Excluded` accounts must never inflate Auto-Space `N` or reappear as Orca King / Auto-Switch targets.

---

## 3. Constraints

- **Dual-runtime parity**: Core Rollover logic must run identically in `src/main.ts` (live Orca plugin) and `src/cli-boop.ts` (OS Scheduler headless runner).
- **Zero new disk state**: No new queue/slot fields in `state.json`.
- **Backward compatibility**: Existing `staggeredBoopMinutes` setting remains accepted by `parseSettings()` in `src/shared/settings.ts`. If a provider has no entry in `providerStrategies` and `staggeredBoopMinutes > 0`, it resolves as `{ mode: "rollover", manualGapMinutes: settings.staggeredBoopMinutes }`.
- **Snapshot validation**: `src/shared/protocol.ts` (`readAccount` / `PanelSnapshot`) must accept the new optional `rolloverQueuedUntil?: number` field cleanly without invalidating existing caches.
- **Manifest sync**: `orca-plugin.json` settings schema and `src/shared/settings.ts` (`defaults`, `parseSettings`) must stay strictly aligned.

---

## 4. Approaches Considered

### Option A — Pure Stateless Rollover Planner (`src/core/rollover.ts`) *(Selected)*
Introduce a pure deterministic module `src/core/rollover.ts` that takes `(accounts, settings, ledger, now)` and computes a per-provider `RolloverPlan` (`gapMinutes`, active slot anchors from `fiveHourResetsAt`, Weekly Pressure queue ordering, and exact `nextBoopAt` timestamps). Shared directly by `runner-core.ts`, `DynamicScheduler`, `main.ts` (UI payload), and `priority.ts` (shared `computeWeeklyPressure` helper).
- **Trade-offs**: Zero state drift, naturally self-healing, single source of truth for scheduler + CLI + UI countdown, easy to unit-test. Queue order may adapt dynamically as weekly percentages change—which aligns with optimal priority.

### Option B — Persisted Queue / Slot Ledger in `state.json` *(Rejected)*
Persist explicit scheduled slot timestamps and queue order per provider in `state.json`.
- **Trade-offs**: Rigidly locks queue order, but introduces state drift after sleep/manual usage/account edits and adds reconciliation complexity across `main.ts` and `cli-boop.ts`.

### Option C — Direct Extension in `scheduler.ts` *(Rejected)*
Expand `shouldStaggerBoop()` inline and duplicate next-slot calculations across `DynamicScheduler`, `runner-core.ts`, and UI snapshot building.
- **Trade-offs**: Fewer files, but bloats `scheduler.ts` and risks countdown mismatches between UI and scheduler.

---

## 5. Detailed Design

### 5.1 Settings & Protocol Schema
- **`orca-plugin.json` & `src/shared/settings.ts`**:
  - Add `providerStrategies` setting (JSON-encoded string in manifest, default `"{}"`, parsed to `Record<string, ProviderStrategy>`):
    ```ts
    export type BloopStrategyMode = "instant" | "rollover";
    export type ProviderStrategy = {
      mode: BloopStrategyMode;
      manualGapMinutes?: number; // integer 1..180 when present
    };
    ```
  - Validate in `parseSettings()`: provider keys match `/^[a-z][a-z0-9-]*$/`, `mode` is `"instant"` or `"rollover"`, and if `manualGapMinutes !== undefined`, it must be an integer between `1` and `180`.
  - Keep `staggeredBoopMinutes` in schema/defaults (`0`) for legacy compatibility; hide it from `SettingsDrawer` in favor of `providerStrategies`.
- **`src/shared/protocol.ts`**:
  - Extend `Account` with `rolloverQueuedUntil?: number` (epoch ms when queued by Rollover; omitted when ready or Instant).
  - Add `rolloverQueuedUntil: optional(finite)` to `readAccount` in `PanelSnapshot` validation.
  - Extend `Group` with `defaultCollapsed?: boolean`.
  - Extend `Action` `boopAll` variant: `{ type: "boopAll"; bypassRollover?: boolean }` (global across all providers, matching existing `handleBoopAll` behavior).

### 5.2 Pure Rollover Planner (`src/core/rollover.ts`)
- **`computeWeeklyPressure(account, now): number | null`**:
  - Uses `account.weeklyRemainingPercent` and `upcomingResetMs(account.weeklyResetsAt, now)`.
  - If either is `null` or `weeklyRemainingPercent <= 0`, returns `null`.
  - `hoursLeft = Math.max(0.25, weeklyResetsInMs / 3_600_000)` (15-minute floor prevents division spikes right before reset).
  - Returns `weeklyRemainingPercent / hoursLeft` (percent per hour).
- **`resolveProviderStrategy(provider, settings): ProviderStrategy`**:
  - Looks up `settings.providerStrategies[provider]`.
  - If absent and `settings.staggeredBoopMinutes > 0`, returns `{ mode: "rollover", manualGapMinutes: settings.staggeredBoopMinutes }`.
  - Otherwise returns `{ mode: "instant" }`.
- **`computeRolloverPlan(provider, accounts, settings, ledger, now)`**:
  - Filters `accounts` to `provider` where `!isShared && !excludedFromAutoBoop && !readError`.
  - **Runnable pool *(architect call)***: `eligibleCount` counts only runnable Personal accounts (currently active accounts + idle accounts not blocked by `needsCheck`, `weekly_exhausted`, `weekly_too_low`, or `weekly_pace_guard`), so exhausted or broken accounts do not artificially shrink the Auto-Space gap.
  - If `strategy.mode !== "rollover"` or `eligibleCount <= 1`: return `{ mode: strategy.mode, gapMinutes: 0, eligibleCount, entries: new Map() }`.
  - `gapMinutes = strategy.manualGapMinutes ?? Math.max(1, Math.min(180, Math.floor(300 / eligibleCount)))`.
  - `gapMs = gapMinutes * 60_000`.
  - **Active slot anchors**: For each scoped account that is currently running (`!isUnstarted(account, now)`):
    - If `fiveHourResetsAt` is a valid future timestamp (`> now`), anchor start = `fiveHourResetsAtMs - 300 * 60_000`.
    - Otherwise, if `ledger[key]?.lastBoopAt` exists and `now - lastBoopAt < 300 * 60_000`, anchor start = `lastBoopAt`.
    - Also include any scoped account whose `ledger[key]?.lastBoopAt` is within cooldown/recent boop (`now - lastBoopAt < 300 * 60_000` and `!needsCheck`) even if quota snapshot has not reflected usage yet, to prevent double-boop races.
  - **Queue ordering for idle accounts**: Collect scoped accounts where `isUnstarted(account, now)` and `!needsCheck` and `weeklyRemainingPercent !== 0` (and not blocked by `weekly_too_low` / `weekly_pace_guard`). Sort by:
    1. `computeWeeklyPressure(a, now)` descending (known before `null`).
    2. `upcomingResetMs(a.weeklyResetsAt, now)` ascending (known before `null`).
    3. `a.weeklyRemainingPercent` descending (known before `null`).
    4. `accountKey(a)` ascending.
  - **Self-healing slot assignment**:
    - Maintain `occupiedStarts: number[]` initialized with active slot anchors.
    - Maintain `cursor = now`.
    - For each idle account in queue order:
      - Start with `candidate = cursor`.
      - Advance `candidate` until no anchor `s` in `occupiedStarts` has `Math.abs(candidate - s) < gapMs` (specifically, while any `s` satisfies `candidate > s - gapMs && candidate < s + gapMs`, jump `candidate = s + gapMs`).
      - Assign `nextBoopAt = candidate`, append `candidate` to `occupiedStarts`, set `cursor = candidate + gapMs`.
      - Store entry `{ key, status: candidate <= now ? "ready" : "queued", nextBoopAt: candidate, gapMinutes }`.

### 5.3 Priority & Selector Updates (`src/core/priority.ts`, `src/core/selector.ts`)
- **`priority.ts`**:
  - `Tier 1A`: unchanged.
  - `Tier 1B`: sort by `computeWeeklyPressure` descending → `upcomingResetMs(weeklyResetsAt)` ascending → `weeklyRemainingPercent` descending.
  - `Tier 3A`: compute a strictly transitive total-order scalar score for every account *(architect call)*:
    - `weeklyPressureNorm = weeklyPressure !== null ? clamp(weeklyPressure / 4.0, 0, 1) : 0` (4%/h ≈ 20% per 5h cycle = full saturation; treating `null` as `0` guarantees strict transitivity for `Array.prototype.sort` and cleanly reduces to pure 5-hour urgency for providers without weekly limits).
    - `fiveHourUrgencyNorm = fiveHourResetsIn !== null ? clamp(1 - fiveHourResetsIn / (300 * 60_000), 0, 1) : 0`.
    - `score = 0.6 * weeklyPressureNorm + 0.4 * fiveHourUrgencyNorm` (higher wins).
    - Tie-breakers after score: `fiveHourResetsIn` asc → `effectiveRemainingPercent` desc.
- **`selector.ts`**:
  - In `classifyBucket()`, return `"ineligible"` when `account.excludedFromAutoBoop === true`.
  - Result: excluded accounts are never selected as `best` (Orca King) or Auto-Switch targets, while `active` (`account.isActiveInOrca`) continues to display in `Swimming Now` if manually selected.

### 5.4 Scheduler, Runner & Headless Integration
- **`src/core/runner-core.ts`**:
  - Add `bypassRollover?: boolean` to `RunnerDeps`.
  - Replace `shouldStaggerBoop(...)` check with `computeRolloverPlan(...)`: if `!force && !deps.bypassRollover`, check target's plan entry; if `entry?.status === "queued"`, log `Skipped ${key}: rollover queued (${Math.ceil((entry.nextBoopAt - now) / 60_000)}m)` and return `"skipped"`.
  - Both `main.ts` and `cli-boop.ts` automatically inherit this behavior. `cli-boop.ts` remains one-shot: it skips queued Rollover accounts and exits, relying on the OS Scheduler's next poll interval.
- **`src/core/scheduler.ts`**:
  - Pass `ledger: Readonly<Record<string, CycleRecord>>` to `computeNextTargets()` and `DynamicScheduler.update()`.
  - In `computeNextTargets()`, in addition to post-reset targets, evaluate `computeRolloverPlan()` per provider and emit a `ResetTarget` (`targetIso: new Date(entry.nextBoopAt).toISOString()`, `fireAt: entry.nextBoopAt`) for each `queued` account (keeping the earliest `fireAt` per account key).
  - When a Rollover target fires in `main.ts`, re-evaluate and boop that account via `evaluateAndBoopAccount`.
- **`src/main.ts`**:
  - When assembling `PanelState.accounts`, annotate each queued account with `rolloverQueuedUntil: entry.nextBoopAt`.
  - For `boopAll` action (global across all providers):
    - Pass `bypassRollover: action.bypassRollover === true` into `evaluateAndBoopAccount`.
    - Command Palette `boop.boopAll` calls with `bypassRollover: false` (respects Rollover) and includes queued count in summary notification when any accounts were held by Rollover.

### 5.5 UI Design (`src/core/explore.ts`, `src/panel/...`)
- **Excluded Group (`explore.ts` + `AccountGroup.tsx`)**:
  - In `explore()`, `filtered` already omits `account.isActiveInOrca` (so a manually active excluded account appears only in Hero Card `Swimming Now`, never duplicated in `Excluded`). Split `filtered` into `regular` (`!account.excludedFromAutoBoop`) and `excluded` (`account.excludedFromAutoBoop`).
  - Build standard groups from `regular` according to `view.groupBy`.
  - If `excluded.length > 0`, append `{ label: "Excluded", accounts: excluded, defaultCollapsed: true }` as the final group.
  - In `AccountGroup.tsx`, initialize `const [open, setOpen] = useState(!group.defaultCollapsed)`.
- **`SettingsDrawer.tsx`**:
  - Add a **Strategic Bloop** section with per-provider rows (using the same discovered provider list as `providerModels`):
    - Segmented toggle: `Instant` | `Rollover`.
    - When `Rollover` is selected: show live Auto-Space calculation (`Auto · ~100m gap (3 accounts)` or `Needs 2+ Personal accounts` when `eligibleCount <= 1`) and an optional numeric input for manual gap override (`1–180 min`, empty = Auto).
- **Provider Header Pill (`app.tsx`)**:
  - When a single provider tab is active and its resolved strategy is `rollover`, show a compact muted pill `Rollover · 100m` (clicking opens `SettingsDrawer` at Strategic Bloop).
- **`AccountRow.tsx`**:
  - When `account.rolloverQueuedUntil && account.rolloverQueuedUntil > now`, show a compact muted status hint `Queued · ~Xm` (live-updated via the existing `now` prop).
- **Inline `Boop All` Confirmation (`app.tsx`)**:
  - Clicking `Boop All` checks across all providers if any provider uses `rollover` and has `>= 1` queued account (`rolloverQueuedUntil > now`).
  - If yes, toggle an inline confirmation banner inside the panel: *"Rollover aktif — boop paksa semua N akun idle sekarang?"* with `Batal` and `Boop Semua` buttons.
  - Confirming dispatches `{ type: "boopAll", bypassRollover: true }` and closes the banner.
  - If no queued Rollover accounts exist, `Boop All` executes immediately as before.

---

## 6. Left to the Builder

- Exact Tailwind/CSS classes and spacing tokens consistent with `src/panel/styles.css` (dark & light themes).
- Exact copy formatting for activity log entries and desktop summary notifications.
- Unit test file layout and fixture helpers (covering `rollover.ts`, `priority.ts` Weekly Pressure & 60/40 Tier 3A, `selector.ts` excluded ineligibility, `scheduler.ts` Rollover timers, `explore.ts` Excluded bottom group, and `settings.ts` validation/legacy fallback).
- Scroll/focus helper when clicking the provider header `Rollover · Xm` pill into `SettingsDrawer`.
