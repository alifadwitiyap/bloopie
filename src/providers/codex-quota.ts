import { type ChildProcess, spawn } from "node:child_process";
import { realpathSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  resolveAccountProfileDir,
  type UsageReadingTuple,
  verifyProfileDir,
  withTempCwd,
} from "./orca-accounts";
import { invalidateCliInvocation, resolveCliInvocation } from "./orca-cli";
import type { AccountQuotaSnapshot } from "./types";

export const DEFAULT_CODEX_QUOTA_TIMEOUT_MS = 10_000;
const MAX_STDOUT_BYTES = 1024 * 1024;
const SESSION_WINDOW_MINUTES = 300;
const WEEKLY_WINDOW_MINUTES = 10_080;

const STRIPPED_AUTH_ENV_VARS = new Set([
  "OPENAI_API_KEY",
  "CODEX_API_KEY",
  "OPENAI_BASE_URL",
  "OPENAI_API_BASE",
  "OPENAI_ORG_ID",
  "OPENAI_ORGANIZATION",
  "OPENAI_PROJECT_ID",
  "OPENAI_PROJECT",
  "CODEX_AUTH_TOKEN",
  "CHATGPT_ACCESS_TOKEN",
  "AZURE_OPENAI_API_KEY",
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "CLAUDE_CODE_OAUTH_TOKEN",
]);

export type CodexQuotaAccountInput = Pick<
  AccountQuotaSnapshot,
  "accountId" | "email" | "profileDir"
> & {
  workspaceAccountId?: string;
  requireWorkspaceMatch?: boolean;
};

export interface CodexQuotaProbeOptions {
  timeoutMs?: number;
  nowMs?: number;
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  dataRoot?: string;
  command?: string;
  spawnProcess?: (
    command: string,
    args: string[],
    options: {
      cwd: string;
      env: NodeJS.ProcessEnv;
      stdio: ["pipe", "pipe", "pipe"];
      windowsHide: true;
    },
  ) => ChildProcess;
}

interface VerifiedIdentity {
  email: string | null;
  userId: string | null;
  workspaceAccountId: string | null;
  workspaceVerified: boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function normalizeEmail(value: unknown): string | null {
  const str = nonEmptyString(value);
  return str ? str.toLowerCase() : null;
}

function isSamePath(a: string, b: string, platform: NodeJS.Platform = process.platform): boolean {
  const resolvedA = path.resolve(a);
  const resolvedB = path.resolve(b);
  return platform === "win32"
    ? resolvedA.toLowerCase() === resolvedB.toLowerCase()
    : resolvedA === resolvedB;
}

function tryRealpath(targetPath: string): string | null {
  try {
    return realpathSync(targetPath);
  } catch {
    return null;
  }
}

export function resolveIsolatedCodexHome(
  account: CodexQuotaAccountInput,
  options: Pick<CodexQuotaProbeOptions, "homeDir" | "dataRoot"> = {},
): string | null {
  const homeDir = options.homeDir ?? os.homedir();
  const defaultCodexHome = path.resolve(homeDir, ".codex");
  const verified =
    account.profileDir !== undefined
      ? verifyProfileDir(account.profileDir)
      : resolveAccountProfileDir("codex", account.accountId, undefined, options.dataRoot);
  if (!verified) return null;

  const realProfile = tryRealpath(verified);
  if (!realProfile) return null;
  const realDefault = tryRealpath(defaultCodexHome);
  if (isSamePath(realProfile, defaultCodexHome)) return null;
  if (realDefault && isSamePath(realProfile, realDefault)) return null;
  return realProfile;
}

export function buildCodexProbeEnv(
  profileDir: string,
  baseEnv: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    const checkKey = platform === "win32" ? key.toUpperCase() : key;
    if (STRIPPED_AUTH_ENV_VARS.has(checkKey)) continue;
    if (checkKey === "CODEX_HOME") continue;
    env[key] = value;
  }
  env.CODEX_HOME = profileDir;
  return env;
}

export function verifyAccountReadIdentity(
  account: CodexQuotaAccountInput,
  result: unknown,
): VerifiedIdentity | null {
  if (!isRecord(result) || !isRecord(result.account)) return null;
  if (result.account.type !== "chatgpt") return null;

  const expectedEmail = normalizeEmail(account.email);
  const readEmail = normalizeEmail(result.account.email);
  const readUserId = nonEmptyString(result.userId);
  const expectedAccountId = nonEmptyString(account.accountId);
  const expectedWorkspaceId = nonEmptyString(account.workspaceAccountId);
  const readWorkspaceId = isRecord(result.workspaceRouting)
    ? nonEmptyString(result.workspaceRouting.chatgptAccountId)
    : null;

  if (account.requireWorkspaceMatch && !expectedWorkspaceId) return null;
  if (expectedWorkspaceId && readWorkspaceId && readWorkspaceId !== expectedWorkspaceId) {
    return null;
  }

  const workspaceVerified = Boolean(
    expectedWorkspaceId && readWorkspaceId && readWorkspaceId === expectedWorkspaceId,
  );

  if (expectedEmail) {
    if (!readEmail || readEmail !== expectedEmail) return null;
    return {
      email: readEmail,
      userId: readUserId,
      workspaceAccountId: readWorkspaceId,
      workspaceVerified,
    };
  }

  if (expectedAccountId && readUserId && readUserId === expectedAccountId) {
    return {
      email: readEmail,
      userId: readUserId,
      workspaceAccountId: readWorkspaceId,
      workspaceVerified,
    };
  }
  return null;
}

