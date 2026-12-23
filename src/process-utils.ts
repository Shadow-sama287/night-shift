import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { stripProviderCredentialEnv } from "@future-agi/omega-core";

export interface ExecResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut: boolean;
  readonly durationMs: number;
}

export interface ExecOptions {
  readonly cwd?: string;
  readonly timeoutMs?: number;
  readonly env?: NodeJS.ProcessEnv;
  readonly scrubSecrets?: boolean;
  readonly shell?: boolean;
}

const EXTRA_SCRUB_KEYS = [
  "SONAR_TOKEN",
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "OPENAI_API_KEY",
  "ANTHROPIC_API_KEY",
  "AZURE_OPENAI_API_KEY",
] as const;

export function buildScrubbedChildEnv(overrides: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  const base = stripProviderCredentialEnv(process.env);
  const env: NodeJS.ProcessEnv = { ...base };
  for (const key of EXTRA_SCRUB_KEYS) {
    delete env[key];
  }
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) {
      delete env[key];
    } else {
      env[key] = value;
    }
  }
  return env;
}

export function killProcessTree(child: ChildProcess): void {
  const pid = child.pid;
  if (!pid) {
    return;
  }
  if (process.platform === "win32") {
    spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], {
      stdio: "ignore",
      windowsHide: true,
    });
    return;
  }
  try {
    child.kill("SIGKILL");
  } catch {
    // Process already exited.
  }
}

export function execCommand(
  command: string,
  args: readonly string[],
  options: ExecOptions = {},
): Promise<ExecResult> {
  const startedAt = Date.now();
  const timeoutMs = options.timeoutMs ?? 60_000;
  const scrubSecrets = options.scrubSecrets ?? true;
  const childEnv = options.env
    ? options.env
    : scrubSecrets
      ? buildScrubbedChildEnv()
      : { ...process.env };

  return new Promise<ExecResult>((resolve) => {
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let settled = false;

    const needsWinShell =
      options.shell ?? (process.platform === "win32" && /\.(cmd|bat)$/i.test(command));

    const child = spawn(command, [...args], {
      cwd: options.cwd,
      env: childEnv,
      shell: needsWinShell,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });

    const timer = setTimeout(() => {
      timedOut = true;
      killProcessTree(child);
    }, timeoutMs);

    child.stdout?.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });

    child.stderr?.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });

    const finish = (exitCode: number): void => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      resolve({
        exitCode,
        stdout,
        stderr,
        timedOut,
        durationMs: Date.now() - startedAt,
      });
    };

    child.on("error", (err: Error) => {
      stderr += `\n${err.message}`;
      finish(1);
    });

    child.on("close", (code: number | null) => {
      finish(timedOut ? 143 : (code ?? 1));
    });
  });
}
