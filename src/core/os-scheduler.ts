import { execFile } from "node:child_process";
import { mkdir, readFile, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { getOrcaDataRoot } from "../providers/quota-store";
import { atomicWriteJson, atomicWriteText, getStateDir, type SCHEDULE_ENV_KEYS } from "./state";

const execFileAsync = promisify(execFile);

export const WINDOWS_TASK_NAME = "Bloopie";
export const LEGACY_WINDOWS_TASK_NAME = "OrcaBoop";
export const LAUNCHD_LABEL = "dev.orca.boop";
export const CRON_MARKER = "# bloopie";
export const LEGACY_CRON_MARKER = "# orca-boop";
const WINDOWS_SCHEDULE_CONFIG = "windows-schedule.json";

export type OsSyncOptions = {
  enabled: boolean;
  wake?: boolean;
  intervalMinutes: number;
  scriptPath: string;
  nodePath?: string;
  logPath?: string;
  stateDir?: string;
};

export type OsCommandRunner = (
  file: string,
  args: string[],
  options?: { env?: NodeJS.ProcessEnv; input?: string },
) => Promise<string>;

export type OsSchedulerDeps = {
  platform?: NodeJS.Platform;
  homeDir?: string;
  run?: OsCommandRunner;
  readText?: (filePath: string) => Promise<string>;
  writeText?: (filePath: string, content: string) => Promise<void>;
  removeFile?: (filePath: string) => Promise<void>;
  ensureDir?: (dirPath: string) => Promise<void>;
};

const defaultRun: OsCommandRunner = async (file, args, options) => {
  if (options?.input !== undefined) {
    const { spawn } = await import("node:child_process");
    return await new Promise<string>((resolve, reject) => {
      const child = spawn(file, args, {
        env: options.env ?? process.env,
        windowsHide: true,
        stdio: ["pipe", "pipe", "pipe"],
      });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (chunk: Buffer) => {
        stdout += chunk.toString("utf8");
      });
      child.stderr.on("data", (chunk: Buffer) => {
        stderr += chunk.toString("utf8");
      });
      child.on("error", reject);
      child.on("close", (code) => {
        if (code === 0) resolve(stdout);
        else reject(new Error(`${file} exited ${code}: ${stderr.trim() || stdout.trim()}`));
      });
      const timer = setTimeout(() => {
        child.kill();
        reject(new Error(`${file} timed out`));
      }, 15_000);
      child.once("close", () => clearTimeout(timer));
      child.once("error", () => clearTimeout(timer));
      child.stdin.on("error", reject);
      child.stdin.end(options.input, "utf8");
    });
  }
  const { stdout } = await execFileAsync(file, args, {
    env: options?.env ?? process.env,
    windowsHide: true,
    timeout: 15_000,
    maxBuffer: 1024 * 1024,
  });
  return stdout;
};

function assertSafePath(value: string, label: string): void {
  if (!value || /[\0\r\n]/.test(value)) {
    throw new Error(`Invalid ${label} path`);
  }
}

