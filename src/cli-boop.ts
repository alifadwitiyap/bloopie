import { readFile } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { isWithinActiveHours } from "./core/guard";
import { applyMetaAndLedger, evaluateAndBoopAccount } from "./core/runner-core";
import {
  appendActivity,
  claimCronPoll,
  getStateDir,
  loadDiskSettings,
  loadDiskState,
  SCHEDULE_ENV_KEYS,
  saveDiskState,
  withDiskLock,
} from "./core/state";
import { detectProviderActive } from "./core/switcher";
import { antigravity } from "./providers/antigravity";
import { claude } from "./providers/claude";
import { codex } from "./providers/codex";
import {
  buildProviderSnapshots,
  isSafeAccountId,
  readProviderQuotaHistory,
  resolveAccountProfileDir,
} from "./providers/orca-accounts";
import type { ProviderAdapter } from "./providers/types";

const ADAPTERS: readonly ProviderAdapter[] = [antigravity, claude, codex];

async function runCliBoop(): Promise<void> {
  const dryRun = process.argv.includes("--dry-run");
  const configArg = process.argv.find((arg) => arg.startsWith("--schedule-config="));
  if (configArg) {
    const environment = JSON.parse(
      await readFile(configArg.slice("--schedule-config=".length), "utf8"),
    );
    for (const key of SCHEDULE_ENV_KEYS) {
      const value = environment?.[key];
      if (
        typeof value !== "string" ||
        value.includes("\0") ||
        ((key === "BLOOPIE_STATE_DIR" || key === "ORCA_USER_DATA_PATH") && !isAbsolute(value))
      ) {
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
    const loadedState = cron ? undefined : await loadDiskState(stateDir);

    if (!settings.autoBoopEnabled) {
      return;
    }
    if (!isWithinActiveHours(now, settings.activeHoursStart, settings.activeHoursEnd)) {
      return;
    }
    if (cron && !(await claimCronPoll(stateDir, now, settings.pollIntervalMinutes))) return;
    const state = loadedState ?? (await loadDiskState(stateDir));

    let booped = 0;
    let failed = 0;

    for (const adapter of ADAPTERS) {
      try {
        if (!(await adapter.isInstalled())) continue;
        const snapshots = await adapter
          .fetchAccounts({ persistQuota: !dryRun })
          .catch(async (error) => {
            if (!adapter.supportsIsolatedProfile()) throw error;
            const accounts = state.isolatedAccounts
              .filter((key) => key.startsWith(`${adapter.id}:`))
              .map((key) => ({ id: key.slice(adapter.id.length + 1) }))
              .filter((a) => isSafeAccountId(a.id));
            if (!accounts.length) throw error;
            // Orca may be closed. Only use unexpired readings for previously verified profiles.
            return buildProviderSnapshots({
              provider: adapter.id,
              listResult: { providers: { [adapter.id]: { accounts } }, rateLimits: {} },
              readings: await readProviderQuotaHistory(adapter.id, stateDir),
              availableModels: [],
              resolveProfileDir: (a) => resolveAccountProfileDir(adapter.id, a.id) ?? undefined,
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
                Date.now(),
              );
            },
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
          now,
        );
      }
    }

    state.lastCheckAt = now;
    if (!dryRun) {
      await saveDiskState(state, stateDir);
    }
    process.stdout.write(`cli-boop: ${booped} booped, ${failed} failed\n`);
  });
}

runCliBoop().catch((err: unknown) => {
  process.stderr.write(`cli-boop fatal: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exitCode = 1;
});