export function verifyRateLimitsIdentity(
  account: CodexQuotaAccountInput,
  verifiedIdentity: VerifiedIdentity,
  result: unknown,
): boolean {
  if (!isRecord(result)) return false;
  const expectedWorkspaceId = nonEmptyString(account.workspaceAccountId);
  const rlAccountId = nonEmptyString(result.accountId);

  if (expectedWorkspaceId && rlAccountId && rlAccountId !== expectedWorkspaceId) {
    return false;
  }
  if (
    verifiedIdentity.workspaceAccountId &&
    rlAccountId &&
    rlAccountId !== verifiedIdentity.workspaceAccountId
  ) {
    return false;
  }
  if (account.requireWorkspaceMatch) {
    if (!expectedWorkspaceId) return false;
    const rlVerified = rlAccountId !== null && rlAccountId === expectedWorkspaceId;
    return verifiedIdentity.workspaceVerified || rlVerified;
  }
  return true;
}

function selectCodexSnapshot(result: Record<string, unknown>): Record<string, unknown> | null {
  if (isRecord(result.rateLimitsByLimitId)) {
    const direct = result.rateLimitsByLimitId.codex;
    if (isRecord(direct)) return direct;
    for (const candidate of Object.values(result.rateLimitsByLimitId)) {
      if (isRecord(candidate) && candidate.limitId === "codex") return candidate;
    }
  }
  if (isRecord(result.rateLimits)) {
    const limitId = result.rateLimits.limitId;
    if (limitId === null || limitId === undefined || limitId === "codex") {
      return result.rateLimits;
    }
  }
  return null;
}

function parseCodexWindow(
  window: unknown,
  observedAtSeconds: number,
): { key: "session" | "weekly"; tuple: UsageReadingTuple } | null {
  if (!isRecord(window)) return null;
  const usedPercent = window.usedPercent;
  if (typeof usedPercent !== "number" || !Number.isFinite(usedPercent)) return null;
  if (usedPercent < 0 || usedPercent > 100) return null;

  const duration = window.windowDurationMins;
  let key: "session" | "weekly" | null = null;
  if (duration === SESSION_WINDOW_MINUTES) key = "session";
  else if (duration === WEEKLY_WINDOW_MINUTES) key = "weekly";
  if (!key) return null;

  const rawReset = window.resetsAt;
  const resetEpochSeconds =
    typeof rawReset === "number" && Number.isFinite(rawReset) && rawReset > 0
      ? Math.floor(rawReset)
      : null;

  return { key, tuple: [observedAtSeconds, usedPercent, resetEpochSeconds] };
}

export function extractCodexRateLimitWindows(
  result: unknown,
  observedAtSeconds: number,
): Record<string, UsageReadingTuple> | null {
  if (!isRecord(result)) return null;
  const snapshot = selectCodexSnapshot(result);
  if (!snapshot) return null;

  const output: Record<string, UsageReadingTuple> = {};
  for (const candidate of [snapshot.primary, snapshot.secondary]) {
    const parsed = parseCodexWindow(candidate, observedAtSeconds);
    if (parsed && !(parsed.key in output)) {
      output[parsed.key] = parsed.tuple;
    }
  }
  return Object.keys(output).length > 0 ? output : null;
}

