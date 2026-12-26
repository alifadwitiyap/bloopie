# Bloopie Speed & Quota Freshness Optimization — Design Spec

**Date:** 2026-12-26\
**Project:** Bloopie (`D:\project\orca-boop`)\
**Status:** Draft Spec (Ready for Planning / Implementation)

---

## 1. Intent & Why

Opening the Bloopie panel currently suffers from two user-facing pain points:
1. **Cold-open loading lag:** When the panel opens (especially right after worker startup/respawn), it blocks on a loading state while waiting for multiple CLI calls to complete, leaving the user without immediate visibility into current quota levels.
2. **Slow quota refreshes & lost visibility:** Refreshing quotas queues provider probes sequentially and only updates the UI after all probes finish. Meanwhile, the panel's `freshSince` guard can replace last-known quota figures with `"No fresh quota reading available"` when a refresh is slow or fails, causing the user to lose track of current quota status.

### Verified Codebase Bottlenecks (Current State)
- **No last-known snapshot hydration (`src/main.ts`, `src/panel/app.tsx`):** Worker starts with `accounts = []`; panel starts with `loading = true` and no local cache. On first `action.type === "state"`, `main.ts` blocks on `refreshPanel()` before returning state.
- **Serial quota probing (`src/main.ts` — `startQuotaRefresh`):** Due accounts are probed one-by-one (`for ... await probe()`), and `refreshPanel()` / `emit()` is only triggered once the entire loop finishes.
- **Redundant CLI spawns & uncached lookups:**
  - `readAccounts()` calls `adapter.listAvailableModels()` on every refresh even though model catalogs rarely change.
  - `activate()` fires both `refreshPanel()` and `refreshAll()` immediately on startup.
  - `readAntigravityQuota()` (`src/providers/antigravity.ts`) spawns `orca account list --json` twice (before and after `agy usage --json`) in addition to the list call already performed by `refreshPanel()`.
  - `resolveExecutable()` (`src/providers/orca-cli.ts`) scans every directory in Windows `PATH` (`access` + `statSync`) on every `runCli()` invocation without caching.
- **Manual vs passive refresh ambiguity (`src/core/quota-refresh.ts`, `src/main.ts`):** Manual "Refresh Quotas" still filters through `quotaRefreshAt(account) <= Date.now()`, so recently checked accounts may not be re-probed even when the user explicitly requests a refresh.
- **Destructive staleness masking (`src/panel/app.tsx` — `displayAccount`):** Setting `freshSince = currentNow - STALE_FETCH_MS` during `requestRefresh` turns accounts older than 2 minutes into error cards instead of showing last-known values with a stale indicator.

---

## 2. Goals, Non-Goals & Anti-Goals

### Goals
- **Instant panel open:** Render last-known quota data in **< 100 ms** on panel open (target **< 50 ms** first paint from panel cache), with zero blocking spinner when cached data exists.
- **Always-visible last-known numbers:** Never blank out or overwrite last-known quota percentages/reset timers with error text merely because a refresh is in progress, slow, or failed; surface a subtle age/stale indicator instead.
- **Significantly faster quota refresh:** Reduce wall-clock time for multi-account quota refresh via bounded parallel probing, active-account prioritization, progressive UI updates, and elimination of redundant CLI spawns.
- **Fresh data before you look:** Keep active and near-reset/stale accounts warm in the background during active hours with minimal CPU/battery overhead.
- **Measurement-driven optimization:** Establish a repeatable Windows baseline before changing product code; keep only changes that beat run-to-run variance and keep all tests green.

### Non-Goals
- Redesigning the Hero Card v2 layout, Drone View visual language, color palette, or aquatic copy (`Orca King`, `Swimming Now`, `Next Dive #2`, etc.).
- Changing provider selection/ranking math (`core/selector.ts`, `core/priority.ts`) or auto-boop/auto-switch eligibility rules.
- Replacing Orca/Codex/Antigravity CLIs with undocumented private HTTP APIs.

### Anti-Goals (Failure Conditions)
- **Wrong-account quota attribution:** Speeding up Antigravity or Codex probes in a way that could attach one account's quota reading to another account (post-check identity verification is mandatory).
- **Rate-limit storms or CPU spikes:** Spawning unbounded concurrent CLI processes or polling aggressively outside active hours.
- **Leaking sensitive/internal paths:** Writing `profileDir` or `workspaceAccountId` into `panel-cache.json` or `localStorage`.
- **Unmeasured complexity:** Keeping optimizations that do not show a measurable improvement over baseline variance.

---

## 3. Approaches Considered

