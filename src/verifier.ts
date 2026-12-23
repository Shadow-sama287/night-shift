import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import type { GitManager } from "./git-manager.js";
import { buildScrubbedChildEnv, execCommand, killProcessTree } from "./process-utils.js";

export interface VerificationCheck {
  readonly name: string;
  readonly passed: boolean;
  readonly detail: string;
  readonly durationMs: number;
}

export interface VerificationResult {
  readonly passed: boolean;
  readonly checks: readonly VerificationCheck[];
  readonly errorSummary: string;
}

function resolveLocalNodeTool(cloneDir: string, relativeJsPath: string, fallbackCmd: string): {
  readonly command: string;
  readonly prefixArgs: readonly string[];
} {
  const localPath = path.join(cloneDir, relativeJsPath);
  if (fs.existsSync(localPath)) {
    return { command: process.execPath, prefixArgs: [localPath] };
  }
  const cmd = process.platform === "win32" ? `${fallbackCmd}.cmd` : fallbackCmd;
  return { command: cmd, prefixArgs: [] };
}

function getFreePort(): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (address && typeof address === "object") {
        const port = address.port;
        server.close(() => resolve(port));
      } else {
        server.close(() => reject(new Error("Could not acquire ephemeral port")));
      }
    });
  });
}

async function runTypecheck(cloneDir: string): Promise<VerificationCheck> {
  const startedAt = Date.now();
  const tsconfigPath = path.join(cloneDir, "tsconfig.json");
  if (!fs.existsSync(tsconfigPath)) {
    return {
      name: "tsc --noEmit",
      passed: true,
      detail: "No tsconfig.json in target repo; skipped.",
      durationMs: Date.now() - startedAt,
    };
  }

  const tscTool = resolveLocalNodeTool(cloneDir, path.join("node_modules", "typescript", "bin", "tsc"), "npx");
  const args = tscTool.prefixArgs.length > 0 ? [...tscTool.prefixArgs, "--noEmit"] : ["tsc", "--noEmit"];
  const res = await execCommand(tscTool.command, args, {
    cwd: cloneDir,
    timeoutMs: 60_000,
    scrubSecrets: true,
  });

  if (res.exitCode !== 0) {
    const detail = (res.stdout || res.stderr).trim().slice(0, 600);
    return {
      name: "tsc --noEmit",
      passed: false,
      detail: detail || `tsc exited with code ${res.exitCode}`,
      durationMs: Date.now() - startedAt,
    };
  }
  return {
    name: "tsc --noEmit",
    passed: true,
    detail: "TypeScript compilation passed with zero errors.",
    durationMs: Date.now() - startedAt,
  };
}

async function runCliSmokeTests(cloneDir: string, tempGoalsFile: string): Promise<VerificationCheck> {
  const startedAt = Date.now();
  const cliFile = path.join(cloneDir, "src", "cli.ts");
  if (!fs.existsSync(cliFile)) {
    return {
      name: "cli-smoke",
      passed: true,
      detail: "No src/cli.ts present; skipped.",
      durationMs: Date.now() - startedAt,
    };
  }

  const tsxTool = resolveLocalNodeTool(cloneDir, path.join("node_modules", "tsx", "dist", "cli.mjs"), "npx");
  const env = buildScrubbedChildEnv({
    GOALS_FILE: tempGoalsFile,
    TODAY: "2027-02-15",
  });

  const subcommands: readonly (readonly string[])[] = [
    ["list"],
    ["today", "--today", "2027-02-15"],
    ["stats"],
    ["doctor"],
  ];

  for (const sub of subcommands) {
    const args =
      tsxTool.prefixArgs.length > 0
        ? [...tsxTool.prefixArgs, "src/cli.ts", ...sub]
        : ["tsx", "src/cli.ts", ...sub];

    const res = await execCommand(tsxTool.command, args, {
      cwd: cloneDir,
      timeoutMs: 25_000,
      env,
    });
    if (res.exitCode !== 0) {
      return {
        name: "cli-smoke",
        passed: false,
        detail: `CLI '${sub.join(" ")}' failed (exit ${res.exitCode}): ${(res.stderr || res.stdout).trim().slice(0, 400)}`,
        durationMs: Date.now() - startedAt,
      };
    }
  }

  return {
    name: "cli-smoke",
    passed: true,
    detail: "All 4 CLI smoke checks passed (list, today, stats, doctor) against temp GOALS_FILE.",
    durationMs: Date.now() - startedAt,
  };
}

