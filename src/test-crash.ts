import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AttemptsLedger } from "./attempts.js";
import { GitManager } from "./git-manager.js";
import { NightShiftLogger } from "./logger.js";
import { execCommand, killProcessTree } from "./process-utils.js";

async function createFixtureGitRemote(baseDir: string): Promise<string> {
  const bareDir = path.join(baseDir, "origin.git");
  const seedDir = path.join(baseDir, "seed");
  fs.mkdirSync(bareDir, { recursive: true });
  fs.mkdirSync(path.join(seedDir, "src"), { recursive: true });

  await execCommand("git", ["init", "--bare", "-b", "main", bareDir]);
  await execCommand("git", ["init", "-b", "main"], { cwd: seedDir });
  await execCommand("git", ["config", "user.name", "Night Shift Test"], { cwd: seedDir });
  await execCommand("git", ["config", "user.email", "test@nightshift.local"], { cwd: seedDir });

  fs.writeFileSync(path.join(seedDir, ".gitignore"), "node_modules/\n", "utf8");
  fs.writeFileSync(
    path.join(seedDir, "package.json"),
    JSON.stringify({ name: "crash-fixture", version: "1.0.0", type: "module" }, null, 2),
    "utf8",
  );
  fs.writeFileSync(
    path.join(seedDir, "tsconfig.json"),
    JSON.stringify(
      {
        compilerOptions: {
          target: "ES2022",
          module: "NodeNext",
          moduleResolution: "NodeNext",
          strict: true,
          noEmit: true,
        },
        include: ["src/**/*.ts"],
      },
      null,
      2,
    ),
    "utf8",
  );
  fs.writeFileSync(
    path.join(seedDir, "src", "math.ts"),
    "export function checkNaN(value: number): boolean {\n  return isNaN(value);\n}\n",
    "utf8",
  );
  fs.writeFileSync(
    path.join(seedDir, "src", "sort.ts"),
    "export function sortNames(items: string[]): string[] {\n  return [...items].sort();\n}\n",
    "utf8",
  );

  // Copy local typescript binary symlink/check is handled by npx fallback or skip; link night-shift's node_modules/typescript?
  // Better: run tsc via night-shift's own node_modules/typescript by symlinking or copying? No, npx works too,
  // or create a minimal junction to night-shift/node_modules so tsc runs offline and fast!
  await execCommand("git", ["add", "-A"], { cwd: seedDir });
  await execCommand("git", ["commit", "-m", "chore: initial fixture"], { cwd: seedDir });
  await execCommand("git", ["remote", "add", "origin", bareDir], { cwd: seedDir });
  await execCommand("git", ["push", "-u", "origin", "main"], { cwd: seedDir });

  return bareDir;
}

function getTsxInvocation(projectRoot: string, scriptPath: string): {
  readonly command: string;
  readonly args: readonly string[];
} {
  const tsxCli = path.join(projectRoot, "node_modules", "tsx", "dist", "cli.mjs");
  if (fs.existsSync(tsxCli)) {
    return { command: process.execPath, args: [tsxCli, scriptPath] };
  }
  const npx = process.platform === "win32" ? "npx.cmd" : "npx";
  return { command: npx, args: ["tsx", scriptPath] };
}

