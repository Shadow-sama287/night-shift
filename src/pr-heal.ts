import path from "node:path";
import { runReluctantFixer } from "./agents/fixer.js";
import { runGrumpyInspector } from "./agents/inspector.js";
import { generateMorningReport } from "./agents/reporter.js";
import { AttemptsLedger } from "./attempts.js";
import { loadConfig, type NightShiftConfig } from "./config.js";
import { GitManager, NIGHT_SHIFT_BRANCH } from "./git-manager.js";
import { NightShiftLogger } from "./logger.js";
import { execCommand } from "./process-utils.js";
import { fetchSonarPrSnapshot } from "./sonar.js";

export interface PrHealResult {
  readonly prNumber: number | undefined;
  readonly initialGate: string;
  readonly finalGate: string;
  readonly fixesCommitted: number;
  readonly remainingPrIssues: number;
}

async function detectOpenNightShiftPr(cloneDir: string): Promise<{ readonly number: number; readonly url: string } | undefined> {
  const res = await execCommand(
    "gh",
    ["pr", "list", "--head", NIGHT_SHIFT_BRANCH, "--json", "number,url", "--limit", "1"],
    { cwd: cloneDir, timeoutMs: 25_000, scrubSecrets: false },
  );
  if (res.exitCode !== 0 || !res.stdout.trim().startsWith("[")) {
    return undefined;
  }
  try {
    const parsed = JSON.parse(res.stdout.trim()) as Array<{ readonly number?: number; readonly url?: string }>;
    const first = parsed[0];
    if (first?.number && first.url) {
      return { number: first.number, url: first.url };
    }
  } catch {
    return undefined;
  }
  return undefined;
}

async function waitForPrSonarAnalysis(
  config: NightShiftConfig,
  prNumber: number,
  logger: NightShiftLogger,
  maxWaitMs = 90_000,
): Promise<ReturnType<typeof fetchSonarPrSnapshot>> {
  const deadline = Date.now() + maxWaitMs;
  let latest = await fetchSonarPrSnapshot(config, prNumber, logger);
  while (Date.now() < deadline) {
    if (latest.reachable && latest.qualityGate?.status === "OK") {
      return latest;
    }
    await new Promise((r) => setTimeout(r, 15_000));
    latest = await fetchSonarPrSnapshot(config, prNumber, logger);
  }
  return latest;
}

export async function runPrQualityGateHeal(params: {
  readonly config: NightShiftConfig;
  readonly gitManager: GitManager;
  readonly logger: NightShiftLogger;
  readonly maxRounds?: number;
}): Promise<PrHealResult> {
  const { config, gitManager, logger } = params;
  const maxRounds = params.maxRounds ?? 2;

  const pr = await detectOpenNightShiftPr(gitManager.cloneDir);
  if (!pr) {
    logger.warn("pr-heal", "No open PR found for branch night-shift; skipping PR Quality Gate healing");
    return {
      prNumber: undefined,
      initialGate: "NONE",
      finalGate: "NONE",
      fixesCommitted: 0,
      remainingPrIssues: 0,
    };
  }

  const attemptsLedger = new AttemptsLedger(config.runsDir);
  let snapshot = await fetchSonarPrSnapshot(config, pr.number, logger);
  const initialGate = snapshot.qualityGate?.status ?? "UNKNOWN";
  let totalCommitted = 0;

  for (let round = 1; round <= maxRounds; round += 1) {
    if (!snapshot.reachable) {
      logger.warn("pr-heal", `SonarCloud API unreachable for PR #${pr.number}; stopping heal loop`);
      break;
    }
    if (snapshot.qualityGate?.status === "OK" && snapshot.issues.length === 0) {
      logger.event("pr-heal", `PR #${pr.number} Quality Gate is GREEN (OK)!`);
      break;
    }

    logger.event(
      "pr-heal",
      `PR #${pr.number} Quality Gate is ${snapshot.qualityGate?.status ?? "ERROR"} with ${snapshot.issues.length} open PR issue(s); starting self-healing round ${round}`,
    );

    // For PR self-healing, SonarCloud is telling us these PR issues are STILL OPEN on HEAD,
    // so pass empty committedFixes to Inspector so previously attempted PR keys are re-remediated cleanly.
    const plan = await runGrumpyInspector({
      snapshot,
      committedFixes: [],
      attemptsLedger,
      config,
      logger,
    });

    if (plan.queue.length === 0) {
      logger.warn("pr-heal", "No remaining eligible PR issues to fix");
      break;
    }

    const fixResult = await runReluctantFixer({
      queue: plan.queue,
      gitManager,
      attemptsLedger,
      config,
      logger,
      ignoreExistingCommitKeys: true,
    });
    totalCommitted += fixResult.committed;

    if (fixResult.committed === 0) {
      logger.warn("pr-heal", "No new commits produced during PR heal round; stopping");
      break;
    }

    // Push updated night-shift branch (NEVER main) to trigger fresh SonarCloud PR re-analysis
    const branch = await gitManager.getCurrentBranch();
    if (branch !== NIGHT_SHIFT_BRANCH) {
      throw new Error(`Safety refusal: expected '${NIGHT_SHIFT_BRANCH}', found '${branch}'`);
    }
    const pushRes = await execCommand("git", ["push", "origin", NIGHT_SHIFT_BRANCH], {
      cwd: gitManager.cloneDir,
      timeoutMs: 60_000,
      scrubSecrets: false,
    });
    if (pushRes.exitCode !== 0) {
      logger.warn("pr-heal", `git push origin ${NIGHT_SHIFT_BRANCH} failed: ${pushRes.stderr.trim()}`);
      break;
    }
    logger.event("pr-heal", `Pushed ${fixResult.committed} PR self-heal commit(s) to ${NIGHT_SHIFT_BRANCH}; waiting for SonarCloud PR re-analysis...`);

    // Give SonarCloud ~20s to kick off analysis, then poll until OK or timeout
    await new Promise((r) => setTimeout(r, 20_000));
    snapshot = await waitForPrSonarAnalysis(config, pr.number, logger, 90_000);
  }

  // Refresh Morning Report + PR body after healing
  if (totalCommitted > 0) {
    const reportPath = path.join(config.runsDir, "morning-report.md");
    await generateMorningReport({
      config,
      gitManager,
      logger,
      markCompleted: true,
    });
    await execCommand("gh", ["pr", "edit", String(pr.number), "--body-file", reportPath], {
      cwd: gitManager.cloneDir,
      timeoutMs: 30_000,
      scrubSecrets: false,
    });
  }

  return {
    prNumber: pr.number,
    initialGate,
    finalGate: snapshot.qualityGate?.status ?? "UNKNOWN",
    fixesCommitted: totalCommitted,
    remainingPrIssues: snapshot.issues.length,
  };
}

const isDirectEntry = process.argv[1] && path.resolve(process.argv[1]).endsWith("pr-heal.ts");
if (isDirectEntry) {
  const config = loadConfig();
  const logger = new NightShiftLogger(config.runsDir);
  const gitManager = new GitManager(config.fixerCloneDir, config.targetRepoUrl, logger);
  gitManager
    .ensureCloneAndBranch()
    .then(() => runPrQualityGateHeal({ config, gitManager, logger }))
    .then((res) => {
      console.log("=== Night Shift PR Quality Gate Self-Heal Result ===");
      console.log(JSON.stringify(res, null, 2));
    })
    .catch((err) => {
      console.error("PR heal failed:", err instanceof Error ? err.message : String(err));
      process.exitCode = 1;
    });
}
