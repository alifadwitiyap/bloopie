# Bloopie Windows performance

Measured on Windows with Node 24.21.0 and headless Chrome against product source at `8dbc47e`.
Times are milliseconds. The p95 uses nearest rank, so it equals the maximum in the five- and
nine-trial runs. MAD is the median absolute deviation from the median, computed from raw samples.
The older baseline and preliminary comparisons below used five trials per side.

## Matched Windows release

The release candidate includes serialized quota persistence and ordered panel-cache writes.
All eight matched benchmark commands exited zero. The release candidate hit the seeded disk
cache before the CLI gate and the warm browser cache before the bridge gate in all nine trials
per scenario. Both sides passed the active quota assertion and recorded 36 successful probes
and changed weekly readings in each nine-trial fixture, settled browser, and immediate browser run.
`npm run check` and `npm run build` passed. `npm test` passed 160 tests with zero failures and
two opt-in skips (native Windows Task Scheduler and the Windows timed probe fixture).

After those gates, the environment record captured Windows NT 10.0.26300.0 x64,
Node v24.21.0, Chrome 159.0.8154.113, baseline
`8dbc47e59099f1e140fcaed1db1b15809985c7f1`, and these SHA-256 fingerprints.
The record describes the inputs at capture time.

| Input | SHA-256 |
| --- | --- |
| 67 candidate inputs | `2FE3F9A3CD8C50E3DBF10F290C31A0392CE2E16B8C817E5A2557E87F10DE4B22` |
| Harness | `AE65387D0DEB43B6F45871D162EDF144EAB08EE4B1F78A2962116CE81BD90687` |
| PATH | `3B7B7660B6850EB06842D3913C549650B8A8C32EB9DC2C411E2044C02217D1A9` |

| Primary metric | n per side | Archived median/p95/MAD | Release median/p95/MAD | Median change |
| --- | ---: | ---: | ---: | ---: |
| Empty disk, activation to usable worker state | 9 | 299.64/513.95/37.99 | 172.60/206.27/20.43 | −42.4% |
| Seeded disk, activation to usable worker state | 9 | 504.66/568.63/51.14 | 13.40/15.11/0.97 | −97.3% |
| Fixture active quota post | 9 | 749.78/834.20/65.11 | 299.09/325.07/6.98 | −60.1% |
| Fixture full batch post | 9 | 750.30/834.66/64.86 | 336.16/360.92/16.31 | −55.2% |
| Settled run, Chrome cold card | 9 | 397.20/614.30/23.60 | 549.20/601.50/52.30 | +38.3% |
| Settled run, Chrome warm card | 9 | 325.00/332.50/3.90 | 11.30/15.70/0.70 | −96.5% |
| Settled run, Chrome click to fresh active card | 9 | 712.50/924.60/29.90 | 296.50/334.90/14.30 | −58.4% |
| Settled run, browser-triggered worker batch | 9 | 700.59/910.33/26.92 | 315.23/358.30/7.77 | −55.0% |
| Immediate run, Chrome cold card | 9 | 423.00/522.40/10.80 | 452.10/526.40/10.90 | +6.9% |
| Immediate run, Chrome warm card | 9 | 347.10/357.50/3.50 | 109.00/132.80/3.50 | −68.6% |
| Immediate run, Chrome click to fresh active card | 9 | 713.00/791.30/36.30 | 303.50/344.50/10.60 | −57.4% |
| Immediate run, browser-triggered worker batch | 9 | 700.35/781.47/34.60 | 322.09/377.68/5.67 | −54.0% |
| Installed cold account list | 5 | 186.29/1696.85/3.17 | 175.00/210.83/8.20 | −6.1% |

The seeded worker and settled warm browser passed the 150 ms and 50 ms budgets in their
respective fixtures. Immediate warm reopen still exceeds 50 ms and both cold Chrome medians
regressed. Cold DOM matched sooner in both runs (287.10 → 211.80 ms immediate,
274.30 → 207.30 ms settled), while the first layout observation was later. The records do
not establish a cause for the cold end-to-end regression.

The installed CLI comparison succeeded on all five account-list calls per side. Cold
Codex catalog median/p95/MAD was 197.54/1709.37/13.11 → 166.82/173.77/6.95 and
Antigravity was 177.73/194.68/8.02 → 149.82/157.03/3.57. Claude catalog returned five
misses per side. Warm Orca invocation resolution fell from 17.57/17.79/0.22 to
0.07/0.09/0.02. Cold resolution medians for Orca, Codex, and Antigravity rose by
0.51–0.98 ms. Authenticated refresh was simulated with fixture executables.

