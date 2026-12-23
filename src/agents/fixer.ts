import { AttemptsLedger, TWO_STRIKE_LIMIT, type DetectedCrash } from "../attempts.js";
import type { NightShiftConfig } from "../config.js";
import type { GitManager } from "../git-manager.js";
import type { NightShiftLogger } from "../logger.js";
import { runTirionFix, type IssueFixExecutor } from "../tirion.js";
import { runLocalVerification } from "../verifier.js";
import type { ClassifiedIssue } from "./inspector.js";

export interface FixerRunResult {
  readonly crashesReconciled: readonly DetectedCrash[];
  readonly dirtyTreeCleanedOnStartup: boolean;
  readonly attempted: number;
  readonly committed: number;
  readonly failed: number;
  readonly skipped: number;
  readonly committedKeys: readonly string[];
  readonly failedKeys: readonly string[];
  readonly skippedKeys: readonly string[];
}

export async function runReluctantFixer(params: {
  readonly queue: readonly ClassifiedIssue[];
  readonly gitManager: GitManager;
  readonly attemptsLedger: AttemptsLedger;
  readonly config: NightShiftConfig;
  readonly logger: NightShiftLogger;
  readonly executor?: IssueFixExecutor;
  readonly ignoreExistingCommitKeys?: boolean;
  readonly onAfterCommit?: (issueKey: string, commitSha: string) => Promise<void> | void;
}): Promise<FixerRunResult> {
  const { gitManager, attemptsLedger, config, logger, onAfterCommit } = params;
  const executor = params.executor ?? runTirionFix;

  // Step 1: Crash recovery cleanup before touching anything
  const dirtyTreeCleanedOnStartup = await gitManager.hasDirtyTree();
  await gitManager.resetClean();
  if (dirtyTreeCleanedOnStartup) {
    logger.warn("fixer", "Detected dirty working tree on startup; ran git reset --hard HEAD && git clean -fd");
  }

  // Step 2: Reconcile orphaned 'started' entries in attempts.jsonl
  const crashesReconciled = attemptsLedger.reconcileOrphansOnStartup();
  for (const crash of crashesReconciled) {
    logger.warn("fixer", `Reconciled mid-attempt crash for ${crash.issueKey} (${crash.rule})`, {
      file: crash.file,
      startedAt: crash.startedAt,
    });
  }

  // Step 3: Read git log trailers — SOLE source of truth for 'done'
  const committedFixes = await gitManager.getCommittedFixes();
  const committedIssueKeys = new Set(
    committedFixes.map((c) => c.issueKey).filter((k): k is string => typeof k === "string" && k.length > 0),
  );

  let attempted = 0;
  let committed = 0;
  let failed = 0;
  let skipped = 0;
  const committedKeys: string[] = [];
  const failedKeys: string[] = [];
  const skippedKeys: string[] = [];

  for (const item of params.queue) {
    if (config.maxFixesPerRun !== undefined && attempted >= config.maxFixesPerRun) {
      logger.info("fixer", `Reached MAX_FIXES_PER_RUN (${config.maxFixesPerRun}); stopping fix loop`);
      break;
    }

    const { issue } = item;

    if (!params.ignoreExistingCommitKeys && committedIssueKeys.has(issue.key)) {
      logger.info("fixer", `Skipping ${issue.key}: already committed on night-shift branch`);
      continue;
    }

    if (attemptsLedger.isSkipped(issue.key)) {
      skipped += 1;
      skippedKeys.push(issue.key);
      logger.warn("fixer", `Skipping ${issue.key}: 2-strike limit reached ("gave up on this one")`);
      continue;
    }

    attempted += 1;
    attemptsLedger.append({
      issueKey: issue.key,
      rule: issue.rule,
      file: issue.file,
      status: "started",
    });

    logger.event("fixer", `Starting fix attempt for ${issue.key} (${issue.rule}) in ${issue.file}`, {
      category: item.category,
      humanReview: item.fixWithHumanReview,
    });

    const outcome = await executor(issue, {
      cloneDir: gitManager.cloneDir,
      runsDir: config.runsDir,
      config,
      logger,
    });

    if (!outcome.ok) {
      await gitManager.resetClean();
      const reason = outcome.error ?? `Executor failed (exit ${outcome.exitCode})`;
      attemptsLedger.append({
        issueKey: issue.key,
        rule: issue.rule,
        file: issue.file,
        status: "failed",
        reason,
      });
      failed += 1;
      failedKeys.push(issue.key);
      logger.warn("fixer", `Fix attempt failed for ${issue.key}; tree reset clean`, { reason });
      maybeMarkTwoStrikeSkip(attemptsLedger, issue.key, issue.rule, issue.file, logger, skippedKeys);
      continue;
    }

    // Check there is an actual diff before running full verification
    const guardBeforeVerify = await gitManager.checkProtectedPaths();
    if (!guardBeforeVerify.ok) {
      await gitManager.resetClean();
      const reason = `Protected-paths violation: ${guardBeforeVerify.violations.join(", ")}`;
      attemptsLedger.append({
        issueKey: issue.key,
        rule: issue.rule,
        file: issue.file,
        status: "rejected",
        reason,
      });
      failed += 1;
      failedKeys.push(issue.key);
      logger.warn("fixer", `Rejected ${issue.key}: ${reason}`);
      maybeMarkTwoStrikeSkip(attemptsLedger, issue.key, issue.rule, issue.file, logger, skippedKeys);
      continue;
    }

    if (guardBeforeVerify.changedFiles.length === 0) {
      await gitManager.resetClean();
      const reason = "No workspace diff produced by fixer";
      attemptsLedger.append({
        issueKey: issue.key,
        rule: issue.rule,
        file: issue.file,
        status: "failed",
        reason,
      });
      failed += 1;
      failedKeys.push(issue.key);
      logger.warn("fixer", `Fixer produced no changes for ${issue.key}`);
      maybeMarkTwoStrikeSkip(attemptsLedger, issue.key, issue.rule, issue.file, logger, skippedKeys);
      continue;
    }

    const verification = await runLocalVerification(gitManager);
    if (!verification.passed) {
      await gitManager.resetClean();
      const reason = `Verification failed: ${verification.errorSummary}`;
      attemptsLedger.append({
        issueKey: issue.key,
        rule: issue.rule,
        file: issue.file,
        status: "failed",
        reason,
      });
      failed += 1;
      failedKeys.push(issue.key);
      logger.warn("fixer", `Verification failed for ${issue.key}; tree reset clean`, {
        errorSummary: verification.errorSummary,
      });
      maybeMarkTwoStrikeSkip(attemptsLedger, issue.key, issue.rule, issue.file, logger, skippedKeys);
      continue;
    }

    try {
      const sha = await gitManager.commitFix(outcome.summary, issue.key, issue.rule);
      committedIssueKeys.add(issue.key);
      attemptsLedger.append({
        issueKey: issue.key,
        rule: issue.rule,
        file: issue.file,
        status: "finished",
        commitSha: sha,
      });
      committed += 1;
      committedKeys.push(issue.key);
      logger.event("fixer", `Committed verified fix for ${issue.key} as ${sha}`, {
        rule: issue.rule,
        file: issue.file,
        humanReview: item.fixWithHumanReview,
      });
      if (onAfterCommit) {
        await onAfterCommit(issue.key, sha);
      }
      // Polite pacing between real Tirion fixes to stay comfortably under provider RPM limits
      if (executor === runTirionFix) {
        await new Promise((resolve) => setTimeout(resolve, 10_000));
      }
    } catch (commitErr) {
      await gitManager.resetClean();
      const reason = `Git commit error: ${commitErr instanceof Error ? commitErr.message : String(commitErr)}`;
      attemptsLedger.append({
        issueKey: issue.key,
        rule: issue.rule,
        file: issue.file,
        status: "failed",
        reason,
      });
      failed += 1;
      failedKeys.push(issue.key);
      logger.error("fixer", `Commit failed for ${issue.key}`, { reason });
      maybeMarkTwoStrikeSkip(attemptsLedger, issue.key, issue.rule, issue.file, logger, skippedKeys);
    }
  }

  return {
    crashesReconciled,
    dirtyTreeCleanedOnStartup,
    attempted,
    committed,
    failed,
    skipped,
    committedKeys,
    failedKeys,
    skippedKeys,
  };
}

function maybeMarkTwoStrikeSkip(
  ledger: AttemptsLedger,
  issueKey: string,
  rule: string,
  file: string,
  logger: NightShiftLogger,
  skippedKeys: string[],
): void {
  const strikes = ledger.getStrikeCount(issueKey);
  if (strikes >= TWO_STRIKE_LIMIT) {
    const alreadySkipped = ledger.readAll().some((e) => e.issueKey === issueKey && e.status === "skipped");
    if (!alreadySkipped) {
      ledger.append({
        issueKey,
        rule,
        file,
        status: "skipped",
        reason: `gave up on this one after ${strikes} failed/crashed attempts`,
      });
      skippedKeys.push(issueKey);
      logger.warn("fixer", `Issue ${issueKey} hit 2-strike limit; marked as gave up on this one`);
    }
  }
}