async function waitForHttp200(url: string, timeoutMs: number): Promise<{ readonly ok: boolean; readonly detail: string }> {
  const deadline = Date.now() + timeoutMs;
  let lastError = "no response yet";
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(2_500) });
      if (res.status === 200) {
        return { ok: true, detail: `HTTP 200 from ${url}` };
      }
      lastError = `HTTP ${res.status} from ${url}`;
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  return { ok: false, detail: `Timed out waiting for ${url}: ${lastError}` };
}

async function runDashboardSmokeTest(cloneDir: string, tempGoalsFile: string): Promise<VerificationCheck> {
  const startedAt = Date.now();
  const dashboardFile = path.join(cloneDir, "src", "dashboard.ts");
  if (!fs.existsSync(dashboardFile)) {
    return {
      name: "dashboard-smoke",
      passed: true,
      detail: "No src/dashboard.ts present; skipped.",
      durationMs: Date.now() - startedAt,
    };
  }

  const port = await getFreePort();
  const tsxTool = resolveLocalNodeTool(cloneDir, path.join("node_modules", "tsx", "dist", "cli.mjs"), "npx");
  const args =
    tsxTool.prefixArgs.length > 0
      ? [...tsxTool.prefixArgs, "src/dashboard.ts"]
      : ["tsx", "src/dashboard.ts"];

  const env = buildScrubbedChildEnv({
    PORT: String(port),
    GOALS_FILE: tempGoalsFile,
    TODAY: "2027-02-15",
  });

  const child = spawn(tsxTool.command, args, {
    cwd: cloneDir,
    env,
    shell: process.platform === "win32" && /\.(cmd|bat)$/i.test(tsxTool.command),
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });

  let stderrBuf = "";
  child.stderr?.on("data", (chunk: Buffer) => {
    stderrBuf += chunk.toString("utf8");
  });

  try {
    const baseUrl = `http://127.0.0.1:${port}`;
    const rootRes = await waitForHttp200(`${baseUrl}/`, 15_000);
    if (!rootRes.ok) {
      return {
        name: "dashboard-smoke",
        passed: false,
        detail: `${rootRes.detail}${stderrBuf ? ` | stderr: ${stderrBuf.trim().slice(0, 250)}` : ""}`,
        durationMs: Date.now() - startedAt,
      };
    }

    const apiRes = await waitForHttp200(`${baseUrl}/api/goals`, 5_000);
    if (!apiRes.ok) {
      return {
        name: "dashboard-smoke",
        passed: false,
        detail: `${apiRes.detail}${stderrBuf ? ` | stderr: ${stderrBuf.trim().slice(0, 250)}` : ""}`,
        durationMs: Date.now() - startedAt,
      };
    }

    return {
      name: "dashboard-smoke",
      passed: true,
      detail: `Dashboard responded HTTP 200 on GET / and GET /api/goals (port ${port}) and shut down cleanly.`,
      durationMs: Date.now() - startedAt,
    };
  } finally {
    killProcessTree(child);
  }
}

export async function runLocalVerification(gitManager: GitManager): Promise<VerificationResult> {
  const checks: VerificationCheck[] = [];
  const cloneDir = gitManager.cloneDir;

  // 1. Protected paths check
  const guardStart = Date.now();
  const guard = await gitManager.checkProtectedPaths();
  checks.push({
    name: "protected-paths",
    passed: guard.ok,
    detail: guard.ok
      ? `Checked ${guard.changedFiles.length} modified file(s); zero protected-path violations.`
      : `Protected-path violation: ${guard.violations.join(", ")}`,
    durationMs: Date.now() - guardStart,
  });

  if (!guard.ok) {
    return {
      passed: false,
      checks,
      errorSummary: `Protected-path violation: ${guard.violations.join(", ")}`,
    };
  }

  // 2. TypeScript typecheck
  const tscCheck = await runTypecheck(cloneDir);
  checks.push(tscCheck);

  // Prepare temp GOALS_FILE so smoke tests never dirty the clone
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "night-shift-verify-"));
  const tempGoalsFile = path.join(tempDir, "goals.json");
  const sampleFile = path.join(cloneDir, "data", "goals.example.json");
  if (fs.existsSync(sampleFile)) {
    fs.copyFileSync(sampleFile, tempGoalsFile);
  } else {
    fs.writeFileSync(tempGoalsFile, "[]\n", "utf8");
  }

  try {
    // 3. CLI smoke test
    const cliCheck = await runCliSmokeTests(cloneDir, tempGoalsFile);
    checks.push(cliCheck);

    // 4. Dashboard smoke test
    const dashCheck = await runDashboardSmokeTest(cloneDir, tempGoalsFile);
    checks.push(dashCheck);
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }

  const failed = checks.filter((c) => !c.passed);
  return {
    passed: failed.length === 0,
    checks,
    errorSummary: failed.map((c) => `${c.name}: ${c.detail}`).join(" | "),
  };
}