### Reproduce the release comparison

Run sequentially on the same Windows machine. The harness archives `8dbc47e` into a
unique temporary directory with linked dependencies and builds the candidate from the
checkout into separate temporary output. Stop if a command exits nonzero and compare
only complete runs from the same scenario.

```powershell
node scripts/bench-refresh.mjs --self-test
node scripts/bench-refresh.mjs --fixture 9 --baseline
node scripts/bench-refresh.mjs --fixture 9 --expect-cache
$env:BLOOPIE_BENCH_BROWSER_DIAGNOSTIC = 'settled'
node scripts/bench-refresh.mjs --browser 9 --baseline
node scripts/bench-refresh.mjs --browser 9 --expect-cache
$env:BLOOPIE_BENCH_BROWSER_DIAGNOSTIC = 'trace'
node scripts/bench-refresh.mjs --browser 9 --baseline
node scripts/bench-refresh.mjs --browser 9 --expect-cache
Remove-Item Env:BLOOPIE_BENCH_BROWSER_DIAGNOSTIC
node scripts/bench-refresh.mjs --real 5 --baseline
node scripts/bench-refresh.mjs --real 5
npm run check
npm test
npm run build
```

Run the same commands with the same harness, machine, and provider state at each slice boundary.
Measure the preceding slice first, then apply only the next slice and repeat. Save the JSON output
from each run and add the measured change and verdict to the ledger. Repeat noisy samples under
comparable load before deciding whether to retain a change.
Check each exit code before continuing. Each timing row includes the individual observations in
`samplesMs` in observation order. Startup calls may contribute multiple observations per trial.

`--fixture` starts one worker with an empty state directory and one with a sanitized
`panel-cache.json` per trial. The seed contains a distinctive 88% active quota and the
fixture CLI produces 59%. The seeded run gates the CLI account-list response for 300 ms.
The old worker produces the live card state after the gate. The cache slice must return
the seeded card state before the gate. The harness reports initial RPC and first usable
state separately if they arrive at different times.

`--browser` starts timing immediately before rendering the real app and observes the
active quota card in an animation frame. Reopen uses the same origin and gates the state
bridge for 300 ms. The original panel shows its first card after the bridge returns.
The cache slice must show the card before the bridge returns and have a matching sanitized
snapshot in localStorage. The harness checks both caches for private fields.
The current bridge delivers usable state when the worker supplies it, subject to the same
warm gate on both sides. The warm paint report waits for tracked startup work before the
measured click. The first integrated comparison still waited for that work before serving
state. Frame diagnostics and optional FCP recording were added after the earlier nine-run
comparison. `trace` reopens immediately. `settled` waits 250 ms before navigation,
outside the measured interval, and uses the same mount-to-visible-card endpoints.

Manual refresh waits for pending startup reads and requires the same four due fixtures
with no initial weekly timestamp. The mock bridge defers passive refresh by presenting
recent account fetch times and a future automatic refresh deadline. Browser refresh is
triggered by the actual button, and the worker receives the action sent by the app. The
batch is valid only if it starts exactly one successful probe per intended account and
posts all four new weekly timestamps with their expected percentages.

### Earlier matched baseline

| Matched metric | n | Median | p95 |
| --- | ---: | ---: | ---: |
| Empty disk, activation to usable state | 5 | 236.61 | 489.69 |
| Seeded disk, activation to usable state after CLI gate | 5 | 460.58 | 520.28 |
| Manual refresh request to first active quota post | 5 | 1075.87 | 1577.88 |
| Manual refresh request to full batch post | 5 | 1076.50 | 1578.55 |
| First probe start to full batch post | 5 | 1071.05 | 1568.23 |
| Codex probe, active | 5 | 157.82 | 196.61 |
| Codex probe, first idle | 5 | 144.99 | 297.45 |
| Codex probe, second idle | 5 | 165.44 | 262.58 |
| Antigravity probe, active | 5 | 524.93 | 698.13 |
| Chrome cold mount to first quota card | 5 | 561.60 | 635.70 |
| Chrome warm mount to first quota card after bridge gate | 5 | 343.00 | 353.60 |
| Chrome refresh click to first fresh active quota card | 5 | 979.70 | 990.90 |
| Browser refresh request arrival to worker batch post | 5 | 966.91 | 978.51 |