| Approach | Summary | Trade-offs | Decision |
|---|---|---|---|
| **A. Panel-Only Cache (UI Band-Aid)** | Add `localStorage` in `app.tsx` and keep worker/CLI logic unchanged. | Instant first paint, but worker respawn still stalls, manual refresh stays slow (serial), and data is still stale when opening panel after idle periods. | Rejected |
| **B. Full Persistent Daemon / Background CLI Pool** | Keep long-lived child CLI processes open in memory for every account. | Lowest theoretical per-probe latency, but high RAM/handle footprint on Windows, fragile process lifecycle/auth rotation, and heavy maintenance complexity. | Rejected |
| **C. Layered Stale-While-Revalidate + Bounded Parallel Probes + Targeted CLI Caching + Light Keep-Warm** | Two-tier sanitized snapshot cache (`localStorage` + `panel-cache.json`), bounded parallel probing (active-first + progressive emit), eliminate redundant CLI/PATH/model work, and light active-hours keep-warm. | Small added complexity (cache invalidation + concurrency limiter), preserves CLI isolation & identity safety, delivers instant open and big refresh speedup with low resource cost. | **Selected** |

---

## 4. Target Architecture & Design Decisions

### 4.1 Layer 1 — Instant Open (Two-Tier Stale-While-Revalidate)
1. **Panel-side mirror (`localStorage` in `src/panel/app.tsx`):**
   - Store a versioned, sanitized snapshot `{ version, savedAt, accounts, models, uiViewState }` whenever fresh `PanelState` arrives.
   - On panel mount, hydrate `panelState` immediately from `localStorage` (if valid and within 24h TTL) and set `loading = false` right away, so first paint happens in **< 50 ms** before the worker bridge responds.
   - While the worker round-trip or background refresh runs, show a subtle non-blocking status indicator (e.g., `Updated 3m ago · Refreshing…` or spinning refresh icon) instead of a full loading screen.
2. **Worker-side snapshot cache (`panel-cache.json` in `stateDir`):**
   - Separate file from `state.json` (so cache writes never contend with `withDiskLock` transactions for ledger/meta).
   - Stores only the sanitized public shape identical to `panelState()` (strictly stripping `profileDir` and `workspaceAccountId`).
   - On `activate()`, load `panel-cache.json` immediately into memory so `action.type === "state"` returns cached accounts immediately instead of blocking on `refreshPanel()`, while triggering background revalidation.
3. **Non-destructive staleness display (`src/panel/app.tsx`):**
   - Remove the `freshSince` behavior that replaces last-known quota readings with `readError: "No fresh quota reading available"`.
   - Keep last-known quota bars and countdowns visible during slow/failed refreshes; render a calm stale/error badge (with last updated age and retry affordance) while preserving the numbers.
   - Preserve explicit expired-window handling (`isExpired`) visually without erasing the last-known context abruptly during a refresh.

### 4.2 Layer 2 — Passive vs. Manual Refresh Semantics
1. **Passive open / window focus / visibility change:**
   - If newest account reading is **< 2 minutes** (`STALE_FETCH_MS`) and no reset boundary has been crossed, serve cached state without triggering CLI probes.
   - If **≥ 2 minutes** or a reset boundary was crossed, immediately display cached data and run background revalidation (SWR).
2. **Manual "Refresh Quotas" button:**
   - Explicitly signals `{ type: "refresh", force: true }` (or `mode: "manual"`).
   - Bypasses short list-cache TTL (`forceRefresh: true` on `fetchOrcaAccountList`) and forces re-probing of the **active account(s)** plus any stale/due accounts, ignoring the `quotaRefreshAt` cooldown—while remaining non-blocking so existing UI numbers stay visible until updated.

### 4.3 Layer 3 — Parallel Probing & Progressive Emit (`src/main.ts`)
1. **Priority ordering:**
   - Sort probe queue so **currently active accounts** (`isActiveInOrca === true`) run first, followed by accounts closest to reset / most stale, then remaining accounts.
2. **Bounded concurrency:**
   - Replace the serial `for ... await probe()` loop in `startQuotaRefresh` with a bounded worker pool (`concurrency = 3`, configurable up to `4` in code/constants).
   - Keep per-account timeout guards intact (`DEFAULT_CODEX_QUOTA_TIMEOUT_MS` etc.) so one hung CLI never stalls the batch.
3. **Progressive UI updates:**
   - As each probe (or fast active-account batch) succeeds and persists via `saveQuotaProbe`, update the in-memory snapshot and emit to the panel (throttled/coalesced lightly, e.g., immediate emit on active account completion, then debounced ~150–250 ms for subsequent completions to avoid excessive bridge chatter).
   - Eliminate duplicate startup work in `activate()` where both `refreshPanel()` and `refreshAll()` currently trigger overlapping `readAccounts()` calls back-to-back.

