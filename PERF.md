# Performance ledger

Baseline on 2026-12-19, Windows, Node 24.21.0

| Metric | Before | After |
| --- | ---: | ---: |
| `npm run build` wall time | 1.36 s | 1.78 s |
| `npm test` | 101 pass, 5 pre-existing HeroCard failures | 101 pass, 5 pre-existing HeroCard failures |
| Scheduler reset timers on unchanged `update()` | recreated | retained |

Kept

- `DynamicScheduler` now fingerprints pending reset and retry targets. Unchanged updates retain existing timeout handles, while reset-buffer verification still re-arms as before.

Reverted

- No other optimization was kept. Adaptive clock re-arming and provider ranking passes were left unchanged because this review did not establish a low-risk measurable win for them.

The five HeroCard failures are existing assertions for the prior HeroCard text contract on the dirty starting branch. They are unrelated to the scheduler change.