function clampInterval(minutes: number): number {
  if (!Number.isInteger(minutes) || minutes < 2 || minutes > 60) {
    throw new Error(`Invalid intervalMinutes: ${minutes}`);
  }
  return minutes;
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

function posixQuote(value: string): string {
  return shellQuote(value).replaceAll("%", "\\%");
}

function xmlEscape(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

export function buildCronLine(options: {
  intervalMinutes: number;
  nodePath: string;
  scriptPath: string;
  logPath: string;
}): string {
  clampInterval(options.intervalMinutes);
  assertSafePath(options.nodePath, "node");
  assertSafePath(options.scriptPath, "script");
  assertSafePath(options.logPath, "log");
  return `* * * * * ${posixQuote(options.nodePath)} ${posixQuote(options.scriptPath)} >> ${posixQuote(options.logPath)} 2>&1 ${CRON_MARKER}`;
}

function isBloopieCronLine(line: string): boolean {
  return line.trimEnd().endsWith(CRON_MARKER) || line.trimEnd().endsWith(LEGACY_CRON_MARKER);
}

export function updateCrontab(existing: string, cronLine: string | null): string {
  const kept = existing
    .replace(/\r?\n$/, "")
    .split(/\r?\n/)
    .filter((line) => !isBloopieCronLine(line));
  if (!existing) kept.pop();
  if (cronLine) kept.push(cronLine);
  return kept.length > 0 ? `${kept.join("\n")}\n` : "";
}

function isMissingCrontab(error: unknown): boolean {
  const { code, stderr } = error as { code?: number | string; stderr?: string };
  if (code !== 1 || typeof stderr !== "string") return false;
  return /^(?:no crontab for [^\r\n]+|crontab: can't open '[^'\r\n]+': No such file or directory)$/.test(
    stderr.trim(),
  );
}

function scheduleEnvironment(
  stateDir: string,
  platform: NodeJS.Platform,
  home: string,
): Record<(typeof SCHEDULE_ENV_KEYS)[number], string> {
  const command = process.env.ORCA_CLI_COMMAND ?? "";
  return {
    BLOOPIE_STATE_DIR: stateDir,
    ORCA_CLI_COMMAND:
      command.includes(path.sep) || command.includes("/") ? path.resolve(command) : command,
    ORCA_USER_DATA_PATH: path.resolve(
      process.env.ORCA_USER_DATA_PATH || getOrcaDataRoot(platform, process.env, home),
    ),
    PATH: (process.env.PATH ?? "")
      .split(path.delimiter)
      .filter(Boolean)
      .map((dir) => path.resolve(dir))
      .join(path.delimiter),
  };
}

export function buildLaunchdPlist(options: {
  intervalMinutes: number;
  nodePath: string;
  scriptPath: string;
  logPath: string;
}): string {
  const interval = clampInterval(options.intervalMinutes);
  assertSafePath(options.nodePath, "node");
  assertSafePath(options.scriptPath, "script");
  assertSafePath(options.logPath, "log");
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    "<dict>",
    "  <key>Label</key>",
    `  <string>${xmlEscape(LAUNCHD_LABEL)}</string>`,
    "  <key>ProgramArguments</key>",
    "  <array>",
    `    <string>${xmlEscape(options.nodePath)}</string>`,
    `    <string>${xmlEscape(options.scriptPath)}</string>`,
    "  </array>",
    "  <key>StartInterval</key>",
    `  <integer>${interval * 60}</integer>`,
    "  <key>StandardOutPath</key>",
    `  <string>${xmlEscape(options.logPath)}</string>`,
    "  <key>StandardErrorPath</key>",
    `  <string>${xmlEscape(options.logPath)}</string>`,
    "  <key>RunAtLoad</key>",
    "  <false/>",
    "</dict>",
    "</plist>",
    "",
  ].join("\n");
}

export function buildWindowsTaskArgs(
  options: OsSyncOptions,
  configPath?: string,
): {
  file: string;
  args: string[];
  env?: NodeJS.ProcessEnv;
} {
  if (!options.enabled) {
    return {
      file: "schtasks",
      args: ["/Delete", "/F", "/TN", WINDOWS_TASK_NAME],
    };
  }
  const interval = clampInterval(options.intervalMinutes);
  const nodePath = options.nodePath ?? process.execPath;
  assertSafePath(nodePath, "node");
  assertSafePath(options.scriptPath, "script");
  if (configPath) assertSafePath(configPath, "schedule configuration");
  const script = [
    "$ErrorActionPreference = 'Stop'",
    "$action = New-ScheduledTaskAction -Execute $env:BLOOPIE_NODE -Argument $env:BLOOPIE_ARGS",
    "$trigger = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(1) -RepetitionInterval (New-TimeSpan -Minutes ([int]$env:BLOOPIE_INTERVAL))",
    `$settings = New-ScheduledTaskSettingsSet${options.wake ? " -WakeToRun -StartWhenAvailable" : ""}`,
    `Register-ScheduledTask -TaskName '${WINDOWS_TASK_NAME}' -Action $action -Trigger $trigger -Settings $settings -Force | Out-Null`,
  ].join("; ");
  return {
    file: "powershell.exe",
    args: ["-NoProfile", "-NonInteractive", "-Command", script],
    env: {
      ...process.env,
      BLOOPIE_NODE: nodePath,
      BLOOPIE_ARGS: `"${options.scriptPath}"${configPath ? ` --schedule-config="${configPath}"` : ""}`,
      BLOOPIE_INTERVAL: String(interval),
    },
  };
}

export async function syncOsSchedule(
  options: OsSyncOptions,
  deps: OsSchedulerDeps = {},
): Promise<{ ok: boolean; error?: string }> {
  const platform = deps.platform ?? process.platform;
  const home = deps.homeDir ?? homedir();
  const run = deps.run ?? defaultRun;
  const writeText = deps.writeText ?? ((p, c) => writeFile(p, c, "utf8"));
  const removeFile = deps.removeFile ?? ((p) => unlink(p));
  const ensureDir =
    deps.ensureDir ??
    (async (d) => {
      await mkdir(d, { recursive: true });
    });
  try {
    let nodePath =
      options.nodePath ??
      (options.enabled && process.versions.electron
        ? (
            await execFileAsync("node", ["-p", "process.execPath"], {
              windowsHide: true,
              timeout: 5000,
            })
          ).stdout.replace(/\r?\n$/, "")
        : process.execPath);
    let logPath = options.logPath ?? path.join(path.dirname(options.scriptPath), "cli-boop.log");

    if (platform === "darwin") {
      const agentsDir = path.join(home, "Library", "LaunchAgents");
      const plistPath = path.join(agentsDir, `${LAUNCHD_LABEL}.plist`);
      if (!options.enabled) {
        try {
          await run("launchctl", ["unload", "-w", plistPath]);
        } catch {
          // Agent may not be currently loaded.
        }
        try {
          await removeFile(plistPath);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        }
        return { ok: true };
      }
      await ensureDir(agentsDir);
      if (await isOsScheduleEnabled(deps)) await run("launchctl", ["unload", "-w", plistPath]);
      await writeText(
        plistPath,
        buildLaunchdPlist({
          intervalMinutes: options.intervalMinutes,
          nodePath,
          scriptPath: options.scriptPath,
          logPath,
        }),
      );
      await run("launchctl", ["load", "-w", plistPath]);
      return { ok: true };
    }

    const stateDir = path.resolve(options.stateDir ?? getStateDir(process.env, platform));
    if (options.enabled) {
      assertSafePath(nodePath, "node");
      assertSafePath(options.scriptPath, "script");
      assertSafePath(logPath, "log");
    }
    const scriptPath = path.resolve(options.scriptPath);
    nodePath = path.resolve(nodePath);
    logPath = path.resolve(logPath);

    if (platform === "win32") {
      const configPath = path.join(stateDir, WINDOWS_SCHEDULE_CONFIG);
      const cmd = buildWindowsTaskArgs({ ...options, nodePath, scriptPath }, configPath);
      if (options.enabled) {
        await atomicWriteJson(configPath, scheduleEnvironment(stateDir, platform, home));
        await run(cmd.file, cmd.args, cmd.env ? { env: cmd.env } : undefined);
      }
      try {
        await run("schtasks", ["/Delete", "/F", "/TN", LEGACY_WINDOWS_TASK_NAME]);
      } catch {
        // Legacy task may not exist.
      }
      if (!options.enabled) {
        await run(cmd.file, cmd.args);
        await removeFile(configPath).catch((error) => {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        });
      }
      return { ok: true };
    }

    let existing = "";
    try {
      existing = await run("crontab", ["-l"], { env: { ...process.env, LC_ALL: "C" } });
    } catch (error) {
      if (!isMissingCrontab(error)) throw error;
    }
    const launcher = path.join(path.dirname(logPath), "cron-poll.sh");
    let line: string | null = null;
    if (options.enabled) {
      const environment = Object.entries(scheduleEnvironment(stateDir, platform, home)).map(
        ([name, value]) => `export ${name}=${shellQuote(value)}`,
      );
      line = buildCronLine({
        intervalMinutes: options.intervalMinutes,
        nodePath: "/bin/sh",
        scriptPath: launcher,
        logPath,
      });
      await ensureDir(path.dirname(launcher));
      await (deps.writeText ?? atomicWriteText)(
        launcher,
        [
          "#!/bin/sh",
          ...environment,
          `exec ${shellQuote(nodePath)} ${shellQuote(scriptPath)} --cron`,
          "",
        ].join("\n"),
      );
    }
    const updated = updateCrontab(existing, line);
    if (updated !== existing) await run("crontab", ["-"], { input: updated });
    for (const file of options.enabled ? ["cron-launch.sh"] : ["cron-launch.sh", "cron-poll.sh"]) {
      try {
        await removeFile(path.join(path.dirname(logPath), file));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    }
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

export async function isOsScheduleEnabled(deps: OsSchedulerDeps = {}): Promise<boolean> {
  const platform = deps.platform ?? process.platform;
  const home = deps.homeDir ?? homedir();
  const run = deps.run ?? defaultRun;
  const readText = deps.readText ?? ((p) => readFile(p, "utf8"));

  try {
    if (platform === "win32") {
      await run("schtasks", ["/Query", "/TN", WINDOWS_TASK_NAME]);
      return true;
    }
    if (platform === "darwin") {
      const plistPath = path.join(home, "Library", "LaunchAgents", `${LAUNCHD_LABEL}.plist`);
      const text = await readText(plistPath);
      return text.includes(LAUNCHD_LABEL);
    }
    const crontab = await run("crontab", ["-l"]);
    return crontab.split(/\r?\n/).some(isBloopieCronLine);
  } catch {
    return false;
  }
}
