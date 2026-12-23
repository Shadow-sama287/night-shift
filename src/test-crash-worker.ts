import fs from "node:fs";
import path from "node:path";
import { loadConfig } from "./config.js";
import { NightShiftLogger } from "./logger.js";
import type { SonarSnapshot } from "./sonar.js";
import type { IssueFixExecutor } from "./tirion.js";
import { runNightShiftWorkflow } from "./workflow.js";

/**
 * Child-process worker launched by src/test-crash.ts to exercise the REAL
 * Night Shift Omega workflow across a real SIGKILL crash and restart.
 */
async function main(): Promise<void> {
  const runsDir = process.env.CRASH_TEST_RUNS_DIR;
  const cloneDir = process.env.CRASH_TEST_CLONE_DIR;
  const remoteUrl = process.env.CRASH_TEST_REMOTE_URL;
  const phase = process.env.CRASH_TEST_PHASE ?? "first";
  const callLogPath = process.env.CRASH_TEST_CALL_LOG;

  if (!runsDir || !cloneDir || !remoteUrl || !callLogPath) {
    throw new Error("Missing CRASH_TEST_* environment variables");
  }

  const config = loadConfig({
    runsDir,
    fixerCloneDir: cloneDir,
    targetRepoUrl: remoteUrl,
    dryRun: true,
    tickMinutes: 0.01,
    shiftHours: 0.01,
  });

  const logger = new NightShiftLogger(runsDir);

  const fixtureSnapshot: SonarSnapshot = {
    fetchedAt: new Date().toISOString(),
    reachable: true,
    org: "crash-test-org",
    projectKey: "crash-test-proj",
    qualityGate: { status: "ERROR", failedConditions: ["new_bugs=2"] },
    total: 2,
    issues: [
      {
        key: "CRASH-ISSUE-1",
        rule: "typescript:S7773",
        severity: "MAJOR",
        type: "CODE_SMELL",
        component: "crash-test-proj:src/math.ts",
        file: "src/math.ts",
        line: 2,
        message: "Prefer Number.isNaN over global isNaN.",
        effort: "5min",
        status: "OPEN",
        cleanCodeAttribute: "CONVENTIONAL",
      },
      {
        key: "CRASH-ISSUE-2",
        rule: "typescript:S2871",
        severity: "MAJOR",
        type: "BUG",
        component: "crash-test-proj:src/sort.ts",
        file: "src/sort.ts",
        line: 2,
        message: "Provide a compare function using localeCompare when sorting strings.",
        effort: "5min",
        status: "OPEN",
        cleanCodeAttribute: "COMPLETE",
      },
    ],
  };

  const controlledExecutor: IssueFixExecutor = async (issue, ctx) => {
    fs.appendFileSync(callLogPath, `${phase}:${issue.key}\n`, "utf8");

    if (issue.key === "CRASH-ISSUE-1") {
      const target = path.join(ctx.cloneDir, "src", "math.ts");
      const content = fs.readFileSync(target, "utf8");
      const fixed = content.replace("isNaN(value)", "Number.isNaN(value)");
      fs.writeFileSync(target, fixed, "utf8");
      return {
        ok: true,
        exitCode: 0,
        timedOut: false,
        durationMs: 25,
        summary: "Use Number.isNaN instead of global isNaN in src/math.ts",
      };
    }

    if (issue.key === "CRASH-ISSUE-2") {
      const target = path.join(ctx.cloneDir, "src", "sort.ts");
      if (phase === "first") {
        // Dirty both a tracked file AND create an untracked temp file, then pause for SIGKILL
        fs.writeFileSync(target, "// HALF-WRITTEN BROKEN EDIT BEFORE SIGKILL\nexport const broken = ;\n", "utf8");
        fs.writeFileSync(path.join(ctx.cloneDir, "untracked-crash-artifact.tmp"), "dirty\n", "utf8");
        process.stdout.write("READY_TO_KILL\n");
        await new Promise((resolve) => setTimeout(resolve, 60_000));
      }

      const content = fs.readFileSync(target, "utf8");
      const fixed = content.replace("[...items].sort()", "[...items].sort((a, b) => a.localeCompare(b))");
      fs.writeFileSync(target, fixed, "utf8");
      return {
        ok: true,
        exitCode: 0,
        timedOut: false,
        durationMs: 25,
        summary: "Provide localeCompare comparator to Array.prototype.sort in src/sort.ts",
      };
    }

    return {
      ok: false,
      exitCode: 1,
      timedOut: false,
      durationMs: 10,
      summary: "Unknown issue",
      error: `Unexpected issue key ${issue.key}`,
    };
  };

  const result = await runNightShiftWorkflow({
    config,
    logger,
    executor: controlledExecutor,
    initialSnapshot: fixtureSnapshot,
    disableLlm: true,
    forceFallbackReport: true,
    maxPatrolTicks: 1,
    skipLiveSonarPoll: true,
  });

  if (result.status !== "succeeded") {
    throw new Error(`Worker workflow ended with status ${result.status}`);
  }
  process.stdout.write("WORKER_COMPLETED\n");
}

main().catch((err) => {
  console.error("Crash test worker failed:", err instanceof Error ? err.message : String(err));
  process.exit(1);
});
