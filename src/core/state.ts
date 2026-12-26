import { randomUUID } from "node:crypto";
import {
  link,
  lstat,
  mkdir,
  readdir,
  readFile,
  rename,
  rmdir,
  unlink,
  writeFile,
} from "node:fs/promises";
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
export const SCHEDULE_ENV_KEYS = [
  "BLOOPIE_STATE_DIR",
  "ORCA_CLI_COMMAND",
  "ORCA_USER_DATA_PATH",
  "PATH",
] as const;

export type PendingStealthRestore = {
  provider: "antigravity";
  originAccountId: string;
  targetAccountId: string;
  startedAt: number;
};

export type PersistedState = {
  isolatedAccounts: string[];
  meta: Record<string, AccountMeta>;
  ledger: Record<string, CycleRecord>;
  uiViewState: ViewState;
  activity: Activity[];
  osScheduled: boolean;
  lastCheckAt: number;
  pendingStealthRestore?: PendingStealthRestore;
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
  const configured = env.BLOOPIE_STATE_DIR || env.ORCA_BOOP_STATE_DIR;
  if (configured) return platform === "darwin" ? configured : path.resolve(configured);
  if (platform === "win32") {
    return path.resolve(env.LOCALAPPDATA ?? path.join(homedir(), "AppData", "Local"), "bloopie");
  }
  if (platform === "darwin") {
    return path.join(homedir(), "Library", "Application Support", "bloopie");
  }
  return path.resolve(env.XDG_STATE_HOME ?? path.join(homedir(), ".local", "state"), "bloopie");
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
    ...sanitizeStealthRestore(obj.pendingStealthRestore),
  };
}

function sanitizeStealthRestore(raw: unknown): Pick<PersistedState, "pendingStealthRestore"> {
  if (!raw || typeof raw !== "object") return {};
  const { provider, originAccountId, targetAccountId, startedAt } = raw as Record<string, unknown>;
  if (
    provider !== "antigravity" ||
    typeof originAccountId !== "string" ||
    !originAccountId.trim() ||
    typeof targetAccountId !== "string" ||
    !targetAccountId.trim() ||
    originAccountId === targetAccountId ||
    typeof startedAt !== "number" ||
    !Number.isSafeInteger(startedAt) ||
    startedAt < 0
  )
    return {};
  return { pendingStealthRestore: { provider, originAccountId, targetAccountId, startedAt } };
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
  await atomicWriteText(filePath, JSON.stringify(data, null, 2));
}