The matched read-only installed CLI run recorded a 249.85/354.20 ms cold and 0.01/0.02 ms
warm Orca account list. Cold catalog median/p95 was 263.98/705.35 ms for Codex and
276.37/315.92 ms for Antigravity. The Claude catalog miss was 268.00/726.86 ms.

## Isolated Windows slice evidence

Timings are median/p95 in milliseconds. These slice runs use their own stated workload.

| Slice and workload | Samples per side | Baseline → result |
| --- | ---: | --- |
| W1, real invocation resolution | 90 | 21.6176/27.5208 → 0.0464/0.1147 |
| W1, real executable resolution | 90 | 1.3189/1.7833 → 0.0443/0.0742 |
| W1, real account list forced miss | 9 | 218.9152/761.8491 → 223.4272/291.0081, 9 spawns each |
| W1, real account list immediate hit | 9 | 0.0094/0.0870 → 0.0124/0.1210, zero spawns each |
| W1, real account list after 2.2 s | 9 | 200.9449/312.3716 → 0.0213/0.1306, 9 → 0 spawns |
| W2, warm Antigravity fetch plus probe fixture | 20 paired | 247.3/300.0 → 185.1/227.6, 3 → 2 list spawns per cycle |
| W2, Antigravity probe alone in the same cycle | 20 paired | 188.0/221.1 → 120.6/154.9 |
| W3, synthetic disk cache | 20 | Round trip 18.55/24.66, read 13.744/15.359 |
| W4, synthetic probe pool active | 7 per width | Serial 154/158, width 3 77/87, width 4 78/79 |
| W4, synthetic probe pool full batch | 7 per width | Serial 849/858, width 3 326/334, width 4 232/235 |
| W5, isolated Chrome warm card | 7 | 499.9/503.7 → 8.3/10.4 |
| Shared provider fetch, cold catalog fixture | 12 paired | 80.3/89.1 → 58.0/83.9, 1 list on both sides and 3 → 0 model spawns |

W1's aged in-flight response regression passed all seven focused CLI cache tests after
the freshness fix. Every measured W2 and shared-provider pair improved. W4 observed zero
launches for fresh passive and keep-warm fixtures and suppressed all five tested scheduler
callbacks (outside hours, near poll, busy, already running, disposed). The shared-provider
fetch change also passed 157 tests with two skips in isolation.

| Isolated archive gate | `npm run check` | `npm test` passed | Skipped |
| --- | --- | ---: | ---: |
| W1 | Pass | 131 | 1 |
| W2 with W1 | Pass | 136 | 1 |
| W3 | Pass | 127 | 1 |
| W4 | Pass after formatting rerun | 133 | 2 |
| W5 with W3 | Pass | 134 | 1 |

Gate runs used separate LF-normalized `8dbc47e` archives with linked dependencies and
the generated Orca types. All skipped the opt-in native Windows Task Scheduler test.
W4 also skipped the opt-in Windows timed probe fixture in the test suite. Its separate
timing run is listed above.

## First integrated Windows comparison (preliminary)

Five sequential trials per side. These Chrome results use the earlier bridge boundary.
In the completed candidate runs, the disk card beat the CLI gate 5/5 times, and the
warm browser card beat the bridge gate 5/5 times. Each side verified 20/20 started and
successful probes with changed weekly readings in fixture mode and 20/20 in browser
mode. The original baseline browser attempt hit a Windows cleanup race and passed on retry.

| Matched metric | Archived median/p95 | First integrated median/p95 |
| --- | ---: | ---: |
| Seeded disk usable card state | 460.30/584.72 | 14.49/50.37 |
| Chrome warm card | 343.90/357.30 | 29.80/43.50 |
| Fixture active quota post | 1228.29/1883.64 | 312.17/1555.55 |
| Fixture full batch post | 1228.84/1884.29 | 468.45/1882.09 |
| Chrome click to fresh active card | 858.50/1218.70 | 359.50/405.90 |
| Browser-triggered worker full batch | 845.37/1204.63 | 527.48/595.54 |
| Chrome cold card | 466.10/696.60 | 581.20/743.10 |
| Installed cold account list | 191.52/243.09 | 214.04/255.69 |

Disk and warm browser met their latency budgets in this run. Browser active improved
58.1% at median and fixture full improved 61.9%, while browser-triggered full batch
improved 37.6% against the 50% target. Cold browser was 24.7% slower and the installed
cold list median was 11.8% slower. Both installed lists succeeded 5/5 and both Claude
catalogs had five misses. The fixture p95 outliers and the earlier browser wait for
background work require repeat measurements before a verdict.

