<div align="center">

<img src="asset/banner.png" alt="Bloopie banner" width="100%" />

# Bloopie

**Auto-prime idle 5-hour AI usage timers, factor weekly limits, monitor active accounts across providers, and switch accounts natively in Orca.**

`v1.4.2` · `Orca >=1.4.274` · `Node >=20` · `MIT License`

[Features](#features) · [Previews](#previews) · [How It Works](#how-it-works) · [Installation](#installation) · [Commands](#commands) · [Settings](#settings) · [Development](#development)

</div>

Bloopie keeps your **Claude**, **Codex**, and **Antigravity** quotas visible right inside Orca's sidebar and status bar. It tracks rolling 5-hour and weekly limits, wakes idle 5-hour windows with a single lightweight ping, ranks your accounts to surface the best usable window, and switches accounts through Orca's native controls.

## Features

- **Orca King Ranking** — Scores every account by effective remaining quota (`min(5h, weekly)`), reset urgency, provider health, and account strategy so you always know which account to use next.
- **Rolling 5-Hour & Weekly Timers** — Live countdowns for both 5-hour and weekly reset windows. Fresh reads update timers automatically, while stale readings stay display-only until Orca reads the account again.
- **Auto-Boop with Safety Guards** — Primes idle 5-hour windows with a minimal one-token `ok` ping only when active hours, cooldown, weekly pace guard, and minimum quota checks pass.
- **`All` Tab Overview (Drone View)** — Displays a compact card per provider showing only the currently active account (`Swimming Now`), its 5-hour and weekly quota, Orca King readiness (`Riding Orca King` / `Better King`), ready/sleepy counts, and `Next Dive #2` backup.
- **Per-Provider Account Explorer** — Click any provider tab (`Claude`, `Codex`, `Antigravity`) to inspect its Hero Card and all accounts in that provider with search, status filters (`Sleepy`, `Urgent Reset`, `Shared`, `Weekly Low`, `Active`, `Needs Check`, `Running Dry`), grouping (`Provider`, `Tier`, `Owner`), and sorting (`Priority`, `5h Reset`, `Weekly`, `Effective`).
- **Native Account Switching** — Switch to the top recommended account manually or via opt-in Auto-Switch using Orca's native account controls, followed by an immediate quota refresh.
- **Optional OS Scheduler** — Sync background boops with **Windows Task Scheduler**, **macOS `launchd`**, or **Linux `cron`** (disabled by default) so timers stay primed even when Orca is closed.

## Previews

<table>
  <tr>
    <td align="center" valign="top" width="50%">
      <strong><code>All</code> View — Dark Theme</strong><br /><br />
      <img src="previews/dark.png" alt="Bloopie All view dark theme" width="280" />
    </td>
    <td align="center" valign="top" width="50%">
      <strong><code>All</code> View — Light Theme</strong><br /><br />
      <img src="previews/light.png" alt="Bloopie All view light theme" width="280" />
    </td>
  </tr>
  <tr>
    <td align="center" valign="top" width="50%">
      <strong>Provider Detail — Dark Theme</strong><br /><br />
      <img src="previews/providers.png" alt="Bloopie provider detail dark theme" width="280" />
    </td>
    <td align="center" valign="top" width="50%">
      <strong>Provider Detail — Light Theme</strong><br /><br />
      <img src="previews/providers-light.png" alt="Bloopie provider detail light theme" width="280" />
    </td>
  </tr>
</table>

## How It Works

<table>
  <tr>
    <td align="center" width="50%">
      <img src="asset/swimming-now.png" alt="Swimming Now mascot" width="112" /><br />
      <strong>Swimming Now</strong>
      <p>Marks the account currently active in Orca. Switching accounts delegates to Orca's native account selection and immediately refreshes that account's quota.</p>
    </td>
    <td align="center" width="50%">
      <img src="asset/sleepy-orca.png" alt="Sleepy Orca mascot" width="112" /><br />
      <strong>Sleepy Orca</strong>
      <p>Marks an unused 5-hour window. Once the account passes safety checks, a single-token <code>ok</code> ping starts the rolling 5-hour reset timer early.</p>
    </td>
  </tr>
</table>

### Safety & Privacy

- **Active-CLI-only Antigravity reads** — Antigravity refreshes only the verified active CLI account.
- **No credential extraction** — Bloopie never rotates vault identities in the background or extracts credentials from provider storage.
- **Conservative defaults** — Auto-Boop is enabled by default with built-in cooldown and weekly guards; **Auto-Switch** and **OS Scheduling** are strictly opt-in (disabled by default).

## Installation

> **Requirements:** Orca `>= 1.4.274` (and Node.js `>= 20` for local development).

### From Orca Plugin Catalog

Once listed in the catalog, install directly from **Settings → Plugins** in Orca. The package uses manifest ID `boop` and installs under `alifadwitiyap.boop`.

### Local Development

Clone the repository, build the bundle, and load it with the Orca CLI:

```sh
git clone https://github.com/alifadwitiyap/bloopie.git
cd bloopie
npm ci
npm run build
orca plugin validate .
orca plugin dev load .
orca plugin open alifadwitiyap.boop --panel boop
```

On Linux, Boop resolves the Orca IDE CLI independently of the GNOME screen reader and uses the actual Orca data directory. On Windows it supports native provider executables and the npm-installed Codex/Claude launchers. Linux background scheduling requires a working `cron` service and Windows scheduling uses Task Scheduler. Install Node.js if you enable background scheduling from the Electron desktop app.

After upgrading on Windows or Linux, restart the desktop worker and run **Bloopie: Sync OS Scheduler** once for each installation that uses background scheduling. Resync after changing the state directory, Orca paths, or executable search path so the scheduled runner picks up the new configuration. Existing jobs keep their previous behavior until resynced. On Linux, the resynced job uses a per-minute trigger and polls at the configured interval across hour boundaries.

Keep the state directory on a filesystem that supports atomic renames and hard links, such as NTFS or ext4. When replacing an older installation, let any running boop finish before restarting the worker. The new runner honors live legacy lock owners and gives incomplete legacy locks one minute to finish publishing.

## Commands

All commands are available from Orca's Command Palette, and clicking the **Bloopie** status bar item opens the panel directly.

| Command ID | Title | Description |
| --- | --- | --- |
| `boop.open` | **Bloopie: Open Panel** | Opens the Bloopie sidebar panel. |
| `boop.boopAll` | **Bloopie: Boop All Idle Accounts** | Sends a lightweight ping to all eligible idle accounts. |
| `boop.switchRecommended` | **Bloopie: Switch to Top Recommended Account** | Switches Orca to the highest-ranked Orca King account. |
| `boop.refresh` | **Bloopie: Refresh Quotas** | Re-reads quota snapshots across configured providers. |
| `boop.toggleAuto` | **Bloopie: Toggle Auto-Boop** | Quickly enables or pauses background Auto-Boop. |
| `boop.syncOsSchedule` | **Bloopie: Sync OS Scheduler** | Syncs the opt-in background schedule with your OS scheduler. |

## Settings

All settings mirror the schema declared in [`orca-plugin.json`](orca-plugin.json).

### Auto-Boop & Scheduling

| Setting | Default | Range / Format | Purpose |
| --- | --- | --- | --- |
| `autoBoopEnabled` | `true` | `boolean` | Master toggle for background Auto-Boop. |
| `pollIntervalMinutes` | `10` | `2–60` | Fallback polling interval in minutes. |
| `postResetBufferMinutes` | `2` | `0–1440` | Delay after `resetsAt` before triggering a dynamic boop. |
| `cooldownMinutes` | `15` | `1–1440` | Per-account anti-double-boop cooldown in minutes. |
| `activeHoursStart` | `"00:00"` | `HH:MM` | Start of the allowed daily Auto-Boop window. |
| `activeHoursEnd` | `"23:59"` | `HH:MM` | End of the allowed daily Auto-Boop window. |
| `staggeredBoopMinutes` | `0` | `0–180` | Spacing between Personal-account boops within a provider (`0` disables). |

### Quota Guards & Pacing

| Setting | Default | Range | Purpose |
| --- | --- | --- | --- |
| `autoBoopMinWeeklyPercent` | `5` | `0–100` | Skip Auto-Boop at or below this weekly remainder when reset is >24h away. |
| `sharedMinRemainingPercent` | `15` | `1–50` | Minimum 5-hour remainder for a Shared account to be considered healthy. |
| `weeklyPaceGuardThresholdPercent` | `20` | `0–50` | Hold Auto-Boop below this weekly remainder when ≥3 days remain (`0` disables). |

### Orca King Ranking Thresholds

| Setting | Default | Range | Purpose |
| --- | --- | --- | --- |
| `recommendationQuotaThresholdPercent` | `5` | `0–100` | Exclude recommendation and Auto-Switch candidates at or below this effective remainder. |
| `urgentResetMinutes` | `45` | `1–1440` | 5-hour reset countdown threshold for the urgent ranking tier. |
| `urgentMinRemainingPercent` | `15` | `0–100` | Minimum effective remainder required for the 5-hour urgent tier. |
| `weeklyUrgentHours` | `24` | `1–1440` | Weekly reset countdown threshold for the weekly urgent tier. |
| `weeklyUrgentMinRemainingPercent` | `25` | `0–100` | Minimum weekly remainder required for the weekly urgent tier. |
| `weeklyLowThresholdPercent` | `10` | `0–100` | Weekly remainder threshold that demotes an account for low quota. |

### Auto-Switch, Providers & Notifications

| Setting | Default | Format | Purpose |
| --- | --- | --- | --- |
| `autoSwitchEnabled` | `false` | `boolean` | Opt-in automatic account selection when quota runs low. |
| `autoSwitchThresholdPercent` | `95` | `0–100` | 5-hour or weekly used percentage that triggers Auto-Switch. |
| `boopPrompt` | `"ok"` | `string` | Minimal prompt sent to start an idle 5-hour window. |
| `providerModels` | `"{}"` | JSON object | Map of provider IDs to Orca built-in model IDs. |
| `providerCustomArgs` | `"{}"` | JSON object | Map of provider IDs to optional custom CLI arguments. |
| `silentNotifications` | `false` | `boolean` | When `false`, shows one summary notification per batch or switch. |

## Development

```sh
npm ci
npm run build
npm test
npm run check
orca plugin validate .
```

- **`dist/`** contains the built plugin bundle and ships with the release commit.
- **Zero runtime dependencies** — the worker and CLI rely solely on Node.js built-ins at runtime.
- **Tests** — `npm test` compiles tests into the ignored `.test-build/` directory and runs Node's built-in test runner.
- **Type & lint check** — `npm run check` runs `tsc --noEmit` and `biome check .`.

## License

MIT — see [LICENSE](LICENSE) for details.
