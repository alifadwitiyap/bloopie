import manifest from "../../orca-plugin.json" with { type: "json" };

export type BloopStrategyMode = "instant" | "rollover";
export type ProviderStrategy = { mode: BloopStrategyMode; manualGapMinutes?: number };

export const defaults = {
  autoBoopEnabled: true,
  pollIntervalMinutes: 10,
  antigravityStealthRefreshEnabled: true,
  antigravityStealthRefreshIntervalMinutes: 20,
  postResetBufferMinutes: 2,
  cooldownMinutes: 15,
  activeHoursStart: "00:00",
  activeHoursEnd: "23:59",
  autoBoopMinWeeklyPercent: 5,
  sharedMinRemainingPercent: 15,
  weeklyPaceGuardThresholdPercent: 20,
  staggeredBoopMinutes: 0,
  providerStrategies: {} as Record<string, ProviderStrategy>,
  recommendationQuotaThresholdPercent: 5,
  urgentResetMinutes: 45,
  urgentMinRemainingPercent: 15,
  weeklyUrgentHours: 24,
  weeklyUrgentMinRemainingPercent: 25,
  weeklyLowThresholdPercent: 10,
  autoSwitchEnabled: false,
  autoSwitchThresholdPercent: 95,
  boopPrompt: "ok",
  providerModels: {} as Record<string, string>,
  providerCustomArgs: {} as Record<string, string[]>,
  silentNotifications: false,
};
export type Settings = typeof defaults;
export const settingsSchema = manifest.contributes.settings;

export function parseSettings(input: Record<string, unknown>): Settings {
  const settings = { ...defaults };
  for (const rule of settingsSchema) {
    const key = rule.key as keyof Settings;
    if (!Object.hasOwn(input, key)) continue;
    let value = input[key];
    if (
      key === "antigravityStealthRefreshIntervalMinutes" &&
      typeof value === "number" &&
      Number.isInteger(value) &&
      value >= 1 &&
      value < 10
    )
      value = 10;
    const invalid = new Error(`Invalid setting: ${key}`);
    if (key === "providerStrategies") {
      const map = typeof value === "string" ? JSON.parse(value) : value;
      if (!map || typeof map !== "object" || Array.isArray(map)) throw invalid;
      const strategies: Settings["providerStrategies"] = {};
      for (const [id, item] of Object.entries(map)) {
        if (
          !/^[a-z][a-z0-9-]*$/.test(id) ||
          !item ||
          typeof item !== "object" ||
          Array.isArray(item) ||
          !("mode" in item) ||
          (item.mode !== "instant" && item.mode !== "rollover")
        )
          throw invalid;
        const manualGapMinutes = "manualGapMinutes" in item ? item.manualGapMinutes : undefined;
        if (
          manualGapMinutes !== undefined &&
          (typeof manualGapMinutes !== "number" ||
            !Number.isInteger(manualGapMinutes) ||
            manualGapMinutes < 1 ||
            manualGapMinutes > 180)
        )
          throw invalid;
        strategies[id] = {
          mode: item.mode,
          ...(manualGapMinutes === undefined ? {} : { manualGapMinutes }),
        };
      }
      settings.providerStrategies = strategies;
    } else if (key === "providerModels" || key === "providerCustomArgs") {
      const map = typeof value === "string" ? JSON.parse(value) : value;
      if (!map || typeof map !== "object" || Array.isArray(map)) throw invalid;
      for (const [id, item] of Object.entries(map)) {
        if (
          !/^[a-z][a-z0-9-]*$/.test(id) ||
          (key === "providerModels"
            ? typeof item !== "string" || !item.trim() || item.includes("\0") || item === "custom:"
            : !Array.isArray(item) ||
              !item.every((arg) => typeof arg === "string" && !arg.includes("\0")))
        )
          throw invalid;
      }
      settings[key] = map;
    } else {
      if (typeof value !== typeof rule.default) throw invalid;
      if (
        typeof value === "number" &&
        (!Number.isInteger(value) ||
          value < (rule.minimum ?? 0) ||
          value > (rule.maximum ?? Infinity))
      )
        throw invalid;
      if (
        typeof value === "string" &&
        (key.startsWith("activeHours")
          ? !/^([01]\d|2[0-3]):[0-5]\d$/.test(value)
          : !value.trim() || value.includes("\0"))
      )
        throw invalid;
      Object.assign(settings, { [key]: value });
    }
  }
  return settings;
}
