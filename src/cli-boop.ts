import { boopQuota } from "./core/explore";
import {
  isWithinActiveHours,
  reconcileNeedsCheck,
  recordBoopAttempt,
  shouldBoop,
} from "./core/guard";
import {
  appendActivity,
  getStateDir,
  loadDiskSettings,
  loadDiskState,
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
import { type Account, accountKey } from "./shared/protocol";

const BOOP_TIMEOUT_MS = 60_000;
const ADAPTERS: readonly ProviderAdapter[] = [antigravity, claude, codex];

async function runCliBoop(): Promise<void> {
  const dryRun = process.argv.includes("--dry-run");
  const stateDir = getStateDir();

  await withDiskLock(stateDir, async () => {
    const now = Date.now();
    const settings = await loadDiskSettings(stateDir);
    const state = await loadDiskState(stateDir);

    if (!settings.autoBoopEnabled) {
      return;
    }
    if (!isWithinActiveHours(now, settings.activeHoursStart, settings.activeHoursEnd)) {
      return;
    }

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
        const supportsIsolated = adapter.supportsIsolatedProfile();
        const providerActive = supportsIsolated ? null : await detectProviderActive(adapter.id);

        for (const snap of snapshots) {
          const key = accountKey(snap);
          const meta = state.meta[key] ?? { isShared: false, excludedFromAutoBoop: false };
          const base = boopQuota({ ...snap, ...meta }, settings);
          const reconciled = reconcileNeedsCheck(
            base,
            state.ledger[key],
            now,
            settings.cooldownMinutes,
          );
          if (reconciled) state.ledger[key] = reconciled;
          const account: Account = {
            ...base,
            needsCheck: reconciled?.needsCheck === true,
            ...(reconciled && now - reconciled.lastBoopAt < settings.cooldownMinutes * 60_000
              ? { cooldownUntil: reconciled.lastBoopAt + settings.cooldownMinutes * 60_000 }
              : {}),
          };

          const guard = shouldBoop(account, settings, now, {
            providerActive,
            supportsIsolatedProfile: supportsIsolated,
            record: state.ledger[key],
          });
          if (!guard.eligible) {
            if (
              [
                "read_error",
                "unreadable_quota",
                "weekly_too_low",
                "weekly_exhausted",
                "skipped_active_session",
              ].includes(guard.reason)
            )
              state.activity = appendActivity(
                state.activity,
                `[cli] Skipped ${key}: ${guard.reason}`,
                "warning",
                now,
              );
            continue;
          }
          if (!isWithinActiveHours(Date.now(), settings.activeHoursStart, settings.activeHoursEnd))
            break;

          if (dryRun) {
            process.stdout.write(`[dry-run] would boop ${key}\n`);
            continue;
          }

          const configured = settings.providerModels[account.provider];
          const model =
            configured &&
            configured !== "auto-lightest" &&
            (configured.startsWith("custom:") ||
              account.availableModels.length === 0 ||
              account.availableModels.includes(configured))
              ? configured
              : undefined;

          const result = await adapter.sendBoop(account, {
            prompt: settings.boopPrompt,
            model,
            extraArgs: settings.providerCustomArgs[account.provider],
            timeoutMs: BOOP_TIMEOUT_MS,
          });

          if (result.status === "booped" || result.status === "failed") {
            state.ledger[key] = recordBoopAttempt(guard.cycleKey, Date.now());
            await saveDiskState(state, stateDir);
          }
          if (result.status === "booped") {
            booped++;
            state.activity = appendActivity(state.activity, `[cli] Booped ${key}`, "info", now);
          } else if (result.status === "failed") {
            failed++;
            state.activity = appendActivity(
              state.activity,
              `[cli] Boop failed for ${key}: ${result.reason ?? "unknown error"}`,
              "error",
              now,
            );
          }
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