export async function atomicWriteText(filePath: string, contents: string): Promise<void> {
  await mkdir(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${randomUUID()}.tmp`;
  await writeFile(tmp, contents, { mode: 0o600, flag: "wx" });
  try {
    await rename(tmp, filePath);
  } catch (error) {
    await unlink(tmp);
    throw error;
  }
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

// The caller holds the state lock so simultaneous cron ticks share one cadence.
export async function claimCronPoll(
  stateDir: string,
  now: number,
  intervalMinutes: number,
): Promise<boolean> {
  const file = path.join(stateDir, "cron-last-poll.json");
  const minute = Math.floor(now / 60_000);
  try {
    const previous: unknown = JSON.parse(await readFile(file, "utf8"));
    if (typeof previous !== "number" || !Number.isSafeInteger(previous)) {
      throw new Error("Invalid stored cron timestamp");
    }
    if (minute >= previous && minute - previous < intervalMinutes) return false;
  } catch (error) {
    if (errorCode(error) !== "ENOENT") throw error;
  }
  await atomicWriteJson(file, minute);
  return true;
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
const LEGACY_LOCK_GRACE_MS = 60_000;
const errorCode = (error: unknown) => (error as NodeJS.ErrnoException).code;

function isWindowsLockContention(error: unknown): boolean {
  return (
    process.platform === "win32" && ["EPERM", "EACCES", "EBUSY"].includes(errorCode(error) ?? "")
  );
}

async function retryWindowsLockOperation<T>(operation: () => Promise<T>): Promise<T> {
  for (let retries = 0; ; retries++) {
    try {
      return await operation();
    } catch (error) {
      if (retries === 8 || !isWindowsLockContention(error)) throw error;
      await sleep(10);
    }
  }
}

function ownerExited(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0 || pid > 0x7fffffff) return false;
  try {
    process.kill(pid, 0);
  } catch (error) {
    return errorCode(error) === "ESRCH";
  }
  return false;
}

async function removeLockOwner(lockPath: string, owner?: string): Promise<void> {
  if (owner) {
    await retryWindowsLockOperation(() => unlink(path.join(lockPath, owner))).catch((error) => {
      if (errorCode(error) !== "ENOENT") throw error;
    });
  }
  await retryWindowsLockOperation(async () => {
    try {
      await rmdir(lockPath);
    } catch (error) {
      // Windows may report EPERM when a successor has already published a nonempty directory.
      if (isWindowsLockContention(error) && (await readdir(lockPath)).length > 0) return;
      throw error;
    }
  }).catch((error) => {
    if (!["ENOENT", "ENOTEMPTY", "EEXIST"].includes(errorCode(error) ?? "")) throw error;
  });
}

async function recoverDiskLock(lockPath: string): Promise<boolean> {
  try {
    const entries = await retryWindowsLockOperation(() => readdir(lockPath));
    if (entries.length > 1) return false;
    const match = entries[0]?.match(/^owner-(\d+)-[a-f0-9-]{36}$/);
    if (entries.length && (!match || !ownerExited(Number(match[1])))) return false;
    await removeLockOwner(lockPath, entries[0]);
    return true;
  } catch (error) {
    if (errorCode(error) === "ENOENT") return true;
    throw error;
  }
}

// The directory lock serializes recovery of the old shared filename across upgraded runners.
async function recoverLegacyLock(lockPath: string): Promise<boolean> {
  try {
    const info = await lstat(lockPath);
    if (!info.isFile()) return false;

    const raw = await readFile(lockPath, "utf8");
    try {
      const owner: { pid?: number; token?: string } | null = JSON.parse(raw);
      if (!owner || typeof owner.token !== "string" || !ownerExited(owner.pid ?? 0)) return false;
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      // The old writer opened the final path before writing its metadata.
      if (Date.now() - info.mtimeMs < LEGACY_LOCK_GRACE_MS) return false;
    }
    const current = await lstat(lockPath);
    if (
      !current.isFile() ||
      current.ino !== info.ino ||
      current.mtimeMs !== info.mtimeMs ||
      current.ctimeMs !== info.ctimeMs ||
      current.size !== info.size
    )
      return false;

    await unlink(lockPath);
    return true;
  } catch (error) {
    if (errorCode(error) === "ENOENT") return true;
    throw error;
  }
}

export async function withDiskLock<T>(
  stateDir: string,
  fn: () => Promise<T>,
  options: DiskLockOptions = {},
): Promise<T> {
  const timeoutMs = options.timeoutMs ?? 15_000;
  const pollMs = options.pollMs ?? 50;
  const lockPath = path.join(stateDir, "boop.lock");
  const gate = `${lockPath}.d`;
  const owner = `owner-${process.pid}-${randomUUID()}`;
  const staging = `${gate}.${owner}.tmp`;
  const deadline = performance.now() + timeoutMs;
  const checkDeadline = () => {
    if (performance.now() >= deadline) throw new Error(`Timed out waiting for lock: ${lockPath}`);
  };

  await mkdir(stateDir, { recursive: true });
  await mkdir(staging, { mode: 0o700 });
  try {
    await writeFile(path.join(staging, owner), JSON.stringify({ pid: process.pid, token: owner }), {
      flag: "wx",
      mode: 0o600,
    });
    while (true) {
      try {
        await rename(staging, gate);
        break;
      } catch (error) {
        if (
          !["EEXIST", "ENOTEMPTY"].includes(errorCode(error) ?? "") &&
          !isWindowsLockContention(error)
        )
          throw error;
        checkDeadline();
        if (!(await recoverDiskLock(gate))) await sleep(pollMs);
      }
    }
  } catch (error) {
    await removeLockOwner(staging, owner);
    throw error;
  }

  try {
    // Keep legacy runners excluded using a complete file published without replacing its name.
    while (true) {
      try {
        await link(path.join(gate, owner), lockPath);
        break;
      } catch (error) {
        if (errorCode(error) !== "EEXIST") throw error;
        checkDeadline();
        if (!(await recoverLegacyLock(lockPath))) await sleep(pollMs);
      }
    }
    try {
      return await fn();
    } finally {
      const raw = await readFile(lockPath, "utf8");
      if (JSON.parse(raw)?.token === owner) await unlink(lockPath);
    }
  } finally {
    await removeLockOwner(gate, owner);
  }
}