### 4.4 Layer 4 — CLI & Provider Overhead Reduction
1. **Executable path cache (`src/providers/orca-cli.ts`):**
   - Cache `resolveExecutable(command)` and `resolveCliInvocation(command)` in memory per worker lifetime (keyed by command + `process.env.PATH` + `ORCA_CLI_COMMAND`), with automatic cache invalidation on `ENOENT` spawn error.
2. **Model catalog caching (`src/main.ts` / `src/providers/orca-cli.ts`):**
   - Decouple `adapter.listAvailableModels()` from every quota `readAccounts()` call.
   - Cache model lists per provider with a **6-hour TTL** (persisted in `panel-cache.json` and refreshed on demand when empty, expired, or after a provider account switch/manual forced refresh if needed).
3. **Antigravity probe trimming without sacrificing identity safety (`src/providers/antigravity.ts`):**
   - Reuse the fresh `orca account list --json` output (if **< 5 seconds** old) as the pre-check for `verifyActiveAntigravityIdentity`, removing 1 full CLI spawn per probe.
   - **Keep** the post-`agy usage --json` identity verification (`afterList`) to guarantee zero cross-account misattribution.
   - Keep the 1-retry partial-response guard for `agy usage --json` only when a response is genuinely partial.
4. **Short list-cache tuning:**
   - Keep `fetchOrcaAccountList` in-flight deduplication and allow a modest passive TTL (e.g., 5–10s for passive reads, bypassed on `forceRefresh: true` or after switch/boop mutations).

### 4.5 Layer 5 — Lightweight Background Keep-Warm
- Run a low-overhead background refresh timer inside the worker **during configured active hours only** (default interval: **5–10 minutes**, e.g., 7–8 minutes or configurable constant, aligned with `DynamicScheduler` to avoid double-triggering right next to a poll).
- Scope keep-warm strictly to:
  - Active account(s) per installed provider, and
  - Accounts approaching reset or past staleness threshold.
- Skip `listAvailableModels()` during keep-warm cycles; skip keep-warm if a refresh or boop transaction is already in flight.
- Pause/defer outside active hours to stay lightweight on idle systems.

---

## 5. Performance Targets & Measurement Plan (`performance-optimization`)

### Target Latency Budgets (Windows, local dev baseline)
| Metric | Target | Notes |
|---|---|---|
| **Panel First Paint (warm cache)** | **≤ 50 ms** | From panel mount to last-known quota cards rendered via `localStorage` |
| **Panel State Hydration (cold worker)** | **≤ 150 ms** | `action.type === "state"` served from `panel-cache.json` without waiting for CLI |
| **Active Account Fresh Quota** | **≥ 40–60% faster** vs baseline | First fresh update visible via active-first priority + progressive emit |
| **Full Multi-Account Refresh** | **≥ 50% faster** vs baseline | Bounded parallel probing (3–4x) + cached PATH/models + trimmed pre-check |
| **Background Keep-Warm Overhead** | **Minimal / Active-hours only** | No model list spawns; skipped when refresh already fresh/in-flight |

### Step-by-Step Measurement & Keep-or-Revert Protocol
1. **Step 1 — Baseline Instrumentation (Before Any Optimization):**
   - Add a lightweight, opt-in timing logger / micro-benchmark script (e.g., behind `BLOOPIE_PERF_LOG=1` or a dedicated `scripts/bench-refresh.mjs`) that records wall-clock durations (median & p95 across ≥ 3–5 runs) for:
     - `resolveCliInvocation` / `fetchOrcaAccountList`
     - `listAvailableModels` per provider
     - `readAccounts()` / `refreshPanel()`
     - `readCodexQuota()` per account & `readAntigravityQuota()`
     - Full `startQuotaRefresh()` batch & `panelOpen -> firstRender`
2. **Step 2 — Implement & Verify One Slice at a Time:**
   - Land optimizations in isolated slices so each gain is attributable:
     1. Baseline instrumentation
     2. Two-tier SWR snapshot cache (`localStorage` + `panel-cache.json`) & non-destructive stale UI
     3. CLI overhead cuts (executable cache, 6h model catalog cache, startup double-fetch removal, Antigravity pre-check reuse)
     4. Bounded parallel probing + active-first priority + progressive emit + manual vs passive refresh split
     5. Active-hours background keep-warm
