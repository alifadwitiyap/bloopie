# Orca Boop

![Orca Boop banner](asset/banner.png)

Orca Boop keeps provider quotas visible in Orca and chooses the account with the best usable window. It reads five-hour and weekly limits, starts an idle window with one short ping, and can switch accounts through Orca's native account controls.

## How it works

- **Orca King ranking** scores accounts by effective remaining quota, reset urgency, provider health, and account strategy. The effective quota is the smaller value from the five-hour and weekly windows.
- **Rolling quota timers** keep the five-hour and weekly reset countdowns visible. Fresh reads update the timer, while stale data stays display-only until Orca reads the account again.
- **Sleepy Orca** marks an unused five-hour window. A one-token `ok` ping can start that window when the account passes the safety checks.

  <img src="asset/sleepy-orca.png" alt="Sleepy Orca mascot" width="128">

- **Swimming Now** identifies the account currently selected by Orca. Switch actions use Orca's native account selection and then refresh that account's quota.

  <img src="asset/swimming-now.png" alt="Swimming Now mascot" width="128">

Antigravity refreshes only the verified active CLI account. The plugin does not rotate vault identities in the background or extract credentials from provider storage.

## Installation

After the plugin is listed, install it from **Settings → Plugins** in Orca. The catalog package uses the manifest id `boop` and installs under `alifadwitiyap.boop`.

For local development, clone the repository, build it, then load the folder with Orca CLI.

```sh
npm ci
npm run build
orca plugin validate .
orca plugin dev load .
orca plugin open local.boop --panel boop
```

The local plugin needs Orca 1.4.248 or newer. Auto-Boop is enabled by default. Auto-Switch and OS scheduling are disabled by default.

## Settings

The table mirrors the settings declared in `orca-plugin.json`.

| Setting | Default | Purpose |
| --- | --- | --- |
| `autoBoopEnabled` | `true` | Master toggle for background auto-boop. |
| `pollIntervalMinutes` | `10` | Fallback polling interval, from 2 to 60 minutes. |
| `postResetBufferMinutes` | `2` | Delay after `resetsAt` before a dynamic boop. |
| `cooldownMinutes` | `15` | Per-account anti-double-boop cooldown. |
| `activeHoursStart` | `00:00` | Start of the allowed auto-boop window. |
| `activeHoursEnd` | `23:59` | End of the allowed auto-boop window. |
| `autoBoopMinWeeklyPercent` | `5` | Skip auto-boop at or below this weekly remainder when the reset is more than 24 hours away. |
| `sharedMinRemainingPercent` | `15` | Minimum five-hour remainder for a Shared account to be healthy. |
| `weeklyPaceGuardThresholdPercent` | `20` | Hold auto-boop below this weekly remainder when at least three days remain. `0` disables it. |
| `staggeredBoopMinutes` | `0` | Space Personal-account boops within a provider. `0` disables it. |
| `recommendationQuotaThresholdPercent` | `5` | Exclude recommendation and Auto-Switch candidates at or below this effective remainder. |
| `urgentResetMinutes` | `45` | Five-hour reset threshold for the urgent ranking tier. |
| `urgentMinRemainingPercent` | `15` | Minimum effective remainder for the urgent ranking tier. |
| `weeklyUrgentHours` | `24` | Weekly reset threshold for the urgent ranking tier. |
| `weeklyUrgentMinRemainingPercent` | `25` | Minimum weekly remainder for the weekly urgent tier. |
| `weeklyLowThresholdPercent` | `10` | Weekly remainder threshold for low-quota ranking demotion. |
| `autoSwitchEnabled` | `false` | Opt-in automatic account selection. |
| `autoSwitchThresholdPercent` | `95` | Five-hour or weekly used percentage that triggers Auto-Switch. |
| `boopPrompt` | `ok` | Minimal prompt sent to start a five-hour window. |
| `providerModels` | `{}` | JSON map of provider ids to Orca built-in model ids. |
| `providerCustomArgs` | `{}` | JSON map of provider ids to optional custom CLI arguments. |
| `silentNotifications` | `false` | Show one summary notification per batch or switch when false. |

## Development

```sh
npm ci
npm run build
npm test
npx tsc --noEmit
npx biome check .
orca plugin validate .
```

`dist/` is the built plugin bundle and ships with the release commit. The worker and CLI use Node built-ins at runtime. The test command compiles tests into the ignored `.test-build/` folder and runs Node's built-in test runner.

## License

MIT. See [LICENSE](LICENSE).