The 320 px Chrome fixture showed cached quotas and timers surviving delayed state,
failed refresh, and reset. It briefly showed automation enabled before a paused setting
arrived. Integration review also flagged removed accounts retained after a successful
empty response, manual refresh dropped during a passive batch, and failed probes
appearing newly updated. These findings are under review. Verify the fixes in the
browser along with the pre-gate and four-probe assertions before recording final results.

## Original baseline protocol

The original measurements below are retained for reference. Use the matched baseline above
for keep-or-revert decisions.

`--fixture` and `--browser` use the Windows .NET Framework C# compiler to build temporary CLI
launchers. They spawn Windows processes through the production resolver, exercise the JSON and
Codex RPC parsers, and run the real worker against three synthetic Codex accounts and one synthetic
Antigravity account. Every trial uses a separate temporary worker state and Orca data root with
automation disabled. The harness instruments declarations in a temporary bundle, so reruns fail
explicitly if a measured declaration moves or changes form. The browser command builds the actual
panel assets in the same temporary directory and serves them on loopback with a simulated Orca
bridge to the fixture worker. Set `BLOOPIE_BENCH_CHROME` to a Chrome executable if needed.

`--real` calls the installed CLI for Orca account listing and model catalogs, and resolves the
installed CLI paths. Output contains timings and outcomes only. An empty catalog is a miss.
Authenticated quota probes were exercised with fixtures because the installed CLI account stores
were outside the isolated test state.

## Fixture worker and CLI

| Metric | n | Median | p95 |
| --- | ---: | ---: | ---: |
| Cold worker `state` RPC | 5 | 338.76 | 379.15 |
| Startup `readAccounts` | 10 | 309.42 | 380.06 |
| Startup `refreshPanel` | 10 | 339.09 | 380.53 |
| Startup `fetchOrcaAccountList` | 30 | 142.17 | 299.21 |
| Startup Codex model catalog | 20 | 157.63 | 337.83 |
| Startup Claude model catalog | 20 | 155.90 | 330.78 |
| Startup Antigravity model catalog | 20 | 141.77 | 303.32 |
| Manual refresh `readAccounts` | 10 | 3.55 | 13.38 |
| Manual refresh `refreshPanel` | 10 | 3.89 | 14.03 |
| Codex probe, active | 5 | 113.97 | 138.85 |
| Codex probe, first idle | 5 | 117.75 | 155.04 |
| Codex probe, second idle | 5 | 117.64 | 131.80 |
| Antigravity probe, active | 5 | 390.58 | 601.35 |
| Manual refresh request to first active Codex quota post | 5 | 778.11 | 1089.90 |
| Manual refresh request to full batch completion post | 5 | 778.48 | 1090.29 |
| First probe start to full batch completion post | 5 | 774.75 | 1085.43 |

Cold worker state is timed from the panel RPC after `activate` returns. The active-update timer
stops at the first posted state with the expected new active Codex reading. Batch completion
requires all four weekly readings plus a cleared refresh flag.

## Chrome fixture viewport

| Metric | n | Median | p95 |
| --- | ---: | ---: | ---: |
| Cold open to first quota visible | 5 | 433.10 | 518.20 |
| Same-origin reopen with a 300 ms state-bridge delay to first quota visible | 5 | 341.80 | 349.30 |
| Refresh click to fresh active Codex quota visible | 5 | 780.40 | 1083.70 |

The probe checks a laid-out card displaying the expected percentage and samples the following
animation frame. The bridge delay is a controlled reopen condition for testing cache hydration.
It stays in both baseline and comparison runs.

## Installed CLI read-only

| Metric | Outcome | Median | p95 |
| --- | --- | ---: | ---: |
| Cold resolution, Orca | Found | 22.46 | 47.22 |
| Cold resolution, Codex | Found | 13.18 | 47.74 |
| Cold resolution, Antigravity | Found | 18.55 | 244.32 |
| Cold resolution, Claude | Miss | 40.90 | 183.03 |
| Cold Orca account list | Parsed | 233.95 | 10199.05 |
| Warm Orca account list | Parsed | 0.00 | 0.01 |
| Cold Codex model catalog | Populated | 236.39 | 524.83 |
| Cold Antigravity model catalog | Populated | 196.55 | 484.15 |
| Cold Claude model catalog | Empty | 276.76 | 566.31 |

Each row contains five calls. The slow account list sample eventually parsed successfully.

