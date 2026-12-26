# Spec: Strategic Bloop (Instant & Rollover), Weekly Pressure Priority, and Excluded Group

**Label:** `ready-for-agent`  
**Date:** 2026-12-26

## Problem Statement

When a user manages multiple accounts under the same AI provider in Bloopie, Auto-Boop currently pings every idle account simultaneously as soon as its 5-hour window is unstarted. As a result, all accounts run on synchronized 5-hour cycles and hit zero quota together (*All Orcas Resting*), causing deep-work blackouts. While a hidden staggered-boop setting exists in the plugin manifest, it is invisible in the UI, disabled by default, and only checks Bloopie's own last-boop ledger rather than real 5-hour reset timestamps—so manual usage or laptop sleep breaks spacing, and users have no visibility into why an idle account is waiting or when it will be booped next.

Additionally, Bloopie's active-account ranking and idle boop order do not balance weekly reset urgency against 5-hour window urgency: accounts with substantial remaining weekly quota nearing reset can sit behind accounts with days left on their weekly quota. Finally, accounts excluded from Auto-Boop remain visually mixed into main account groups and can still be promoted as *Orca King* or Auto-Switch targets.

## Solution

Introduce **Strategic Bloop** per provider with two clear operating modes—**Instant** (default, boop idle accounts immediately for maximum parallel cycles) and **Rollover** (evenly space Personal accounts across the 5-hour window like a conveyor belt so resets arrive continuously). Rollover automatically calculates spacing across runnable Personal accounts (with an optional manual minute override), anchors against real 5-hour reset timestamps so manual usage and laptop sleep self-heal within one cycle, and lets Shared accounts bypass the queue.

Pair Rollover with a **Weekly Pressure** metric (`weeklyRemaining% / hoursUntilWeeklyReset`) that governs both Rollover idle queue ordering and active-account priority (upgrading Tier 1B ordering and introducing a balanced 60% Weekly Pressure / 40% 5-Hour Urgency score in Tier 3A while preserving Tier 1A as top priority). Surface Rollover status cleanly in Settings, the provider header, and queued account rows without altering Hero Card v2. Finally, isolate all excluded accounts into a dedicated bottom **Excluded** dropdown (collapsed by default) and exclude them from Rollover spacing math, Orca King recommendations, and Auto-Switch.

## User Stories