3. **Step 3 — Keep-or-Revert Gate & Ledger (`PERF.md`):**
   - Re-measure under identical conditions after each slice; run `npm run check` and `npm test`.
   - **Keep** only if the improvement exceeds run-to-run variance and all tests pass; **revert** neutral or regressive changes.
   - Log every attempt (kept and reverted) in a compact `PERF.md` ledger with `Idea | Baseline → Result | Verdict | Why`.

---

## 6. Expected Impact & Trade-offs (Per Layer)

| Optimization Layer | User-Facing Impact (Before → After) | Technical / Resource Impact | Risk & Mitigation |
|---|---|---|---|
| **1. Two-Tier SWR Cache (`localStorage` + `panel-cache.json`)** | Buka panel sering kena loading kosong → angka kuota terakhir langsung muncul instan (**≤ 50 ms** warm / **≤ 150 ms** cold worker), nggak pernah ketinggalan info. | 1 file JSON kecil terpisah di `stateDir` (tanpa ganggu lock `state.json`) + beberapa KB di `localStorage`. | Data bisa terlihat sementara beberapa menit lama saat baru buka → tampilkan penanda halus *"Updated Xm ago · Refreshing…"* dan jangan simpan `profileDir`/`workspaceAccountId`. |
| **2. Non-Destructive Stale UI (hapus overwrite `freshSince`)** | Refresh lambat/gagal bikin angka kuota hilang jadi teks error → angka terakhir tetap terlihat jelas dengan badge stale/error halus + tombol retry. | Mengurangi flicker UI dan kebingungan saat jaringan/CLI melambat. | Risiko user mengira data lama itu live → timestamp umur data & status badge harus selalu terlihat saat stale/gagal. |
| **3. Bounded Parallel Probing + Active-First + Progressive Emit** | Refresh 4–6 akun antri satu-satu & UI baru update di akhir → akun aktif update duluan (**40–60% lebih cepat**), total batch turun **≥ 50%**. | Beban CPU/I/O sedikit lebih terkonsentrasi singkat (maks 3–4 proses CLI paralel) tapi durasi total jauh lebih pendek. | Urutan ranking di list bisa sedikit bergeser saat akun lain menyusul & risiko rate-limit jika terlalu paralel → batasi concurrency di 3–4 dan debounce emit ~150–250 ms. |
| **4. CLI Overhead Cuts (PATH cache, 6h model cache, Antigravity pre-check reuse, hapus double-fetch startup)** | Startup & setiap refresh terasa berat karena spawn CLI berulang → memangkas 3–5 spawn CLI tak perlu per siklus refresh (terutama di Windows). | Menghemat I/O filesystem (`PATH` scan) dan proses child node/CLI pada setiap siklus. | Model baru atau perubahan lokasi binary CLI bisa tidak langsung terdeteksi → invalidasi cache PATH otomatis saat `ENOENT` dan refresh model saat TTL 6 jam habis / manual force / switch; tetap jaga post-check identitas Antigravity agar 0% risiko salah akun. |
| **5. Passive vs. Manual Refresh Split** | Buka-tutup panel bolak-balik memicu refresh tak perlu, sedangkan klik manual kadang tidak mem-probe ulang → buka panel jadi hemat, klik manual benar-benar fresh. | Mengurangi pemborosan CLI spawn saat fokus window berpindah-pindah. | Klik manual berulang cepat bisa memicu antrian → tetap deduplikasi in-flight refresh. |
| **6. Active-Hours Background Keep-Warm** | Data sering sudah basi pas panel baru dibuka → kuota akun aktif & dekat reset cenderung sudah segar sebelum panel dibuka. | 1 siklus probe ringan tiap ~5–10 menit di active hours saja (tanpa `listAvailableModels`). | Aktivitas background di jam istirahat/idle → dikunci ketat hanya di active hours dan langsung skip jika data masih fresh atau ada refresh yang sedang jalan. |

---

## 7. Left to the Builder (Implementation Details)

The following low-level choices are intentionally left to the implementation plan / builder:
- Exact concurrency default (`3` vs `4`) tuned against real Windows baseline runs.
- Exact keep-warm cadence within the 5–10 minute window and exact coalescing window (e.g., 150–250 ms) for progressive panel emits.
- Exact UI copy/styling for the subtle `"Updated Xm ago · Refreshing…"` badge within the existing Hero Card v2 / header design language.
- Schema version key and corruption fallback behavior for `panel-cache.json` and `localStorage`.
- Unit and integration test cases covering: cache sanitization (no `profileDir`/`workspaceAccountId`), manual vs passive refresh trigger, parallel concurrency cap & partial failure resilience, Antigravity post-check identity rejection, and SWR non-destructive stale rendering.
