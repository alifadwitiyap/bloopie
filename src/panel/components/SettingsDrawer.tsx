import { AlertTriangle, CalendarClock, Check, Info, Trash, X } from "lucide-preact";
import type { ComponentChildren } from "preact";
import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import { computeRolloverPlan, resolveProviderStrategy } from "../../core/rollover";
import type { Account } from "../../shared/protocol";
import { type BloopStrategyMode, parseSettings, type Settings } from "../../shared/settings";
import { providerDisplayName } from "../format";

interface SettingsDrawerProps {
  error: string | null;
  settings: Settings;
  accounts: Account[];
  modelsMap: Record<string, string[]>;
  osScheduled: boolean;
  busyAction: string | null;
  doneAction: string | null;
  focusSection?: "strategic" | null;
  onClose: () => void;
  onSaveSettings: (patch: Partial<Settings>) => Promise<void>;
  onSchedule: (enabled: boolean, wake?: boolean) => Promise<void>;
}

export function validateManualGapInput(
  raw: string,
): { ok: true; value?: number } | { ok: false; error: string } {
  const trimmed = raw.trim();
  if (!trimmed) return { ok: true };
  if (!/^\d+$/.test(trimmed)) {
    return { ok: false, error: "Enter a whole number between 1 and 180." };
  }
  const value = Number.parseInt(trimmed, 10);
  if (value < 1 || value > 180) {
    return { ok: false, error: "Manual gap must be between 1 and 180 minutes." };
  }
  return { ok: true, value };
}

export function formatStrategicPreview(
  provider: string,
  accounts: Account[],
  settings: Settings,
  now: number,
): { mode: BloopStrategyMode; gapMinutes: number; eligibleCount: number; label: string } {
  const strategy = resolveProviderStrategy(provider, settings);
  const plan = computeRolloverPlan(provider, accounts, settings, {}, now);
  if (plan.mode !== "rollover") {
    return {
      mode: "instant",
      gapMinutes: 0,
      eligibleCount: plan.eligibleCount,
      label: "Boops idle Personal accounts immediately.",
    };
  }
  if (plan.eligibleCount <= 1) {
    return {
      mode: "rollover",
      gapMinutes: 0,
      eligibleCount: plan.eligibleCount,
      label: "Needs 2+ Personal accounts",
    };
  }
  const prefix = strategy.manualGapMinutes !== undefined ? "Manual" : "Auto";
  const tilde = strategy.manualGapMinutes !== undefined ? "" : "~";
  return {
    mode: "rollover",
    gapMinutes: plan.gapMinutes,
    eligibleCount: plan.eligibleCount,
    label: `${prefix} · ${tilde}${plan.gapMinutes}m gap (${plan.eligibleCount} accounts)`,
  };
}

const PROVIDER_ID_RE = /^[a-z][a-z0-9-]*$/;
const EFFECTIVE_QUOTA_HELP =
  "Kuota efektif adalah sisa terendah dari kuota 5 jam dan mingguan yang terbaca.";

type NumericSettingKey =
  | "pollIntervalMinutes"
  | "postResetBufferMinutes"
  | "cooldownMinutes"
  | "autoBoopMinWeeklyPercent"
  | "recommendationQuotaThresholdPercent"
  | "urgentResetMinutes"
  | "urgentMinRemainingPercent"
  | "weeklyUrgentHours"
  | "weeklyUrgentMinRemainingPercent"
  | "weeklyLowThresholdPercent"
  | "autoSwitchThresholdPercent";

function splitArgs(raw: string): string[] {
  const result: string[] = [];
  let current = "";
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (ch === "\0") continue;
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (current.length > 0) {
        result.push(current);
        current = "";
      }
      continue;
    }
    current += ch;
  }
  if (current.length > 0) result.push(current);
  return result;
}

function formatArgs(args: string[] | undefined): string {
  if (!args || args.length === 0) return "";
  return args.map((item) => (/\s/.test(item) ? `"${item}"` : item)).join(" ");
}

function toArgsRecord(argsMap: Record<string, string[]>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [id, args] of Object.entries(argsMap)) {
    out[id] = formatArgs(args);
  }
  return out;
}

function RankingInfo({
  id,
  label,
  children,
}: {
  id: string;
  label: string;
  children: ComponentChildren;
}) {
  return (
    <>
      <button
        type="button"
        popovertarget={id}
        aria-label={label}
        aria-describedby={id}
        class="boop-press inline-flex size-[24px] shrink-0 items-center justify-center rounded-[6px] text-ink-muted hover:bg-surface-muted hover:text-ink"
      >
        <Info size={14} aria-hidden="true" />
      </button>
      <div
        id={id}
        popover="auto"
        role="tooltip"
        class="w-[min(15rem,calc(100vw-4rem))] space-y-1.5 rounded-[10px] border border-line bg-surface-card p-2.5 text-[12px] leading-snug text-ink shadow-lg [position-area:bottom_span-left] [position-try-fallbacks:flip-block]"
      >
        {children}
      </div>
    </>
  );
}

