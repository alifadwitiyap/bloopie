import { execFile } from "node:child_process";
import { mkdir, readFile, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export const WINDOWS_TASK_NAME = "Bloopie";
export const LEGACY_WINDOWS_TASK_NAME = "OrcaBoop";
export const LAUNCHD_LABEL = "dev.orca.boop";
export const CRON_MARKER = "# bloopie";
export const LEGACY_CRON_MARKER = "# orca-boop";

export type OsSyncOptions = {
  enabled: boolean;
  wake?: boolean;
  intervalMinutes: number;
  scriptPath: string;
  nodePath?: string;
  logPath?: string;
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
  const interval = clampInterval(options.intervalMinutes);
  assertSafePath(options.nodePath, "node");
  assertSafePath(options.scriptPath, "script");
  assertSafePath(options.logPath, "log");
  return `${interval === 60 ? "0" : `*/${interval}`} * * * * ${posixQuote(options.nodePath)} ${posixQuote(options.scriptPath)} >> ${posixQuote(options.logPath)} 2>&1 ${CRON_MARKER}`;
}

export function updateCrontab(existing: string, cronLine: string | null): string {
  const kept = existing
    .split(/\r?\n/)
    .filter(
      (line) =>
        line.length > 0 &&
        !line.trimEnd().endsWith(CRON_MARKER) &&
        !line.trimEnd().endsWith(LEGACY_CRON_MARKER),
    );
  if (cronLine) kept.push(cronLine);
  return kept.length > 0 ? `${kept.join("\n")}\n` : "";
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

export function buildWindowsTaskArgs(options: OsSyncOptions): {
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

  if (options.wake) {
    // Pass paths through env so no user data is interpolated into PowerShell code.
    const script = [
      "$ErrorActionPreference = 'Stop'",
      "$action = New-ScheduledTaskAction -Execute $env:BLOOPIE_NODE -Argument ('\"' + $env:BLOOPIE_SCRIPT + '\"')",
      "$trigger = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(1) -RepetitionInterval (New-TimeSpan -Minutes ([int]$env:BLOOPIE_INTERVAL))",
      "$settings = New-ScheduledTaskSettingsSet -WakeToRun -StartWhenAvailable",
      `Register-ScheduledTask -TaskName '${WINDOWS_TASK_NAME}' -Action $action -Trigger $trigger -Settings $settings -Force | Out-Null`,
    ].join("; ");
    return {
      file: "powershell.exe",
      args: ["-NoProfile", "-NonInteractive", "-Command", script],
      env: {
        ...process.env,
        BLOOPIE_NODE: nodePath,
        BLOOPIE_SCRIPT: options.scriptPath,
        BLOOPIE_INTERVAL: String(interval),
      },
    };
  }

  return {
    file: "schtasks",
    args: [
      "/Create",
      "/F",
      "/TN",
      WINDOWS_TASK_NAME,
      "/TR",
      `"${nodePath}" "${options.scriptPath}"`,
      "/SC",
      "MINUTE",
      "/MO",
      String(interval),
    ],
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
    const nodePath =
      options.nodePath ??
      (options.enabled && process.versions.electron
        ? (
            await execFileAsync("node", ["-p", "process.execPath"], {
              windowsHide: true,
              timeout: 5000,
            })
          ).stdout.trim()
        : process.execPath);
    const logPath = options.logPath ?? path.join(path.dirname(options.scriptPath), "cli-boop.log");

    if (platform === "win32") {
      try {
        await run("schtasks", ["/Delete", "/F", "/TN", LEGACY_WINDOWS_TASK_NAME]);
      } catch {
        // Legacy task may not exist.
      }
      const cmd = buildWindowsTaskArgs({ ...options, nodePath, logPath });
      await run(cmd.file, cmd.args, cmd.env ? { env: cmd.env } : undefined);
      return { ok: true };
    }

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

    // Linux crontab.
    let existing = "";
    try {
      existing = await run("crontab", ["-l"], { env: { ...process.env, LC_ALL: "C" } });
    } catch (error) {
      if (!/no crontab for /i.test(String(error))) throw error;
    }
    const launcher = path.join(path.dirname(logPath), "cron-launch.sh");
    let line: string | null = null;
    if (options.enabled) {
      for (const [label, value] of Object.entries({
        node: nodePath,
        script: options.scriptPath,
        log: logPath,
      }))
        assertSafePath(value, label);
      const environment = [
        "PATH",
        "ORCA_USER_DATA_PATH",
        "ORCA_BOOP_STATE_DIR",
        "XDG_CONFIG_HOME",
        "XDG_STATE_HOME",
      ].flatMap((name) => {
        const value = process.env[name];
        if (!value) return [];
        assertSafePath(value, name);
        return [`export ${name}=${shellQuote(value)}`];
      });
      await ensureDir(path.dirname(launcher));
      await writeText(
        launcher,
        [
          "#!/bin/sh",
          ...environment,
          `exec ${shellQuote(nodePath)} ${shellQuote(options.scriptPath)}`,
          "",
        ].join("\n"),
      );
      line = buildCronLine({
        intervalMinutes: options.intervalMinutes,
        nodePath: "/bin/sh",
        scriptPath: launcher,
        logPath,
      });
    }
    const updated = updateCrontab(existing, line);
    await run("crontab", ["-"], { input: updated });
    if (!options.enabled) {
      try {
        await removeFile(launcher);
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
    return crontab.split(/\r?\n/).some((line) => line.trimEnd().endsWith(CRON_MARKER));
  } catch {
    return false;
  }
}
