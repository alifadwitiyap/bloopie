import { mkdir, open, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import {
  type AccountMeta,
  type Activity,
  defaultView,
  groups,
  sorts,
  statuses,
  type ViewState,
} from "../shared/protocol";
import { parseSettings, type Settings } from "../shared/settings";
import type { CycleRecord } from "./guard";

export const MAX_ACTIVITY = 20;

export type PersistedState = {
  isolatedAccounts: string[];
  meta: Record<string, AccountMeta>;
  ledger: Record<string, CycleRecord>;
  uiViewState: ViewState;
  activity: Activity[];
  osScheduled: boolean;
  lastCheckAt: number;
};

export function defaultPersistedState(): PersistedState {
  return {
    isolatedAccounts: [],
    meta: {},
    ledger: {},
    uiViewState: { ...defaultView, providers: [], statuses: [] },
    activity: [],
    osScheduled: false,
    lastCheckAt: 0,
  };
}

export function getStateDir(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string {
  if (env.BLOOPIE_STATE_DIR) return env.BLOOPIE_STATE_DIR;
  if (env.ORCA_BOOP_STATE_DIR) return env.ORCA_BOOP_STATE_DIR;
  if (platform === "win32") {
    return path.join(env.LOCALAPPDATA ?? path.join(homedir(), "AppData", "Local"), "bloopie");
  }
  if (platform === "darwin") {
    return path.join(homedir(), "Library", "Application Support", "bloopie");
  }
  return path.join(env.XDG_STATE_HOME ?? path.join(homedir(), ".local", "state"), "bloopie");
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

export function sanitizeViewState(raw: unknown): ViewState {
  if (!raw || typeof raw !== "object") {
    return { ...defaultView, providers: [], statuses: [] };
  }
  const obj = raw as Record<string, unknown>;
  const validStatuses = new Set<string>(statuses);
  const validGroups = new Set<string>(groups);
  const validSorts = new Set<string>(sorts);
  return {
    providers: isStringArray(obj.providers) ? obj.providers : [],
    model: typeof obj.model === "string" ? obj.model : "",
    statuses: isStringArray(obj.statuses)
      ? (obj.statuses.filter((s) => validStatuses.has(s)) as ViewState["statuses"])
      : [],
    search: typeof obj.search === "string" ? obj.search : "",
    groupBy:
      typeof obj.groupBy === "string" && validGroups.has(obj.groupBy)
        ? (obj.groupBy as ViewState["groupBy"])
        : defaultView.groupBy,
    sortBy:
      typeof obj.sortBy === "string" && validSorts.has(obj.sortBy)
        ? (obj.sortBy as ViewState["sortBy"])
        : defaultView.sortBy,
  };
}

export function sanitizePersistedState(raw: unknown): PersistedState {
  if (!raw || typeof raw !== "object") return defaultPersistedState();
  const obj = raw as Record<string, unknown>;

  const meta: Record<string, AccountMeta> = {};
  if (obj.meta && typeof obj.meta === "object" && !Array.isArray(obj.meta)) {
    for (const [key, value] of Object.entries(obj.meta as Record<string, unknown>)) {
      if (!value || typeof value !== "object") continue;
      const entry = value as Record<string, unknown>;
      meta[key] = {
        isShared: Boolean(entry.isShared),
        excludedFromAutoBoop: Boolean(entry.excludedFromAutoBoop),
        ...(typeof entry.customNote === "string" ? { customNote: entry.customNote } : {}),
      };
    }
  }

  const ledger: Record<string, CycleRecord> = {};
  if (obj.ledger && typeof obj.ledger === "object" && !Array.isArray(obj.ledger)) {
    for (const [key, value] of Object.entries(obj.ledger as Record<string, unknown>)) {
      if (!value || typeof value !== "object") continue;
      const entry = value as Record<string, unknown>;
      if (typeof entry.lastBoopAt === "number" && typeof entry.lastCycleKey === "string") {
        ledger[key] = {
          lastBoopAt: entry.lastBoopAt,
          lastCycleKey: entry.lastCycleKey,
          ...(entry.needsCheck === true ? { needsCheck: true } : {}),
          ...(typeof entry.recoveryAttemptedAt === "number" &&
          Number.isFinite(entry.recoveryAttemptedAt)
            ? { recoveryAttemptedAt: entry.recoveryAttemptedAt }
            : {}),
        };
      }
    }
  }

  const activity: Activity[] = [];
  if (Array.isArray(obj.activity)) {
    for (const item of obj.activity.slice(-MAX_ACTIVITY)) {
      if (!item || typeof item !== "object") continue;
      const entry = item as Record<string, unknown>;
      if (
        typeof entry.at === "number" &&
        typeof entry.message === "string" &&
        (entry.level === "info" || entry.level === "warning" || entry.level === "error")
      ) {
        activity.push({ at: entry.at, message: entry.message, level: entry.level });
      }
    }
  }

  return {
    isolatedAccounts: isStringArray(obj.isolatedAccounts) ? obj.isolatedAccounts : [],
    meta,
    ledger,
    uiViewState: sanitizeViewState(obj.uiViewState),
    activity,
    osScheduled: Boolean(obj.osScheduled),
    lastCheckAt:
      typeof obj.lastCheckAt === "number" && Number.isFinite(obj.lastCheckAt) ? obj.lastCheckAt : 0,
  };
}

export function appendActivity(
  list: Activity[],
  message: string,
  level: Activity["level"],
  at: number,
): Activity[] {
  return [...list, { at, message, level }].slice(-MAX_ACTIVITY);
}

export async function atomicWriteJson(filePath: string, data: unknown): Promise<void> {
  await mkdir(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(tmp, JSON.stringify(data, null, 2), { mode: 0o600, flag: "wx" });
  await rename(tmp, filePath);
}

export async function loadDiskState(
  stateDir = getStateDir(),
  fallback = defaultPersistedState(),
): Promise<PersistedState> {
  try {
    const raw = await readFile(path.join(stateDir, "state.json"), "utf8");
    return sanitizePersistedState(JSON.parse(raw));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    if (stateDir.endsWith("bloopie")) {
      const legacyDir = `${stateDir.slice(0, -"bloopie".length)}orca-boop`;
      try {
        const legacy = await readFile(path.join(legacyDir, "state.json"), "utf8");
        const migrated = sanitizePersistedState(JSON.parse(legacy));
        await atomicWriteJson(path.join(stateDir, "state.json"), migrated);
        return migrated;
      } catch (legacyError) {
        if ((legacyError as NodeJS.ErrnoException).code !== "ENOENT") throw legacyError;
      }
    }
    return fallback;
  }
}

export async function saveDiskState(
  state: PersistedState,
  stateDir = getStateDir(),
): Promise<void> {
  await atomicWriteJson(path.join(stateDir, "state.json"), state);
}

export async function loadDiskSettings(stateDir = getStateDir()): Promise<Settings> {
  let raw: unknown;
  try {
    raw = JSON.parse(await readFile(path.join(stateDir, "settings.json"), "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT" || !stateDir.endsWith("bloopie"))
      throw error;
    const legacyDir = `${stateDir.slice(0, -"bloopie".length)}orca-boop`;
    raw = JSON.parse(await readFile(path.join(legacyDir, "settings.json"), "utf8"));
    await atomicWriteJson(path.join(stateDir, "settings.json"), raw);
  }
  if (
    !raw ||
    typeof raw !== "object" ||
    Array.isArray(raw) ||
    typeof (raw as Record<string, unknown>).autoBoopEnabled !== "boolean"
  )
    throw new Error("Invalid stored settings");
  return parseSettings(raw as Record<string, unknown>);
}

export async function saveDiskSettings(
  settings: Settings,
  stateDir = getStateDir(),
): Promise<void> {
  await atomicWriteJson(path.join(stateDir, "settings.json"), settings);
}

export function createSerializer(): <T>(fn: () => Promise<T>) => Promise<T> {
  let chain: Promise<unknown> = Promise.resolve();
  return <T>(fn: () => Promise<T>): Promise<T> => {
    const run = chain.then(fn, fn);
    chain = run.catch(() => undefined);
    return run;
  };
}

export type DiskLockOptions = {
  timeoutMs?: number;
  pollMs?: number;
};

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export async function withDiskLock<T>(
  stateDir: string,
  fn: () => Promise<T>,
  options: DiskLockOptions = {},
): Promise<T> {
  const timeoutMs = options.timeoutMs ?? 15_000;
  const pollMs = options.pollMs ?? 50;
  const lockPath = path.join(stateDir, "boop.lock");
  const token = `${process.pid}:${Date.now()}:${Math.random().toString(36).slice(2)}`;
  const deadline = Date.now() + timeoutMs;

  await mkdir(stateDir, { recursive: true });

  while (true) {
    try {
      const handle = await open(lockPath, "wx");
      try {
        await handle.writeFile(JSON.stringify({ token, pid: process.pid, at: Date.now() }), "utf8");
      } finally {
        await handle.close();
      }
      break;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== "EEXIST") throw err;
      try {
        const raw = await readFile(lockPath, "utf8");
        // A live worker may have created the file but still be writing its identity.
        const owner = raw.startsWith("{") && raw.endsWith("}") ? JSON.parse(raw) : null;
        const pid = owner?.pid;
        if (
          Number.isInteger(pid) &&
          pid > 0 &&
          pid <= 0x7fffffff &&
          typeof owner.token === "string"
        ) {
          try {
            process.kill(pid, 0);
          } catch (error) {
            if (
              (error as NodeJS.ErrnoException).code === "ESRCH" &&
              (await readFile(lockPath, "utf8")) === raw
            ) {
              await unlink(lockPath);
              continue;
            }
          }
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
        if (!(error instanceof SyntaxError)) throw error;
      }
      if (Date.now() >= deadline) {
        throw new Error(`Timed out waiting for lock: ${lockPath}`);
      }
      await sleep(pollMs);
    }
  }

  try {
    return await fn();
  } finally {
    try {
      const raw = await readFile(lockPath, "utf8");
      if (raw.includes(token)) await unlink(lockPath);
    } catch {
      // Lock was already removed or replaced.
    }
  }
}