async function runPullThePlugTest(): Promise<void> {
  const projectRoot = process.cwd();
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "night-shift-pull-plug-"));
  const runsDir = path.join(tempRoot, "runs");
  const cloneDir = path.join(tempRoot, "fixture-fixer");
  const callLogPath = path.join(tempRoot, "executor-calls.log");
  fs.mkdirSync(runsDir, { recursive: true });

  const workerScript = path.join(projectRoot, "src", "test-crash-worker.ts");
  const tsxInv = getTsxInvocation(projectRoot, workerScript);

  try {
    console.log("[test:crash] 1. Setting up isolated git remote + fixture repo...");
    const remoteUrl = await createFixtureGitRemote(tempRoot);

    // Pre-clone and attach node_modules junction so tsc runs offline instantly inside the fixture clone
    await execCommand("git", ["clone", remoteUrl, cloneDir]);
    await execCommand("git", ["config", "user.name", "Night Shift Test"], { cwd: cloneDir });
    await execCommand("git", ["config", "user.email", "test@nightshift.local"], { cwd: cloneDir });
    const targetNodeModules = path.join(cloneDir, "node_modules");
    const hostNodeModules = path.join(projectRoot, "node_modules");
    if (!fs.existsSync(targetNodeModules) && fs.existsSync(hostNodeModules)) {
      fs.symlinkSync(hostNodeModules, targetNodeModules, "junction");
    }

    const baseEnv: NodeJS.ProcessEnv = {
      ...process.env,
      CRASH_TEST_RUNS_DIR: runsDir,
      CRASH_TEST_CLONE_DIR: cloneDir,
      CRASH_TEST_REMOTE_URL: remoteUrl,
      CRASH_TEST_CALL_LOG: callLogPath,
    };

    console.log("[test:crash] 2. Launching workflow run #1 (will SIGKILL mid-step during CRASH-ISSUE-2)...");
    await new Promise<void>((resolve, reject) => {
      const child = spawn(tsxInv.command, [...tsxInv.args], {
        cwd: projectRoot,
        env: { ...baseEnv, CRASH_TEST_PHASE: "first" },
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      });

      let stdoutBuf = "";
      let stderrBuf = "";
      let killed = false;
      const timer = setTimeout(() => {
        killProcessTree(child);
        reject(new Error(`Run #1 timed out before READY_TO_KILL.\nSTDOUT:\n${stdoutBuf}\nSTDERR:\n${stderrBuf}`));
      }, 45_000);

      child.stdout.on("data", (chunk: Buffer) => {
        const text = chunk.toString("utf8");
        stdoutBuf += text;
        if (!killed && stdoutBuf.includes("READY_TO_KILL")) {
          killed = true;
          clearTimeout(timer);
          console.log("[test:crash]    -> Process reached mid-step on CRASH-ISSUE-2; sending SIGKILL!");
          killProcessTree(child);
          resolve();
        }
      });

      child.stderr.on("data", (chunk: Buffer) => {
        stderrBuf += chunk.toString("utf8");
      });

      child.on("exit", (code) => {
        if (!killed) {
          clearTimeout(timer);
          reject(new Error(`Run #1 exited unexpectedly (code ${String(code)}).\nSTDOUT:\n${stdoutBuf}\nSTDERR:\n${stderrBuf}`));
        }
      });
    });

    // Brief pause for Windows handle cleanup
    await new Promise((r) => setTimeout(r, 400));

    // Verify dirty state actually existed right after SIGKILL
    const untrackedBeforeRestart = fs.existsSync(path.join(cloneDir, "untracked-crash-artifact.tmp"));
    assert.equal(untrackedBeforeRestart, true, "Expected dirty untracked file to exist right after SIGKILL");

    const ledgerMidCrash = new AttemptsLedger(runsDir);
    const midReconcile = ledgerMidCrash.reconcile();
    assert.equal(
      midReconcile.crashedAttempts.some((c) => c.issueKey === "CRASH-ISSUE-2"),
      true,
      "Expected orphaned started attempt for CRASH-ISSUE-2 right after SIGKILL",
    );

    console.log("[test:crash] 3. Restarting workflow (run #2) to verify crash recovery & resume...");
    const run2 = await execCommand(tsxInv.command, [...tsxInv.args], {
      cwd: projectRoot,
      timeoutMs: 60_000,
      env: { ...baseEnv, CRASH_TEST_PHASE: "second" },
    });

    if (run2.exitCode !== 0 || !run2.stdout.includes("WORKER_COMPLETED")) {
      throw new Error(
        `Run #2 failed (exit ${run2.exitCode}).\nSTDOUT:\n${run2.stdout}\nSTDERR:\n${run2.stderr}`,
      );
    }

    // Assertion 1: Dirty tree was cleaned (including untracked file, while junction/ignored files survived)
    const untrackedAfterRestart = fs.existsSync(path.join(cloneDir, "untracked-crash-artifact.tmp"));
    assert.equal(untrackedAfterRestart, false, "Invariant 1 failed: dirty untracked file was NOT cleaned on restart");

    const silentLogger = new NightShiftLogger(runsDir, { silentStdout: true });
    const gitManager = new GitManager(cloneDir, remoteUrl, silentLogger);
    const dirtyAfterFinish = await gitManager.hasDirtyTree();
    assert.equal(dirtyAfterFinish, false, "Invariant 1 failed: working tree still dirty after completion");

    // Assertion 2: Crash was logged in attempts.jsonl
    const entries = ledgerMidCrash.readAll();
    const crashLogged = entries.some(
      (e) =>
        e.issueKey === "CRASH-ISSUE-2" &&
        e.status === "failed" &&
        (e.reason?.includes("crashed_mid_attempt") ?? false),
    );
    assert.equal(crashLogged, true, "Invariant 2 failed: crash was not reconciled/logged in attempts.jsonl");

    // Assertion 3: Already-committed work (CRASH-ISSUE-1) was NOT repeated
    const callLines = fs
      .readFileSync(callLogPath, "utf8")
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l.length > 0);
    const issue1Calls = callLines.filter((l) => l.endsWith(":CRASH-ISSUE-1"));
    assert.equal(
      issue1Calls.length,
      1,
      `Invariant 3 failed: CRASH-ISSUE-1 was executed ${issue1Calls.length} times (${callLines.join(", ")})`,
    );

    const commits = await gitManager.getCommittedFixes();
    const issue1Commits = commits.filter((c) => c.issueKey === "CRASH-ISSUE-1");
    const issue2Commits = commits.filter((c) => c.issueKey === "CRASH-ISSUE-2");
    assert.equal(issue1Commits.length, 1, "Invariant 3 failed: expected exactly 1 commit for CRASH-ISSUE-1");

    // Assertion 4: Remaining steps (CRASH-ISSUE-2 + patrol + Morning Report) completed
    assert.equal(issue2Commits.length, 1, "Invariant 4 failed: expected CRASH-ISSUE-2 to be committed on restart");
    assert.equal(
      fs.existsSync(path.join(runsDir, "patrol-summary.json")),
      true,
      "Invariant 4 failed: patrol-summary.json not written",
    );
    assert.equal(
      fs.existsSync(path.join(runsDir, "morning-report.md")),
      true,
      "Invariant 4 failed: morning-report.md not written",
    );
    assert.equal(
      fs.existsSync(path.join(runsDir, "morning-report.facts.json")),
      true,
      "Invariant 4 failed: morning-report.facts.json not written",
    );

    const facts = JSON.parse(
      fs.readFileSync(path.join(runsDir, "morning-report.facts.json"), "utf8"),
    ) as {
      readonly shiftStatus: string;
      readonly crashesDetected: readonly unknown[];
      readonly locallyVerifiedFixes: readonly unknown[];
      readonly patrolTickCount: number;
    };
    assert.equal(facts.shiftStatus, "COMPLETED", "Expected COMPLETED shiftStatus in facts JSON");
    assert.equal(facts.crashesDetected.length, 1, "Expected 1 detected crash in facts JSON");
    assert.equal(facts.locallyVerifiedFixes.length, 2, "Expected 2 locally verified fixes in facts JSON");
    assert.equal(facts.patrolTickCount, 1, "Expected 1 patrol tick in facts JSON");

    // Copy the test run artifacts into runs/test-crash-sample/ so `npm run report` can inspect them if desired
    const sampleOutDir = path.join(projectRoot, "runs", "crash-test-artifacts");
    fs.mkdirSync(sampleOutDir, { recursive: true });
    for (const file of [
      "night-shift.log",
      "attempts.jsonl",
      "issues.snapshot.json",
      "inspection-plan.json",
      "patrol-summary.json",
      "morning-report.facts.json",
      "morning-report.md",
    ]) {
      const src = path.join(runsDir, file);
      if (fs.existsSync(src)) {
        fs.copyFileSync(src, path.join(sampleOutDir, file));
      }
    }

    console.log("");
    console.log("=== PULL-THE-PLUG CRASH TEST: ALL 4 INVARIANTS PASSED ===");
    console.log("  [PASS] 1. Dirty tree from killed mid-step was cleaned (git reset --hard HEAD && git clean -fd)");
    console.log("  [PASS] 2. Mid-attempt SIGKILL crash detected and logged in attempts.jsonl");
    console.log(`  [PASS] 3. Already-committed CRASH-ISSUE-1 was NOT repeated (executor calls: ${callLines.join(" -> ")})`);
    console.log("  [PASS] 4. Remaining steps (CRASH-ISSUE-2, Cookbook 41 patrol tick, Morning Report) completed cleanly");
    console.log(`  Saved crash-test artifacts for report verification -> ${sampleOutDir}`);
  } finally {
    // Remove junction first before recursive delete so we never touch host node_modules
    const targetNodeModules = path.join(cloneDir, "node_modules");
    if (fs.existsSync(targetNodeModules)) {
      fs.rmSync(targetNodeModules, { recursive: false, force: true });
    }
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
}

runPullThePlugTest().catch((err) => {
  console.error("[test:crash] FAILED:", err instanceof Error ? err.message : String(err));
  process.exit(1);
});