1. As a Bloopie user, I want to choose a Strategic Bloop mode (`Instant` or `Rollover`) independently for each provider, so that providers with many accounts can use staggered resets while single-account providers stay instant.
2. As a Bloopie user, I want every provider to default to `Instant` mode, so that existing behavior remains predictable until I opt into Rollover.
3. As a Bloopie user using `Rollover` mode, I want Bloopie to automatically calculate an even time gap across my runnable Personal accounts (`floor(300 / N)` minutes), so that I do not have to manually recalculate intervals when accounts are added, removed, excluded, or exhausted.
4. As a Bloopie user using `Rollover` mode, I want to optionally enter a manual gap override in minutes (1–180), so that I can enforce a custom cadence when I prefer fixed spacing over Auto-Space.
5. As a Bloopie user using `Rollover` mode, I want Bloopie to anchor spacing against real 5-hour reset timestamps (not just Bloopie's own boop ledger), so that starting an account manually through normal usage counts as an occupied Rollover slot.
6. As a Bloopie user using `Rollover` mode, I want the schedule to self-heal after laptop sleep, network interruptions, or manual account usage, so that overlapping reset timers automatically separate back to the target gap within one cycle.
7. As a Bloopie user with `Shared` accounts, I want `Shared` accounts to always bypass Rollover and boop immediately, so that shared quota is claimed before other people consume it.
8. As a Bloopie user with multiple idle accounts in `Rollover` mode, I want Bloopie to wake up the account with the highest Weekly Pressure first, so that accounts with high remaining weekly quota nearing reset are consumed before they expire.
9. As a Bloopie user viewing active accounts, I want Tier 1A (5-hour reset imminent) to remain the #1 priority, so that 5-hour quota about to expire in minutes is never wasted.
10. As a Bloopie user viewing Tier 1B (Weekly Expiring Soon) accounts, I want them ordered by highest Weekly Pressure rather than reset time alone, so that an account with 80% weekly quota resetting in 20 hours ranks ahead of one with 25% resetting in 18 hours.
11. As a Bloopie user viewing Tier 3A (Normal Active) accounts, I want ranking to balance Weekly Pressure (60%) and 5-Hour Urgency (40%), so that accounts with abundant weekly quota resetting in 1–3 days rise ahead of accounts with 6 days remaining without ignoring near-term 5-hour resets.
12. As a Bloopie user with providers that do not report weekly quotas, I want Tier 3A ranking to remain stable and fall back cleanly to 5-hour reset urgency, so that providers without weekly data behave identically to before.
13. As a Bloopie user with Orca open, I want Bloopie's live scheduler to fire a precise timer when a queued Rollover slot opens, so that accounts are booped on time rather than waiting for the next 10-minute fallback poll.
14. As a Bloopie user running Bloopie's OS Scheduler while Orca is closed, I want headless background runs to obey the exact same Rollover rules, so that background jobs never collapse my staggered schedule.
15. As a Bloopie user clicking the `Boop` button on a single account row, I want that account to boop immediately even if it is queued by Rollover, so that I stay in full control when I explicitly target one account.
16. As a Bloopie user clicking `Boop All` in the panel while Rollover has queued accounts, I want an inline confirmation prompt before overriding the queue, so that I cannot accidentally destroy my Rollover spacing with one misclick.
17. As a Bloopie user approving the `Boop All` confirmation prompt, I want all eligible idle accounts to boop immediately while still honoring `Excluded`, `weekly_exhausted`, and `cooldown` guards, so that overriding Rollover never violates safety guards.
18. As a Bloopie user triggering `Bloopie: Boop All Idle Accounts` from the Command Palette, I want it to respect Rollover spacing without breaking the queue and report how many accounts were queued, so that headless/keyboard shortcuts stay non-destructive.
19. As a Bloopie user opening Settings, I want a dedicated per-provider Strategic Bloop control showing `Instant` / `Rollover`, live Auto-Space preview (e.g., gap in minutes and runnable account count), and an optional manual gap input, so that I can configure and understand my cadence at a glance.
20. As a Bloopie user viewing a provider tab with Rollover enabled, I want a subtle clickable `Rollover · Xm` pill in the provider header that opens Settings, so that I immediately know Rollover is active without cluttering the sidebar.
21. As a Bloopie user inspecting my account list, I want each idle account waiting on Rollover to display a live `Queued · ~Xm` hint synchronized with the scheduler, so that I never wonder why a Sleepy Orca hasn't been booped yet.
22. As a Bloopie user viewing the main Hero Card, I want Hero Card v2 to remain strictly capped at 2 blocks in all states, so that the 2-second decision clarity of the sidebar is preserved.
23. As a Bloopie user who excludes accounts from Auto-Boop, I want all excluded accounts gathered into a single bottom dropdown labeled `Excluded` that starts collapsed by default, so that parked accounts stay out of my way.
24. As a Bloopie user who excludes an account, I want that account omitted from Rollover Auto-Space `N` calculations and never promoted as `Orca King` or an Auto-Switch target (while still appearing in `Swimming Now` if I manually select it in Orca), so that excluding an account truly parks it.
25. As a Bloopie user who previously configured the legacy `staggeredBoopMinutes` setting, I want my existing setting to migrate seamlessly as a Rollover manual-gap fallback, so that upgrading does not break my setup.

## Implementation Decisions

- **Stateless Rollover Planner Module:** Introduce a dedicated pure-function Rollover planner module that accepts `(provider, accounts, settings, ledger, now)` and deterministically computes a `RolloverPlan` containing resolved `mode`, `gapMinutes`, `eligibleCount`, and per-account queue entries (`ready` vs `queued` with exact `nextBoopAt`). No new persisted queue or slot state is added to disk state; self-healing is automatic on every evaluation.
- **Runnable Pool for Auto-Space:** Scope Rollover math to Personal accounts of the target provider (`!isShared && !excludedFromAutoBoop && !readError`). Count only runnable Personal accounts (currently active accounts plus idle accounts not blocked by `needsCheck`, `weekly_exhausted`, `weekly_too_low`, or `weekly_pace_guard`) in the Auto-Space denominator `floor(300 / N)` (clamped to `1..180`; if `N <= 1`, Rollover is inactive with `gapMinutes = 0`).
- **Active Slot Anchoring & Self-Healing Assignment:** Derive active slot start timestamps from real `fiveHourResetsAt - 300m`, falling back to `lastBoopAt` (within the last 5 hours) when reset time is not yet reflected—also anchoring recently booped accounts (`!needsCheck`) to prevent double-boop races. Sort runnable idle accounts by Weekly Pressure descending, then weekly reset ascending, then weekly remaining descending, then stable account key. Assign each idle account the earliest timestamp `>= now` that maintains at least `gapMinutes` separation from all active anchors and earlier assigned queue slots.
- **Weekly Pressure & Total-Order Priority Scoring:** Define `Weekly Pressure = weeklyRemainingPercent / max(0.25, hoursUntilWeeklyReset)` (returning `null` when weekly quota or reset time is unavailable or `0`). Upgrade Tier 1B tie-breaking to sort by Weekly Pressure descending. Upgrade Tier 3A to use a strictly transitive scalar score `0.6 * weeklyPressureNorm + 0.4 * fiveHourUrgencyNorm`, where `weeklyPressureNorm = clamp(weeklyPressure / 4.0, 0, 1)` (treating `null` as `0` to guarantee strict total ordering for `Array.prototype.sort` and reduce cleanly to 5-hour urgency for providers without weekly limits) and `fiveHourUrgencyNorm = clamp(1 - fiveHourResetsIn / 300m, 0, 1)`.
- **Excluded Account Ineligibility:** Mark `excludedFromAutoBoop` accounts as `"ineligible"` during recommendation bucket classification so they are never selected as `Orca King` or Auto-Switch targets, while preserving `Swimming Now` rendering when manually active in Orca.
- **Settings & Protocol Contract:** Add a per-provider `providerStrategies` map setting (`{ mode: "instant" | "rollover", manualGapMinutes?: number }` with `manualGapMinutes` validated as integer `1..180`) in the plugin manifest and settings parser. Retain `staggeredBoopMinutes` in the parser as a hidden legacy fallback when `providerStrategies` has no entry for a provider. Extend the account display contract with optional `rolloverQueuedUntil` (accepted by panel snapshot validation), extend account groups with optional `defaultCollapsed`, and extend the `boopAll` action with optional `bypassRollover` (global across all providers).
- **Dual-Runtime & Scheduler Integration:** Replace the legacy stagger check in the shared boop runner with the Rollover planner and add a `bypassRollover` flag so `Boop All` confirmation bypasses only Rollover while keeping all safety guards intact. Feed the ledger into the dynamic scheduler's target computation so queued Rollover accounts receive exact `setTimeout` timers while the plugin is open. Keep the CLI runner one-shot (skipping queued slots and exiting until the next OS Scheduler poll).
- **UI & Panel Grouping:** Partition filtered accounts in the explorer before grouping (active accounts are already omitted from list groups, preventing duplication with `Swimming Now`), appending `{ label: "Excluded", accounts: excluded, defaultCollapsed: true }` as the last group whenever excluded accounts exist. Add per-provider Strategic Bloop controls to the Settings drawer, a clickable `Rollover · Xm` pill in the single-provider header when active, a live `Queued · ~Xm` hint on queued account rows, and an inline confirmation banner above the list when `Boop All` is clicked with queued Rollover accounts present. Keep Hero Card v2 strictly unchanged.

## Testing Decisions

- **Testing Philosophy:** Test observable external behavior through high-level module boundaries rather than internal helper implementation details. Verify deterministic outputs, edge cases (drift/sleep recovery, manual usage anchoring, mixed null/non-null weekly data transitivity, safety-guard preservation on `Boop All` override), and UI rendering states.
- **Primary Testing Seams (Highest Level Possible):**
  1. **Rollover Planner Seam:** Pure function contract `(accounts, settings, ledger, now) -> RolloverPlan` — verifies Auto-Space math, manual override, runnable-pool exclusion of exhausted/excluded/shared accounts, `fiveHourResetsAt` anchoring, self-healing after drift, and Weekly Pressure queue ordering.
  2. **Priority & Selector Seam:** `rankAccounts` / `selectBestAccount` — verifies Tier 1A dominance, Tier 1B Weekly Pressure sorting, Tier 3A 60/40 balance & strict transitivity with missing weekly data, and `excludedFromAutoBoop` ineligibility for Orca King while keeping `Swimming Now`.
  3. **Scheduler & Runner Seam:** `computeNextTargets` / `DynamicScheduler` / `evaluateAndBoopAccount` — verifies exact timer arming for queued Rollover slots, skipping queued slots during automatic runs and `cli-boop`, and `bypassRollover: true` overriding Rollover without bypassing `excluded` or `weekly_exhausted`.
  4. **Explorer, Protocol & Panel Seam:** `explore` / `parseSettings` / `parsePanelSnapshot` / panel component rendering — verifies `Excluded` bottom group with `defaultCollapsed: true`, `providerStrategies` validation and `staggeredBoopMinutes` legacy fallback, `rolloverQueuedUntil` snapshot round-trip, `Queued · ~Xm` rendering, and inline `Boop All` confirmation behavior.
- **Prior Art in Codebase:** Follow the existing unit and integration test patterns in `tests/scheduler.test.ts`, `tests/priority.test.ts`, `tests/selector.test.ts`, `tests/explore.test.ts`, `tests/panel.test.ts`, `tests/integration.test.ts`, and shared factories in `tests/fixtures.ts`.

## Out of Scope

- Usage-triggered "Relay / Lazy" strategy (holding idle backups until the active account drops below a usage threshold).
- Persisting an explicit Rollover queue or slot schedule in disk state.
- Redesigning Hero Card v2, Drone View, or aquatic branding copy.
- Per-account custom Rollover offsets (Rollover cadence is configured per provider).

## Further Notes

- Companion architectural design spec with detailed file mapping is stored alongside this spec in `docs/superpowers/specs/2026-12-26-strategic-bloop-design.md`.
- No external issue tracker was configured in this workspace; this spec is saved locally in the repository with the `ready-for-agent` label ready for multi-agent execution.