export function SettingsDrawer({
  error,
  settings,
  accounts,
  modelsMap,
  osScheduled,
  busyAction,
  doneAction,
  focusSection = null,
  onClose,
  onSaveSettings,
  onSchedule,
}: SettingsDrawerProps) {
  const [draft, setDraft] = useState<Settings>(settings);
  const [argsText, setArgsText] = useState<Record<string, string>>(() =>
    toArgsRecord(settings.providerCustomArgs),
  );
  const [manualGapText, setManualGapText] = useState<Record<string, string>>(() => {
    const initial: Record<string, string> = {};
    for (const [id, strategy] of Object.entries(settings.providerStrategies)) {
      if (strategy.manualGapMinutes !== undefined) {
        initial[id] = String(strategy.manualGapMinutes);
      }
    }
    return initial;
  });
  const [wakeToRun, setWakeToRun] = useState(false);
  const [validationError, setValidationError] = useState<string | null>(null);

  const dialog = useRef<HTMLDialogElement>(null);
  const strategicSectionRef = useRef<HTMLElement>(null);
  useEffect(() => {
    const node = dialog.current;
    node?.showModal();
    if (focusSection === "strategic") {
      strategicSectionRef.current?.scrollIntoView({ block: "start" });
      strategicSectionRef.current?.focus({ preventScroll: true });
    }
    return () => node?.close();
  }, [focusSection]);
  const providers = useMemo(() => {
    const set = new Set<string>(["antigravity", "claude", "codex"]);
    for (const acc of accounts) set.add(acc.provider);
    for (const id of Object.keys(modelsMap)) set.add(id);
    for (const id of Object.keys(draft.providerModels)) set.add(id);
    for (const id of Object.keys(draft.providerStrategies)) set.add(id);
    for (const id of Object.keys(draft.providerCustomArgs)) set.add(id);
    for (const id of Object.keys(argsText)) set.add(id);

    return Array.from(set).sort((a, b) => a.localeCompare(b));
  }, [
    accounts,
    modelsMap,
    draft.providerModels,
    draft.providerStrategies,
    draft.providerCustomArgs,
    argsText,
  ]);

  const isSaving = busyAction === "settings";
  const justSaved = doneAction === "settings";
  const isScheduling = busyAction === "schedule";

  const updateNumber = (key: NumericSettingKey, raw: string) => {
    const parsed = Number.parseInt(raw, 10);
    setDraft((prev) => ({
      ...prev,
      [key]: Number.isNaN(parsed) ? 0 : parsed,
    }));
  };

  const setProviderModel = (provider: string, model: string) => {
    setDraft((prev) => {
      const nextModels = { ...prev.providerModels };
      const trimmed = model.trim();
      if (!trimmed || trimmed === "auto-lightest") {
        delete nextModels[provider];
      } else {
        nextModels[provider] = trimmed;
      }
      return { ...prev, providerModels: nextModels };
    });
  };

  const setProviderStrategyMode = (provider: string, mode: BloopStrategyMode) => {
    const existing = resolveProviderStrategy(provider, draft);
    setDraft((prev) => {
      const nextStrategies = { ...prev.providerStrategies };
      if (mode === "instant") {
        nextStrategies[provider] = { mode: "instant" };
      } else {
        const rawGap = manualGapText[provider] ?? "";
        const parsed = validateManualGapInput(rawGap);
        const manualGapMinutes = parsed.ok
          ? (parsed.value ??
            (existing.manualGapMinutes !== undefined ? existing.manualGapMinutes : undefined))
          : undefined;
        nextStrategies[provider] =
          manualGapMinutes === undefined
            ? { mode: "rollover" }
            : { mode: "rollover", manualGapMinutes };
      }
      return { ...prev, providerStrategies: nextStrategies };
    });
    if (
      mode === "rollover" &&
      manualGapText[provider] === undefined &&
      existing.manualGapMinutes !== undefined
    ) {
      setManualGapText((prev) => ({ ...prev, [provider]: String(existing.manualGapMinutes) }));
    }
    setValidationError(null);
  };

  const setProviderManualGap = (provider: string, raw: string) => {
    setManualGapText((prev) => ({ ...prev, [provider]: raw }));
    const parsed = validateManualGapInput(raw);
    setDraft((prev) => {
      const nextStrategies = { ...prev.providerStrategies };
      if (parsed.ok) {
        nextStrategies[provider] =
          parsed.value === undefined
            ? { mode: "rollover" }
            : { mode: "rollover", manualGapMinutes: parsed.value };
      }
      return { ...prev, providerStrategies: nextStrategies };
    });
    if (parsed.ok) setValidationError(null);
  };

  const validateAndSave = async () => {
    const interval = draft.antigravityStealthRefreshIntervalMinutes;
    if (!Number.isInteger(interval) || interval < 10 || interval > 120) {
      setValidationError(
        "Enter a whole number between 10 and 120 for the Antigravity refresh interval.",
      );
      return;
    }
    const nextProviderStrategies: Settings["providerStrategies"] = {};
    for (const provider of providers) {
      const hasExplicit = Object.hasOwn(draft.providerStrategies, provider);
      const strategy = resolveProviderStrategy(provider, draft);
      if (!hasExplicit && strategy.mode === "instant") continue;
      if (strategy.mode === "instant") {
        nextProviderStrategies[provider] = { mode: "instant" };
        continue;
      }
      const rawGap =
        manualGapText[provider] ??
        (strategy.manualGapMinutes !== undefined ? String(strategy.manualGapMinutes) : "");
      const parsedGap = validateManualGapInput(rawGap);
      if (!parsedGap.ok) {
        setValidationError(`${providerDisplayName(provider)}: ${parsedGap.error}`);
        return;
      }
      nextProviderStrategies[provider] =
        parsedGap.value === undefined
          ? { mode: "rollover" }
          : { mode: "rollover", manualGapMinutes: parsedGap.value };
    }

    const candidate: Settings = {
      ...draft,
      providerStrategies: nextProviderStrategies,
    };
    try {
      parseSettings(candidate);
    } catch (err) {
      setValidationError(err instanceof Error ? err.message : "Check the settings");
      return;
    }
    const nextProviderModels: Record<string, string> = {};
    for (const [id, model] of Object.entries(candidate.providerModels)) {
      const cleanId = id.trim().toLowerCase();
      const cleanModel = model.trim();
      if (!cleanModel || cleanModel === "auto-lightest") continue;
      if (!PROVIDER_ID_RE.test(cleanId)) {
        setValidationError(`Invalid provider ID: ${id}`);
        return;
      }
      nextProviderModels[cleanId] = cleanModel;
    }

    const nextCustomArgs: Record<string, string[]> = {};
    for (const [id, raw] of Object.entries(argsText)) {
      const cleanId = id.trim().toLowerCase();
      const tokens = splitArgs(raw);
      if (tokens.length === 0) continue;
      if (!PROVIDER_ID_RE.test(cleanId)) {
        setValidationError(`Invalid provider ID: ${id}`);
        return;
      }
      nextCustomArgs[cleanId] = tokens;
    }

    setValidationError(null);
    await onSaveSettings({
      ...candidate,
      boopPrompt: candidate.boopPrompt.trim(),
      providerModels: nextProviderModels,
      providerCustomArgs: nextCustomArgs,
      providerStrategies: nextProviderStrategies,
    });
  };

  return (
    <dialog
      ref={dialog}
      onCancel={onClose}
      aria-label="Bloopie settings"
      class="fixed inset-0 z-30 m-0 flex h-full w-full max-h-none max-w-none flex-col border-0 bg-surface p-0 text-ink boop-drawer-enter"
    >
      <header class="flex shrink-0 items-center justify-between gap-2 border-b border-line bg-surface-card px-3.5 py-3">
        <div class="min-w-0">
          <h2 class="text-[16px] font-semibold leading-tight text-ink">Settings</h2>
          <p class="text-[12px] text-ink-muted">Mirrored with Orca plugin settings</p>
        </div>
        <button
          type="button"
          aria-label="Close settings"
          onClick={onClose}
          class="boop-press inline-flex size-[32px] shrink-0 items-center justify-center rounded-[10px] border border-line bg-surface-muted text-ink-muted hover:text-ink"
        >
          <X size={16} aria-hidden="true" />
        </button>
      </header>

      <div class="boop-scroll min-h-0 flex-1 space-y-3 overflow-y-auto p-3.5">
        <section class="space-y-2.5 rounded-[16px] border border-line bg-surface-card p-3.5">
          <h3 class="text-[13px] font-semibold text-ink">Auto-Boop &amp; Timing</h3>

          <label class="flex items-center justify-between gap-2 text-[12px] text-ink">
            <span>Enable background auto-boop</span>
            <input
              type="checkbox"
              checked={draft.autoBoopEnabled}
              onChange={(e) =>
                setDraft((prev) => ({
                  ...prev,
                  autoBoopEnabled: (e.currentTarget as HTMLInputElement).checked,
                }))
              }
              class="size-4 shrink-0 accent-brand"
            />
          </label>

          <div class="space-y-2.5 border-t border-line pt-2.5">
            <label class="flex items-center justify-between gap-2 text-[12px] text-ink">
              <span>Antigravity Stealth Auto-Refresh</span>
              <input
                type="checkbox"
                checked={draft.antigravityStealthRefreshEnabled}
                onChange={(e) =>
                  setDraft((prev) => ({
                    ...prev,
                    antigravityStealthRefreshEnabled: e.currentTarget.checked,
                  }))
                }
                class="size-4 shrink-0 accent-brand"
              />
            </label>
            <div>
              <label
                htmlFor="set-stealth-interval"
                class="mb-1 block text-[12px] font-medium text-ink-muted"
              >
                Antigravity refresh interval (min)
              </label>
              <input
                id="set-stealth-interval"
                aria-describedby="stealth-hint"
                type="number"
                min={10}
                max={120}
                step={1}
                value={draft.antigravityStealthRefreshIntervalMinutes || ""}
                onInput={(e) => {
                  const interval = Number(e.currentTarget.value);
                  setDraft((prev) => ({
                    ...prev,
                    antigravityStealthRefreshIntervalMinutes: interval,
                  }));
                }}
                class="tabular-nums w-full rounded-[10px] border border-line bg-surface px-2.5 py-1.5 text-[12px] text-ink"
              />
            </div>
          </div>
          <p id="stealth-hint" class="text-[11px] text-ink-muted">
            10–120 min (default 20). Refreshes vary during active hours to reduce rate limits.
          </p>

          <div class="grid grid-cols-2 gap-2.5">
            <div class="min-w-0">
              <label htmlFor="set-poll" class="mb-1 block text-[12px] font-medium text-ink-muted">
                Poll interval (min)
              </label>
              <input
                id="set-poll"
                type="number"
                min={2}
                max={60}
                value={draft.pollIntervalMinutes}
                onInput={(e) =>
                  updateNumber("pollIntervalMinutes", (e.currentTarget as HTMLInputElement).value)
                }
                class="tabular-nums w-full rounded-[10px] border border-line bg-surface px-2.5 py-1.5 text-[12px] text-ink"
              />
            </div>

            <div class="min-w-0">
              <label htmlFor="set-buffer" class="mb-1 block text-[12px] font-medium text-ink-muted">
                Post-reset buffer (m)
              </label>
              <input
                id="set-buffer"
                type="number"
                min={0}
                max={1440}
                value={draft.postResetBufferMinutes}
                onInput={(e) =>
                  updateNumber(
                    "postResetBufferMinutes",
                    (e.currentTarget as HTMLInputElement).value,
                  )
                }
                class="tabular-nums w-full rounded-[10px] border border-line bg-surface px-2.5 py-1.5 text-[12px] text-ink"
              />
            </div>

            <div class="min-w-0">
              <label
                htmlFor="set-cooldown"
                class="mb-1 block text-[12px] font-medium text-ink-muted"
              >
                Cooldown (min)
              </label>
              <input
                id="set-cooldown"
                type="number"
                min={1}
                max={1440}
                value={draft.cooldownMinutes}
                onInput={(e) =>
                  updateNumber("cooldownMinutes", (e.currentTarget as HTMLInputElement).value)
                }
                class="tabular-nums w-full rounded-[10px] border border-line bg-surface px-2.5 py-1.5 text-[12px] text-ink"
              />
            </div>

            <div class="min-w-0">
              <label htmlFor="set-min-wk" class="mb-1 block text-[12px] font-medium text-ink-muted">
                Min weekly guard (%)
              </label>
              <input
                id="set-min-wk"
                type="number"
                min={0}
                max={100}
                value={draft.autoBoopMinWeeklyPercent}
                onInput={(e) =>
                  updateNumber(
                    "autoBoopMinWeeklyPercent",
                    (e.currentTarget as HTMLInputElement).value,
                  )
                }
                class="tabular-nums w-full rounded-[10px] border border-line bg-surface px-2.5 py-1.5 text-[12px] text-ink"
              />
            </div>

            <div class="min-w-0">
              <label
                htmlFor="set-hours-start"
                class="mb-1 block text-[12px] font-medium text-ink-muted"
              >
                Active hours start
              </label>
              <input
                id="set-hours-start"
                type="time"
                value={draft.activeHoursStart}
                onInput={(e) =>
                  setDraft((prev) => ({
                    ...prev,
                    activeHoursStart: (e.currentTarget as HTMLInputElement).value,
                  }))
                }
                class="tabular-nums w-full rounded-[10px] border border-line bg-surface px-2.5 py-1.5 text-[12px] text-ink"
              />
            </div>

            <div class="min-w-0">
              <label
                htmlFor="set-hours-end"
                class="mb-1 block text-[12px] font-medium text-ink-muted"
              >
                Active hours end
              </label>
              <input
                id="set-hours-end"
                type="time"
                value={draft.activeHoursEnd}
                onInput={(e) =>
                  setDraft((prev) => ({
                    ...prev,
                    activeHoursEnd: (e.currentTarget as HTMLInputElement).value,
                  }))
                }
                class="tabular-nums w-full rounded-[10px] border border-line bg-surface px-2.5 py-1.5 text-[12px] text-ink"
              />
            </div>
          </div>

          <div>
            <label htmlFor="set-prompt" class="mb-1 block text-[12px] font-medium text-ink-muted">
              Boop prompt
            </label>
            <input
              id="set-prompt"
              type="text"
              value={draft.boopPrompt}
              onInput={(e) =>
                setDraft((prev) => ({
                  ...prev,
                  boopPrompt: (e.currentTarget as HTMLInputElement).value,
                }))
              }
              class="w-full rounded-[10px] border border-line bg-surface px-2.5 py-1.5 text-[12px] text-ink"
            />
          </div>
        </section>

        <section
          lang="id"
          class="space-y-3 rounded-[16px] border border-line bg-surface-card p-3.5"
        >
          <h3 class="text-[13px] font-semibold text-ink">Prioritas akun</h3>
          <div class="space-y-1.5">
            <div class="flex items-center justify-between gap-2">
              <label
                htmlFor="set-recommendation-quota"
                class="text-[12px] font-medium text-ink-muted"
              >
                Batas rekomendasi (%)
              </label>
              <RankingInfo id="recommendation-quota-help" label="Info batas rekomendasi">
                <p>
                  Rekomendasi dan Auto-Switch hanya memilih akun dengan kuota efektif di atas batas
                  ini.
                </p>
                <p>{EFFECTIVE_QUOTA_HELP}</p>
              </RankingInfo>
            </div>
            <input
              id="set-recommendation-quota"
              type="number"
              min={0}
              max={100}
              step={1}
              value={draft.recommendationQuotaThresholdPercent}
              aria-describedby="recommendation-quota-help"
              onInput={(e) =>
                updateNumber("recommendationQuotaThresholdPercent", e.currentTarget.value)
              }
              class="tabular-nums w-full rounded-[10px] border border-line bg-surface px-2.5 py-1.5 text-[12px] text-ink"
            />
          </div>
          <fieldset
            aria-labelledby="tier-1a-title"
            class="grid min-w-0 grid-cols-2 gap-x-2.5 gap-y-1.5 border-t border-line pt-3"
          >
            <div class="col-span-2 flex items-center justify-between gap-2">
              <h4 id="tier-1a-title" class="text-[12px] font-semibold text-ink">
                Tier 1A · Reset kuota 5 jam
              </h4>
              <RankingInfo id="tier-1a-help" label="Info Tier 1A">
                <p>
                  Diprioritaskan jika reset kuota 5 jam masih dalam batas menit, sisa efektif
                  mencapai minimum, dan kuota mingguan masih tersedia.
                </p>
                <p>{EFFECTIVE_QUOTA_HELP}</p>
              </RankingInfo>
            </div>
            <div class="min-w-0">
              <label
                htmlFor="set-urgent-min"
                class="mb-1 block text-[12px] font-medium text-ink-muted"
              >
                Reset maks. (mnt)
              </label>
              <input
                id="set-urgent-min"
                type="number"
                min={1}
                max={1440}
                value={draft.urgentResetMinutes}
                aria-describedby="tier-1a-help"
                onInput={(e) =>
                  updateNumber("urgentResetMinutes", (e.currentTarget as HTMLInputElement).value)
                }
                class="tabular-nums w-full rounded-[10px] border border-line bg-surface px-2.5 py-1.5 text-[12px] text-ink"
              />
            </div>

            <div class="min-w-0">
              <label
                htmlFor="set-urgent-pct"
                class="mb-1 block text-[12px] font-medium text-ink-muted"
              >
                Min. efektif (%)
              </label>
              <input
                id="set-urgent-pct"
                type="number"
                min={0}
                max={100}
                value={draft.urgentMinRemainingPercent}
                aria-describedby="tier-1a-help"
                onInput={(e) =>
                  updateNumber(
                    "urgentMinRemainingPercent",
                    (e.currentTarget as HTMLInputElement).value,
                  )
                }
                class="tabular-nums w-full rounded-[10px] border border-line bg-surface px-2.5 py-1.5 text-[12px] text-ink"
              />
            </div>
          </fieldset>

          <fieldset
            aria-labelledby="tier-1b-title"
            class="grid min-w-0 grid-cols-2 gap-x-2.5 gap-y-1.5 border-t border-line pt-3"
          >
            <div class="col-span-2 flex items-center justify-between gap-2">
              <h4 id="tier-1b-title" class="text-[12px] font-semibold text-ink">
                Tier 1B · Reset kuota mingguan
              </h4>
              <RankingInfo id="tier-1b-help" label="Info Tier 1B">
                <p>
                  Diprioritaskan jika reset mingguan masih dalam batas jam dan sisa kuota mingguan
                  mencapai minimum.
                </p>
              </RankingInfo>
            </div>
            <div class="min-w-0">
              <label
                htmlFor="set-wk-urgent-h"
                class="mb-1 block text-[12px] font-medium text-ink-muted"
              >
                Reset maks. (jam)
              </label>
              <input
                id="set-wk-urgent-h"
                type="number"
                min={1}
                max={1440}
                value={draft.weeklyUrgentHours}
                aria-describedby="tier-1b-help"
                onInput={(e) =>
                  updateNumber("weeklyUrgentHours", (e.currentTarget as HTMLInputElement).value)
                }
                class="tabular-nums w-full rounded-[10px] border border-line bg-surface px-2.5 py-1.5 text-[12px] text-ink"
              />
            </div>

            <div class="min-w-0">
              <label
                htmlFor="set-wk-urgent-pct"
                class="mb-1 block text-[12px] font-medium text-ink-muted"
              >
                Min. mingguan (%)
              </label>
              <input
                id="set-wk-urgent-pct"
                type="number"
                min={0}
                max={100}
                value={draft.weeklyUrgentMinRemainingPercent}
                aria-describedby="tier-1b-help"
                onInput={(e) =>
                  updateNumber(
                    "weeklyUrgentMinRemainingPercent",
                    (e.currentTarget as HTMLInputElement).value,
                  )
                }
                class="tabular-nums w-full rounded-[10px] border border-line bg-surface px-2.5 py-1.5 text-[12px] text-ink"
              />
            </div>
          </fieldset>

          <fieldset
            aria-labelledby="tier-3b-title"
            class="min-w-0 space-y-1.5 border-t border-line pt-3"
          >
            <div class="flex items-center justify-between gap-2">
              <h4 id="tier-3b-title" class="text-[12px] font-semibold text-ink">
                Tier 3B · Kuota mingguan menipis
              </h4>
              <RankingInfo id="tier-3b-help" label="Info Tier 3B">
                <p>
                  Prioritas turun jika sisa mingguan pada atau di bawah batas ini dan reset lebih
                  dari 24 jam lagi atau belum diketahui.
                </p>
              </RankingInfo>
            </div>
            <div>
              <label htmlFor="set-wk-low" class="mb-1 block text-[12px] font-medium text-ink-muted">
                Batas sisa mingguan (%)
              </label>
              <input
                id="set-wk-low"
                type="number"
                min={0}
                max={100}
                value={draft.weeklyLowThresholdPercent}
                aria-describedby="tier-3b-help"
                onInput={(e) =>
                  updateNumber(
                    "weeklyLowThresholdPercent",
                    (e.currentTarget as HTMLInputElement).value,
                  )
                }
                class="tabular-nums w-full rounded-[10px] border border-line bg-surface px-2.5 py-1.5 text-[12px] text-ink"
              />
            </div>
          </fieldset>
        </section>

        <section class="space-y-2.5 rounded-[16px] border border-line bg-surface-card p-3.5">
          <h3 class="text-[13px] font-semibold text-ink">Auto-Switch &amp; Notifications</h3>

          <label class="flex items-center justify-between gap-2 text-[12px] text-ink">
            <span>Opt-in auto-switch active account</span>
            <input
              type="checkbox"
              checked={draft.autoSwitchEnabled}
              onChange={(e) =>
                setDraft((prev) => ({
                  ...prev,
                  autoSwitchEnabled: (e.currentTarget as HTMLInputElement).checked,
                }))
              }
              class="size-4 shrink-0 accent-brand"
            />
          </label>

          <div>
            <label
              htmlFor="set-autoswitch-pct"
              class="mb-1 block text-[12px] font-medium text-ink-muted"
            >
              Auto-switch used threshold (%)
            </label>
            <input
              id="set-autoswitch-pct"
              type="number"
              min={0}
              max={100}
              value={draft.autoSwitchThresholdPercent}
              onInput={(e) =>
                updateNumber(
                  "autoSwitchThresholdPercent",
                  (e.currentTarget as HTMLInputElement).value,
                )
              }
              class="tabular-nums w-full rounded-[10px] border border-line bg-surface px-2.5 py-1.5 text-[12px] text-ink"
            />
          </div>

          <label class="flex items-center justify-between gap-2 text-[12px] text-ink">
            <span>Silent notifications (errors only)</span>
            <input
              type="checkbox"
              checked={draft.silentNotifications}
              onChange={(e) =>
                setDraft((prev) => ({
                  ...prev,
                  silentNotifications: (e.currentTarget as HTMLInputElement).checked,
                }))
              }
              class="size-4 shrink-0 accent-brand"
            />
          </label>
        </section>

        <section
          ref={strategicSectionRef}
          tabIndex={-1}
          aria-labelledby="strategic-bloop-title"
          class="space-y-3 rounded-[16px] border border-line bg-surface-card p-3.5 focus:outline-none"
        >
          <div>
            <h3 id="strategic-bloop-title" class="text-[13px] font-semibold text-ink">
              Strategic Bloop
            </h3>
            <p class="mt-0.5 text-[12px] text-ink-muted">
              Choose Instant for parallel cycles or Rollover to space Personal accounts across the
              5-hour window. Shared accounts always boop immediately.
            </p>
          </div>

          <div class="divide-y divide-line/70">
            {providers.map((provider, index) => {
              const effective = resolveProviderStrategy(provider, draft);
              const rawGap =
                manualGapText[provider] ??
                (effective.manualGapMinutes !== undefined
                  ? String(effective.manualGapMinutes)
                  : "");
              const gapValidation =
                effective.mode === "rollover"
                  ? validateManualGapInput(rawGap)
                  : { ok: true as const };
              const preview = formatStrategicPreview(provider, accounts, draft, Date.now());
              const gapInputId = `strategy-gap-${provider}`;
              const gapErrorId = `strategy-gap-err-${provider}`;
              return (
                <div
                  key={provider}
                  class={`space-y-2 ${index > 0 ? "pt-3" : ""} ${index < providers.length - 1 ? "pb-3" : ""}`}
                >
                  <div class="flex flex-wrap items-center justify-between gap-2">
                    <span class="truncate text-[13px] font-semibold text-ink">
                      {providerDisplayName(provider)}
                    </span>
                    <fieldset
                      aria-label={`Strategic Bloop mode for ${providerDisplayName(provider)}`}
                      class="m-0 inline-flex shrink-0 rounded-[10px] border border-line bg-surface p-0.5"
                    >
                      <button
                        type="button"
                        aria-pressed={effective.mode === "instant"}
                        onClick={() => setProviderStrategyMode(provider, "instant")}
                        class={`boop-press rounded-[8px] px-2.5 py-1 text-[11px] font-semibold ${
                          effective.mode === "instant"
                            ? "bg-brand-soft text-brand"
                            : "text-ink-muted hover:text-ink"
                        }`}
                      >
                        Instant
                      </button>
                      <button
                        type="button"
                        aria-pressed={effective.mode === "rollover"}
                        onClick={() => setProviderStrategyMode(provider, "rollover")}
                        class={`boop-press rounded-[8px] px-2.5 py-1 text-[11px] font-semibold ${
                          effective.mode === "rollover"
                            ? "bg-brand-soft text-brand"
                            : "text-ink-muted hover:text-ink"
                        }`}
                      >
                        Rollover
                      </button>
                    </fieldset>
                  </div>

                  {effective.mode === "rollover" ? (
                    <div class="space-y-1.5 rounded-[10px] bg-surface-muted/60 px-2.5 py-2">
                      <p class="tabular-nums text-[12px] font-medium text-ink">{preview.label}</p>
                      <div class="flex flex-wrap items-center justify-between gap-2">
                        <label htmlFor={gapInputId} class="text-[11px] font-medium text-ink-muted">
                          Manual gap override (min)
                        </label>
                        <input
                          id={gapInputId}
                          type="number"
                          min={1}
                          max={180}
                          step={1}
                          inputMode="numeric"
                          placeholder="Auto"
                          value={rawGap}
                          aria-invalid={!gapValidation.ok}
                          aria-describedby={!gapValidation.ok ? gapErrorId : undefined}
                          onInput={(e) =>
                            setProviderManualGap(
                              provider,
                              (e.currentTarget as HTMLInputElement).value,
                            )
                          }
                          class={`tabular-nums w-[84px] rounded-[8px] border bg-surface px-2 py-1 text-[12px] text-ink placeholder:text-ink-muted/70 ${
                            gapValidation.ok ? "border-line" : "border-danger"
                          }`}
                        />
                      </div>
                      {!gapValidation.ok ? (
                        <p id={gapErrorId} class="text-[11px] text-danger">
                          {gapValidation.error}
                        </p>
                      ) : null}
                    </div>
                  ) : null}
                </div>
              );
            })}
          </div>
        </section>

        <section class="space-y-3 rounded-[16px] border border-line bg-surface-card p-3.5">
          <div>
            <h3 class="text-[13px] font-semibold text-ink">Provider Models &amp; Custom Args</h3>
            <p class="mt-0.5 text-[12px] text-ink-muted">
              Choose an Orca built-in model or enter a custom model ID and CLI flags.
            </p>
          </div>

          <div class="divide-y divide-line/70">
            {providers.map((provider, index) => {
              const catalog = modelsMap[provider] ?? [];
              const currentModel = draft.providerModels[provider] ?? "";
              const isCustomModel =
                currentModel.length > 0 &&
                currentModel !== "auto-lightest" &&
                !catalog.includes(currentModel);
              return (
                <div
                  key={provider}
                  class={`space-y-2 ${index > 0 ? "pt-3" : ""} ${index < providers.length - 1 ? "pb-3" : ""}`}
                >
                  <div class="flex items-center justify-between gap-2">
                    <span class="truncate text-[13px] font-semibold text-ink">
                      {providerDisplayName(provider)}
                    </span>
                    <span class="shrink-0 font-mono text-[11px] text-ink-muted">{provider}</span>
                  </div>

                  <div>
                    <label
                      htmlFor={`model-select-${provider}`}
                      class="mb-1 block text-[12px] text-ink-muted"
                    >
                      Built-in model
                    </label>
                    <select
                      id={`model-select-${provider}`}
                      value={isCustomModel ? "__custom__" : currentModel || "auto-lightest"}
                      onChange={(e) => {
                        const val = (e.currentTarget as HTMLSelectElement).value;
                        if (val === "__custom__") return;
                        setProviderModel(provider, val);
                      }}
                      class="w-full truncate rounded-[10px] border border-line bg-surface px-2.5 py-1.5 text-[12px] text-ink"
                    >
                      <option value="auto-lightest">Auto (lightest available)</option>
                      {catalog.map((m) => (
                        <option key={m} value={m}>
                          {m}
                        </option>
                      ))}
                      {isCustomModel ? (
                        <option value="__custom__">
                          {currentModel.startsWith("custom:")
                            ? "Custom override"
                            : "Unavailable model"}
                        </option>
                      ) : null}
                    </select>
                  </div>

                  <div>
                    <label
                      htmlFor={`model-override-${provider}`}
                      class="mb-1 block text-[12px] text-ink-muted"
                    >
                      Custom model override
                    </label>
                    <input
                      id={`model-override-${provider}`}
                      type="text"
                      value={currentModel.startsWith("custom:") ? currentModel.slice(7) : ""}
                      placeholder="Leave empty for auto-lightest"
                      onInput={(e) =>
                        setProviderModel(
                          provider,
                          e.currentTarget.value.trim()
                            ? `custom:${e.currentTarget.value.trim()}`
                            : "",
                        )
                      }
                      class="w-full rounded-[10px] border border-line bg-surface px-2.5 py-1.5 font-mono text-[12px] text-ink placeholder:font-sans placeholder:text-ink-muted/70"
                    />
                  </div>

                  {isCustomModel && !currentModel.startsWith("custom:") && catalog.length > 0 ? (
                    <div class="flex items-center gap-1.5 text-[12px] text-warn">
                      <AlertTriangle size={12} class="shrink-0" aria-hidden="true" />
                      <span>Model unavailable. Boops will use the default.</span>
                    </div>
                  ) : null}

                  <div>
                    <label
                      htmlFor={`args-${provider}`}
                      class="mb-1 block text-[12px] text-ink-muted"
                    >
                      Custom CLI args
                    </label>
                    <input
                      id={`args-${provider}`}
                      type="text"
                      value={argsText[provider] ?? ""}
                      placeholder="e.g. --max-turns 1"
                      onInput={(e) => {
                        const value = (e.currentTarget as HTMLInputElement).value;
                        setArgsText((prev) => ({ ...prev, [provider]: value }));
                      }}
                      class="w-full rounded-[10px] border border-line bg-surface px-2.5 py-1.5 font-mono text-[12px] text-ink placeholder:font-sans placeholder:text-ink-muted/70"
                    />
                  </div>
                </div>
              );
            })}
          </div>
        </section>

        <section class="space-y-2.5 rounded-[16px] border border-line bg-surface-card p-3.5">
          <div class="flex items-center justify-between gap-2">
            <div class="flex min-w-0 items-center gap-1.5">
              <CalendarClock size={14} class="shrink-0 text-brand" aria-hidden="true" />
              <h3 class="text-[13px] font-semibold text-ink">OS Scheduler</h3>
            </div>
            <span
              class={`shrink-0 rounded-full border px-2 py-0.5 text-[11px] font-medium leading-none ${
                osScheduled
                  ? "border-ok/30 bg-ok-soft text-ok"
                  : "border-line bg-surface-muted text-ink-muted"
              }`}
            >
              {osScheduled ? "Synced" : "Not synced"}
            </span>
          </div>

          <p class="text-[12px] text-ink-muted">
            Run standalone boops via Task Scheduler, cron, or launchd while Orca is closed.
          </p>

          <label class="flex items-center gap-2 text-[12px] text-ink">
            <input
              type="checkbox"
              checked={wakeToRun}
              onChange={(e) => setWakeToRun((e.currentTarget as HTMLInputElement).checked)}
              class="size-4 shrink-0 accent-brand"
            />
            <span>Allow Windows WakeToRun timer</span>
          </label>

          <div class="flex items-center gap-2">
            <button
              type="button"
              disabled={isScheduling}
              onClick={() => {
                void onSchedule(true, wakeToRun);
              }}
              class="boop-press flex min-h-[34px] flex-1 items-center justify-center gap-1.5 rounded-[10px] bg-brand px-3 text-[12px] font-semibold text-brand-fg hover:bg-brand-hover disabled:opacity-60"
            >
              <CalendarClock size={13} aria-hidden="true" />
              <span>
                {isScheduling ? "Syncing…" : osScheduled ? "Re-sync OS Task" : "Sync OS Schedule"}
              </span>
            </button>

            <button
              type="button"
              disabled={isScheduling || !osScheduled}
              onClick={() => {
                void onSchedule(false);
              }}
              aria-label="Remove OS scheduled task"
              class="boop-press inline-flex min-h-[34px] items-center gap-1 rounded-[10px] border border-danger/35 bg-danger-soft px-2.5 text-[12px] font-medium text-danger hover:border-danger/60 disabled:opacity-45"
            >
              <Trash size={13} aria-hidden="true" />
              <span>Remove</span>
            </button>
          </div>
        </section>
      </div>

      {(validationError || error) && (
        <div
          role="alert"
          class="flex shrink-0 items-start gap-2 bg-danger-soft px-3.5 py-2.5 text-[12px] text-danger"
        >
          <AlertTriangle size={14} class="mt-0.5 shrink-0" aria-hidden="true" />
          <span class="min-w-0 flex-1 break-words">{validationError || error}</span>
        </div>
      )}
      <footer class="flex shrink-0 items-center justify-between gap-2 border-t border-line bg-surface-card px-3.5 py-3">
        <button
          type="button"
          onClick={onClose}
          class="boop-press min-h-[34px] rounded-[10px] border border-line bg-surface-muted px-3 text-[12px] font-medium text-ink-muted hover:text-ink"
        >
          Close
        </button>
        <button
          type="button"
          disabled={isSaving}
          onClick={() => {
            void validateAndSave();
          }}
          class="boop-press inline-flex min-h-[34px] items-center gap-1.5 rounded-[10px] bg-brand px-3.5 text-[12px] font-semibold text-brand-fg hover:bg-brand-hover disabled:opacity-60"
        >
          {justSaved ? <Check size={13} aria-hidden="true" /> : null}
          <span>{isSaving ? "Saving…" : justSaved ? "Saved" : "Save Settings"}</span>
        </button>
      </footer>
    </dialog>
  );
}