In a second five-trial run, warm resolution medians/p95s were 19.83/24.21 ms for Orca,
13.42/16.13 ms for Codex, 14.41/15.97 ms for Antigravity, and 32.66/40.73 ms for Claude
(miss). The account list parsed in 220.77/236.25 ms cold, illustrating the variance
between runs. Warm catalog medians/p95s were 0.07/0.09 ms for Codex and 0.00/0.01 ms
for Antigravity and Claude. Claude remained empty.

## Verification

The logger self-test and `npm run check` passed. `npm test` passed 124 tests with one
Windows scheduler test skipped. A three-trial harness rerun confirmed fixture active
and full-batch posts at 712.02/730.24 ms and 712.40/730.56 ms median/p95. Headless Chrome
confirmed the expected visible quota on cold open, reopen, and manual refresh.

## Keep-or-revert ledger

| Idea | Baseline → Result | Verdict | Why |
| --- | --- | --- | --- |
| Snapshot hydration and stale display | Seeded disk 504.66 → 13.40 ms and settled same-tab Chrome 325.00 → 11.30 ms | Keep | Pre-gate cards passed. Cold Chrome regressed, and the 50 ms goal still misses on immediate navigation and fresh foreground opens. |
| CLI overhead reduction | Aged passive list 200.94 → 0.02 ms and shared cold fetch 80.3 → 58.0 ms | Keep | Isolated spawn counts fell. Forced misses retained nine spawns and their median rose slightly in W1. |
| Parallel and progressive refresh with serialized saves | Fixture full 750.30 → 336.16 ms, settled browser batch 700.59 → 315.23 ms | Keep | Same four successful probes per trial, with both full-batch medians at least 50% faster. |
| Ordered atomic panel-cache writes | 127 EPERM failures and 21 lost last-writer results → zero in Windows stress | Keep | Preserves write order within a process at a measurable cost for concurrent batches. |
| Defer startup catalogs by 175 ms | Evaluated during W6 startup experiments | Reverted | The tested deferral did not justify retaining it. |
| Keep-warm | Accelerated due tick 29.44 ms with one mock probe and zero model calls | Keep | The 450,000 ms cadence and fresh, busy, and outside-hours skips have fixture coverage. Live background cost remains unmeasured. |

### Diagnostics and resolved failures

- W6's serializer-only Windows ABBA run used 10 trials per variant. Full-batch median/p95
  fell from 363.56/605.25 to 313.19/364.46 ms. An earlier browser full-batch comparison
  improved only 46.5%, and its cold Chrome card regressed 31.5%. The release rows above
  supersede that comparison while retaining the cold regression.
- The separate cache stress had 320 saves across 40 eight-write batches. Ordering removed
  the 127 EPERM rename failures and 21 lost last-writer results seen before the fix.
  Single-write median/p95 went from 1.472/2.129 to 1.371/1.783 ms. Batch
  median/p95 rose from 6.067/6.991 to 10.578/11.262 ms. The queue covers a resolved
  cache path within each process. Cross-process cache write ordering was outside the test.
- The immediate-navigation trace showed a matching cached DOM in 2.80 ms on the release
  candidate and a first qualifying layout check beginning at 102.60 ms. Six-trial controls
  stayed slow with startup already quiet and Chrome backgrounding disabled. Waiting before
  navigation restored fast frames. First Contentful Paint was 123.20/152.30 ms median/p95
  in the release immediate candidate and 21.40/25.00 ms in the settled candidate. FCP
  can include other page content, so the quota card keeps its own timing.
- Foreground Chrome at 320 px with preseeded storage and a synthetic bridge gave 68.0/71.1 ms
  median/p95 from bundle start to visible quota geometry in nine opens. A separate phase run
  without CDP polling (six of 12 alternating foreground opens) measured 23.40/28.00 ms
  mount to card DOM, 78.45/88.90 ms mount to laid-out frame, and 99.50/111.10 ms mount to
  FCP. Its geometry query itself took 49.25/55.90 ms and could force layout. The foreground
  results exceed 50 ms and remain under investigation.
- Subsequent 320 px Chrome QA confirmed neutral disabled controls before state, retained
  readings and age on failure, manual force, and empty state after sign-out. The earlier
  taskkill race was fixed in the harness.

### Foreground card paint and native verification

Foreground tests used Windows Chrome, the real panel CSS and assets, seeded storage,
and a gated synthetic bridge. Element Timing measured paint of the provider title
inside the validated quota card. Five fresh unforced tabs measured 111.1/126.7 ms
median/p95 from mount to paint. Five settled same-tab reopens measured 20.3/27.6 ms.
Two fresh unforced traces spent 40.2 and 50.4 ms in normal Blink layout, with individual
text-shaping events of 17.4 and 20.5 ms. Settled same-tab layout took 0.5–0.8 ms.
Font, emoji, and PaintHolding controls still missed 50 ms.

