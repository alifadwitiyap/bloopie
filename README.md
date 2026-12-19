# Orca Boop

Orca Boop shows five-hour and weekly quotas, ranks accounts by usable quota and reset time, and can send one short prompt to start an idle window. It runs as a trusted Orca worker. The sidebar is a bundled Preact app.

## Load locally

Use a local Orca installation with `orca account list --json`, `orca account select`, `orca agent list` and `orca agent models` available on PATH. Development was checked on Orca 1.4.313. The manifest targets 1.4.248 or newer. Use Node.js 20 or newer for builds and scheduled tasks.

From the folder containing `orca-plugin.json` and the built `dist/` directory, run

```sh
orca plugin validate .
orca plugin dev load .
```

If Orca returns `approval_required`, review the grants and run the approval command it prints with the current fingerprint. Then open the sidebar

```sh
orca plugin open local.orca-boop --panel orca-boop
```

Approval allows this worker to run code with your OS account's access. It can read workspaces and agent status, write its own storage and settings, and show notifications. Subsequent edits in an approved dev folder can run automatically. **Auto-Boop starts enabled** and can spend provider quota immediately. Auto-Switch and OS scheduling start off. Use the header toggle to pause automatic boops.

## Use

- The bars show remaining quota. Effective remaining is the smaller of the available five-hour and weekly percentages. The recommendation follows provider and model filters. Search, status filters and sort order affect the list.
- Use the Shared button to prioritize a shared account. The pencil opens notes, exclusion and Force Boop. Force bypasses quota and cooldown guards. It still requires a safe profile or a confirmed idle provider.
- Switch Now changes the account for new Orca launches. Auto-Switch requires an active account and either 95% usage on a window or an idle provider with a strictly better tier. The threshold is configurable.
- Settings offers Orca's model catalog, a custom model override and extra CLI arguments. Native Orca settings store the provider maps as JSON strings, for example `{"codex":"mini"}` and `{"claude":["--max-turns","1"]}`. Explicit overrides use a `custom:` prefix in storage. Do not enter credentials in prompts or arguments.
- Sync OS Schedule installs a per-user task. Save timing changes before syncing again. Windows supports optional wake timers. The scheduled environment needs Node and the provider CLIs on PATH. Remove the task in Settings before moving the plugin or running `orca plugin dev unload .`.

## Quota and profile boundaries

Refresh Quotas reads Codex usage from verified isolated profiles and Antigravity usage from its verified active CLI account. Claude Code uses account-attributed usage from Orca. The worker combines these readings with per-account snapshots and Orca's optional local `orca-usage-readings.json` history. Quota refresh keeps Orca's current account and model selected.

The visible panel targets hourly weekly updates for accounts with direct reads and checks again after reported resets. While a historical weekly window is open, its quota row shows the reset countdown and the last read age. Historical percentages are for display. Missing, expired or stale five-hour readings disable automatic boops. The runner requires usable readings and a verified isolated profile to service accounts while Orca is closed.

Codex and Claude use the managed account directory as `CODEX_HOME` or `CLAUDE_CONFIG_DIR`. Antigravity on the tested host stores identities in a vault. The plugin does not extract credentials or rotate accounts to prime them. Only the active Antigravity account can be primed after checking session status. Use Switch Now first for another account. Non-isolated accounts are skipped when session status is unavailable.

The runner shares settings, metadata, a per-account attempt ledger and the latest 20 events with the worker. Files live in `%LOCALAPPDATA%/orca-boop` on Windows, `~/Library/Application Support/orca-boop` on macOS or `$XDG_STATE_HOME/orca-boop` on Linux (default `~/.local/state/orca-boop`). After the worker has initialized settings, `node dist/cli-boop.mjs --dry-run` checks eligibility without sending prompts or changing the ledger.

## Develop

```sh
npm ci
orca plugin types .
npm run build
npm test
npx tsc --noEmit
npx biome check .
orca plugin validate .
```

The build bundles TypeScript with esbuild and compiles Tailwind CSS v4. Ship `orca-plugin.json` and `dist/` together. The worker and runner import only Node built-ins. The test script compiles the TypeScript tests into a temporary ignored folder and runs Node's built-in test runner. See [the scenario matrix](tests/EDGE_CASES.md) for coverage targets.

Orca reserves IDs starting with `orca-` for official catalog distribution. The requested ID works for local development. Choose an unreserved ID and update the panel-opening command before a community release.