export async function readCodexQuota(
  account: CodexQuotaAccountInput,
  options: CodexQuotaProbeOptions = {},
): Promise<Record<string, UsageReadingTuple> | null> {
  const profileDir = resolveIsolatedCodexHome(account, options);
  if (!profileDir) return null;

  const timeoutMs =
    typeof options.timeoutMs === "number" && options.timeoutMs > 0
      ? options.timeoutMs
      : DEFAULT_CODEX_QUOTA_TIMEOUT_MS;
  const observedAtSeconds = Math.floor((options.nowMs ?? Date.now()) / 1000);
  const env = buildCodexProbeEnv(profileDir, options.env ?? process.env);
  const command = options.command ?? "codex";
  const invocation = options.spawnProcess
    ? { executable: command, prefix: [] }
    : await resolveCliInvocation(command);
  if (!invocation) return null;
  const spawnFn = options.spawnProcess ?? spawn;

  try {
    return await withTempCwd(async (cwd) => {
      return await new Promise<Record<string, UsageReadingTuple> | null>((resolve) => {
        let settled = false;
        let buffer = "";
        let totalBytes = 0;
        let verifiedIdentity: VerifiedIdentity | null = null;
        let child: ChildProcess | null = null;

        const finish = (value: Record<string, UsageReadingTuple> | null) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          if (child) {
            child.stdout?.removeAllListeners("data");
            child.stderr?.removeAllListeners("data");
            child.removeAllListeners("exit");
            // Keep error listeners attached through cleanup to avoid unhandled late errors.
            try {
              child.stdin?.destroy();
            } catch {
              // ignore cleanup errors
            }
            try {
              child.stdout?.destroy();
            } catch {
              // ignore cleanup errors
            }
            try {
              child.stderr?.destroy();
            } catch {
              // ignore cleanup errors
            }
            try {
              child.kill("SIGKILL");
            } catch {
              // ignore cleanup errors
            }
            try {
              child.unref?.();
            } catch {
              // ignore cleanup errors
            }
          }
          resolve(value);
        };

        const send = (payload: Record<string, unknown>) => {
          if (settled || !child?.stdin || child.stdin.destroyed) return;
          try {
            child.stdin.write(`${JSON.stringify(payload)}\n`);
          } catch {
            finish(null);
          }
        };

        const timer = setTimeout(() => finish(null), timeoutMs);

        const onSpawnError = (error: unknown) => {
          if (!options.spawnProcess && isRecord(error) && error.code === "ENOENT") {
            invalidateCliInvocation(command);
          }
          finish(null);
        };

        try {
          child = spawnFn(
            invocation.executable,
            [...invocation.prefix, "app-server", "--listen", "stdio://"],
            {
              cwd,
              env,
              stdio: ["pipe", "pipe", "pipe"],
              windowsHide: true,
            },
          );
        } catch (error) {
          onSpawnError(error);
          return;
        }

        child.on("error", onSpawnError);
        child.on("exit", () => finish(null));
        child.stdin?.on("error", () => finish(null));
        child.stdout?.on("error", () => finish(null));
        child.stderr?.on("error", () => undefined);
        child.stderr?.on("data", () => undefined);

        child.stdout?.on("data", (chunk: Buffer | string) => {
          if (settled) return;
          const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
          totalBytes += Buffer.byteLength(text, "utf8");
          if (totalBytes > MAX_STDOUT_BYTES) {
            finish(null);
            return;
          }
          buffer += text;

          let newlineIndex = buffer.indexOf("\n");
          while (newlineIndex !== -1 && !settled) {
            const line = buffer.slice(0, newlineIndex).trim();
            buffer = buffer.slice(newlineIndex + 1);
            newlineIndex = buffer.indexOf("\n");
            if (!line) continue;

            let message: unknown;
            try {
              message = JSON.parse(line);
            } catch {
              continue;
            }
            if (!isRecord(message)) continue;

            // Abort if the server notifies that account identity changed mid-probe.
            if (message.method === "account/updated" && verifiedIdentity) {
              const params = isRecord(message.params) ? message.params : null;
              if (params && "account" in params) {
                const updatedAccount = isRecord(params.account) ? params.account : null;
                if (updatedAccount?.type !== "chatgpt") {
                  finish(null);
                  return;
                }
                const updatedEmail = normalizeEmail(updatedAccount.email);
                if (verifiedIdentity.email && updatedEmail !== verifiedIdentity.email) {
                  finish(null);
                  return;
                }
              } else if (params && "authMode" in params && params.authMode !== "chatgpt") {
                finish(null);
                return;
              }
            }

            if (message.id === 1) {
              if (message.error || !isRecord(message.result)) {
                finish(null);
                return;
              }
              send({ method: "initialized" });
              send({ id: 2, method: "account/read", params: { refreshToken: false } });
            } else if (message.id === 2) {
              if (message.error || !isRecord(message.result)) {
                finish(null);
                return;
              }
              const identity = verifyAccountReadIdentity(account, message.result);
              if (!identity) {
                finish(null);
                return;
              }
              verifiedIdentity = identity;
              send({
                id: 3,
                method: "account/rateLimits/read",
                params: { excludeResetCreditDetails: true, supportsLunaReserve: false },
              });
            } else if (message.id === 3) {
              if (!verifiedIdentity || message.error || !isRecord(message.result)) {
                finish(null);
                return;
              }
              if (!verifyRateLimitsIdentity(account, verifiedIdentity, message.result)) {
                finish(null);
                return;
              }
              finish(extractCodexRateLimitWindows(message.result, observedAtSeconds));
              return;
            }
          }
        });

        send({
          id: 1,
          method: "initialize",
          params: {
            clientInfo: { name: "bloopie", title: "Bloopie", version: "1.4.0" },
            capabilities: { experimentalApi: false },
          },
        });
      });
    });
  } catch {
    return null;
  }
}