Two independent visible Chrome hosts each opened nine new same-origin panel iframes.
The first iframe was the host's first panel request, with no preload or settling delay.
The synthetic bridge never replied before paint. Each series retained its first launch.

| Foreground scenario | Launch A median/p95 | Launch B median/p95 | Under 50 ms |
| --- | ---: | ---: | ---: |
| Embedded panel mount to card paint | 17.0/306.8 | 16.8/322.2 | 16/18 |
| Iframe insertion to card paint | 38.4/332.8 | 37.6/353.0 | 15/18 |
| Fresh-tab minimal HTML mount to card paint | 83.7/226.1 | 72.2/227.1 | 0/18 |
| Fresh-tab minimal HTML navigation to paint | 100/244 | 88/244 | 0/18 |

Each first embedded open missed the mount target, while all eight subsequent opens
per launch passed it. One subsequent insertion-to-paint sample took 53.7 ms. The
minimal HTML control used comparable text and font without the app or bridge. Its
DOM was ready within 0.5–1.3 ms, and it still missed the paint target. These are
temporary Chrome diagnostics. They show a fresh-document cost on this machine, with
native host timing still unmeasured.

A read-only `orca plugin dev request . boop.action` with a `state` action confirmed
that this folder resolves to the running Orca development plugin. Direct inspection
of a 320 px native screenshot verified quota cards, reset timers, updated age, and
fresh status. The screenshot did not capture a new mount or establish a cache hit.
Temporary diagnostic bundle changes were restored and the original SHA-256 was
verified. No account actions or settings changed. Numeric native paint timing and
authenticated refresh remain unmeasured.

In a separate 320 px Orca browser tab with a synthetic bridge, six panel iframes and
six static-card controls alternated while the host and child were visible but
unfocused. The first panel painted in 94 ms. Later panels painted in 138.4–144.3 ms
and static controls in 142.1–146.3 ms. The host also showed repeated frame gaps
around 1,006 ms. The similar panel and control timings point to shared scheduling
effects in that tab. The exact throttling policy and native plugin timing remain
unverified.

A standalone Windows Electron 44.10.2 control used two separate visible renderers,
each with nine mounts, seeded localStorage, and a gated synthetic bridge. Element
Timing on the quota card text measured first opens at 340.2 and 84.1 ms. The next
eight mounts per renderer measured 16.3/18.4 and 14.5/15.8 ms median/p95, respectively.
Window focus was confirmed at the end only. This control ran outside native Orca.

### Keep-warm and cache invalidation checks

The configured interval is 450,000 ms (7.5 minutes). Run the existing integrated
worker timer test and focused scheduler and CLI-cache cases from the repository root:

```powershell
npm test
node --test --test-name-pattern 'worker reuses fresh catalogs and keeps model requests out of keep-warm and quota refresh|scheduler skips keep-warm|PATH' .test-build/integration.test.mjs .test-build/probe-pool.test.mjs .test-build/orca-cli-cache.test.mjs
```

The integrated timer test advances the fixture clock by 450,000 ms and exercises
overlapping ticks. With a seeded fresh catalog it observed fetch counts rise from one
to two per provider with zero catalog calls. A forced refresh after catalog expiry
raised fetches to three and catalog calls to one per provider. The isolated worker
fixture measured 14.35 ms for keep-warm. The PATH regression reordered fixture
executables and verified that resolution selected the new first entry.

A separate temporary accelerated worker diagnostic used mocked provider adapters
and an instrumented Antigravity probe. Cold startup made three catalog calls. The
active-due tick and its overlapping call made one probe and zero model calls in
29.44 ms. At the next tick, a 60-second-old reading suppressed fetch and probe work.
An outside-hours tick likewise made zero fetches and probes. A forced refresh after
eight hours increased total catalog calls from three to six. Focused scheduler tests
also verified skip behavior during other work. These fixtures establish cadence,
cache hit and expiry behavior, and skip conditions without timing real account probes.

The optional worker logger is available through `perfStart()` and `perfEnd(metric, startedAt, outcome?)`
in `src/shared/perf.ts`. With `BLOOPIE_PERF_LOG=1`, it writes only an allowlisted metric, elapsed
milliseconds, and an outcome. The standalone harness captures this baseline without product call-site
changes.
