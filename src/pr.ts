import fs from "node:fs";
import path from "node:path";
import { writeFileAtomicSync } from "@future-agi/omega-core";
import type { NightShiftConfig } from "./config.js";
import { NIGHT_SHIFT_BRANCH, type GitManager } from "./git-manager.js";
import type { NightShiftLogger } from "./logger.js";
import { execCommand } from "./process-utils.js";

export interface PrOutcome {
  readonly timestamp: string;
  readonly status: "created" | "updated" | "skipped_dry_run" | "skipped_no_commits" | "failed";
  readonly url?: string;
  readonly error?: string;
}

export async function pushAndOpenDraftPr(params: {
  readonly config: NightShiftConfig;
  readonly gitManager: GitManager;
  readonly logger: NightShiftLogger;
  readonly reportFilePath: string;
}): Promise<PrOutcome> {
  const { config, gitManager, logger, reportFilePath } = params;
  const timestamp = new Date().toISOString();

  const save = (outcome: PrOutcome): PrOutcome => {
    writeFileAtomicSync(
      path.join(config.runsDir, "pr-result.json"),
      `${JSON.stringify(outcome, null, 2)}\n`,
    );
    return outcome;
  };

  if (config.dryRunMode) {
    logger.info("pr", "DRY_RUN_MODE enabled; skipping git push and draft PR creation");
    return save({
      timestamp,
      status: "skipped_dry_run",
      error: "Skipped because DRY_RUN_MODE=true",
    });
  }

  const branch = await gitManager.getCurrentBranch();
  if (branch !== NIGHT_SHIFT_BRANCH) {
    const err = `Safety refusal: current branch is '${branch}', not '${NIGHT_SHIFT_BRANCH}'. Never pushing main.`;
    logger.error("pr", err);
    return save({ timestamp, status: "failed", error: err });
  }

  const commits = await gitManager.getCommittedFixes();
  if (commits.length === 0) {
    logger.info("pr", "No fix commits on night-shift branch; skipping push/PR");
    return save({
      timestamp,
      status: "skipped_no_commits",
      error: "No fix commits to open a draft PR for",
    });
  }

  // Push ONLY the night-shift branch (never main)
  const pushRes = await execCommand("git", ["push", "-u", "origin", NIGHT_SHIFT_BRANCH], {
    cwd: gitManager.cloneDir,
    timeoutMs: 60_000,
    scrubSecrets: false,
  });
  if (pushRes.exitCode !== 0) {
    const err = `git push origin ${NIGHT_SHIFT_BRANCH} failed: ${(pushRes.stderr || pushRes.stdout).trim().slice(0, 400)}`;
    logger.warn("pr", err);
    return save({ timestamp, status: "failed", error: err });
  }

  if (!fs.existsSync(reportFilePath)) {
    const err = `Report file not found at ${reportFilePath}`;
    logger.warn("pr", err);
    return save({ timestamp, status: "failed", error: err });
  }

  // Check if a PR already exists for night-shift
  const listRes = await execCommand(
    "gh",
    ["pr", "list", "--head", NIGHT_SHIFT_BRANCH, "--json", "number,url", "--limit", "1"],
    { cwd: gitManager.cloneDir, timeoutMs: 30_000, scrubSecrets: false },
  );

  if (listRes.exitCode === 0 && listRes.stdout.trim().startsWith("[")) {
    try {
      const existing = JSON.parse(listRes.stdout.trim()) as Array<{ readonly number?: number; readonly url?: string }>;
      const first = existing[0];
      if (first?.number && first.url) {
        const editRes = await execCommand(
          "gh",
          ["pr", "edit", String(first.number), "--body-file", reportFilePath],
          { cwd: gitManager.cloneDir, timeoutMs: 30_000, scrubSecrets: false },
        );
        if (editRes.exitCode === 0) {
          logger.event("pr", `Updated existing draft PR ${first.url}`);
          return save({ timestamp, status: "updated", url: first.url });
        }
        const err = `gh pr edit failed: ${(editRes.stderr || editRes.stdout).trim().slice(0, 400)}`;
        logger.warn("pr", err);
        return save({ timestamp, status: "failed", url: first.url, error: err });
      }
    } catch {
      // Proceed to create
    }
  }

  const createRes = await execCommand(
    "gh",
    [
      "pr",
      "create",
      "--draft",
      "--base",
      "main",
      "--head",
      NIGHT_SHIFT_BRANCH,
      "--title",
      "chore(night-shift): automated SonarQube remediation handover",
      "--body-file",
      reportFilePath,
    ],
    { cwd: gitManager.cloneDir, timeoutMs: 30_000, scrubSecrets: false },
  );

  if (createRes.exitCode !== 0) {
    const err = `gh pr create --draft failed: ${(createRes.stderr || createRes.stdout).trim().slice(0, 400)}`;
    logger.warn("pr", err);
    return save({ timestamp, status: "failed", error: err });
  }

  const url = createRes.stdout.trim().split(/\r?\n/).pop()?.trim();
  logger.event("pr", `Opened draft PR: ${url ?? "created"}`);
  return save({ timestamp, status: "created", url });
}
