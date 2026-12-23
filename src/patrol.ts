import fs from "node:fs";
import path from "node:path";
import {
  DurableRunController,
  DurableRunDueTaskScheduler,
  OmegaRuntime,
  SqliteDurableRunStore,
  runDueOmegaDurableTaskSchedules,
  writeFileAtomicSync,
  type AgentSpec,
  type OmegaDurableTaskSchedule,
} from "@future-agi/omega-core";
import type { NightShiftConfig } from "./config.js";
import type { GitManager } from "./git-manager.js";
import type { NightShiftLogger } from "./logger.js";
import { execCommand } from "./process-utils.js";
import { fetchSonarSnapshot, loadSonarSnapshot, saveSonarSnapshot, type SonarIssue } from "./sonar.js";
import { runLocalVerification } from "./verifier.js";

export interface PatrolAuditRecord {
  readonly tickNumber: number;
  readonly timestamp: string;
  readonly epochId: string;
  readonly durableRunId: string | undefined;
  readonly sonarReachable: boolean;
  readonly newSonarIssuesCount: number;
  readonly upstreamDriftDetail: string;
  readonly verificationPassed: boolean;
  readonly verificationDetail: string;
  readonly outdatedPackages: readonly string[];
  readonly auditVulnerabilitiesTotal: number;
  readonly docsDriftItems: readonly string[];
  readonly trailerAuditIssues: readonly string[];
}

export interface PatrolSummary {
  readonly startedAt: string;
  readonly endedAt: string;
  readonly totalTicks: number;
  readonly latestAudit: PatrolAuditRecord | undefined;
  readonly audits: readonly PatrolAuditRecord[];
}

async function runReadOnlyNpmOutdated(cloneDir: string): Promise<string[]> {
  if (!fs.existsSync(path.join(cloneDir, "package.json"))) {
    return [];
  }
  const npmCmd = process.platform === "win32" ? "npm.cmd" : "npm";
  const res = await execCommand(npmCmd, ["outdated", "--json"], {
    cwd: cloneDir,
    timeoutMs: 30_000,
    scrubSecrets: true,
  });
  const text = res.stdout.trim();
  if (text.length === 0) {
    return [];
  }
  try {
    const parsed = JSON.parse(text) as Record<string, { readonly current?: string; readonly latest?: string }>;
    return Object.entries(parsed)
      .map(([pkg, info]) => `${pkg} (${info.current ?? "?"} -> ${info.latest ?? "?"})`)
      .sort((a, b) => a.localeCompare(b));
  } catch {
    return [];
  }
}

async function runReadOnlyNpmAudit(cloneDir: string): Promise<number> {
  if (!fs.existsSync(path.join(cloneDir, "package-lock.json"))) {
    return 0;
  }
  const npmCmd = process.platform === "win32" ? "npm.cmd" : "npm";
  const res = await execCommand(npmCmd, ["audit", "--json"], {
    cwd: cloneDir,
    timeoutMs: 30_000,
    scrubSecrets: true,
  });
  const text = res.stdout.trim();
  if (text.length === 0) {
    return 0;
  }
  try {
    const parsed = JSON.parse(text) as {
      readonly metadata?: { readonly vulnerabilities?: { readonly total?: number } };
    };
    const total = parsed.metadata?.vulnerabilities?.total;
    return typeof total === "number" && Number.isFinite(total) ? total : 0;
  } catch {
    return 0;
  }
}

function runReadOnlyDocsDriftCheck(cloneDir: string): string[] {
  const readmePath = path.join(cloneDir, "README.md");
  if (!fs.existsSync(readmePath)) {
    return [];
  }
  const readme = fs.readFileSync(readmePath, "utf8");
  const drift: string[] = [];

  const cliPath = path.join(cloneDir, "src", "cli.ts");
  if (fs.existsSync(cliPath)) {
    const cliSource = fs.readFileSync(cliPath, "utf8");
    const cmdMatches = cliSource.matchAll(/cmd\s*===\s*['"]([a-z0-9-]+)['"]/g);
    const seen = new Set<string>();
    for (const match of cmdMatches) {
      const cmd = match[1];
      if (!cmd || cmd === "help" || cmd === "--help" || seen.has(cmd)) {
        continue;
      }
      seen.add(cmd);
      if (!readme.includes(cmd)) {
        drift.push(`CLI command '${cmd}' in src/cli.ts is not mentioned in README.md`);
      }
    }
  }

  const dashPath = path.join(cloneDir, "src", "dashboard.ts");
  if (fs.existsSync(dashPath)) {
    const dashSource = fs.readFileSync(dashPath, "utf8");
    const routeMatches = dashSource.matchAll(/url\s*===\s*['"](\/api\/[a-z0-9-]+)['"]/g);
    const seenRoutes = new Set<string>();
    for (const match of routeMatches) {
      const route = match[1];
      if (!route || seenRoutes.has(route)) {
        continue;
      }
      seenRoutes.add(route);
      if (!readme.includes(route)) {
        drift.push(`Dashboard route '${route}' in src/dashboard.ts is not mentioned in README.md`);
      }
    }
  }

  return drift.sort((a, b) => a.localeCompare(b));
}

async function runCommitTrailerAudit(gitManager: GitManager, runsDir: string): Promise<string[]> {
  const findings: string[] = [];
  const commits = await gitManager.getCommittedFixes();
  const snapshot = loadSonarSnapshot(runsDir);
  const snapshotKeys = new Set((snapshot?.issues ?? []).map((i) => i.key));

  for (const commit of commits) {
    if (!commit.issueKey || !commit.rule) {
      findings.push(`Commit ${commit.sha} is missing Sonar-Issue or Sonar-Rule trailer.`);
    } else if (snapshotKeys.size > 0 && !snapshotKeys.has(commit.issueKey)) {
      findings.push(`Commit ${commit.sha} references issue '${commit.issueKey}' not in initial snapshot.`);
    }
  }
  return findings;
}

export function patrolSummaryPath(runsDir: string): string {
  return path.join(runsDir, "patrol-summary.json");
}

export function savePatrolSummary(runsDir: string, summary: PatrolSummary): void {
  fs.mkdirSync(runsDir, { recursive: true });
  writeFileAtomicSync(patrolSummaryPath(runsDir), `${JSON.stringify(summary, null, 2)}\n`);
}

export function loadPatrolSummary(runsDir: string): PatrolSummary | undefined {
  const filePath = patrolSummaryPath(runsDir);
  if (!fs.existsSync(filePath)) {
    return undefined;
  }
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8")) as PatrolSummary;
  } catch {
    return undefined;
  }
}

export async function runCookbook41Patrol(params: {
  readonly config: NightShiftConfig;
  readonly gitManager: GitManager;
  readonly logger: NightShiftLogger;
  readonly shiftEndTimeMs: number;
  readonly onNewSonarIssues?: (issues: readonly SonarIssue[]) => Promise<void>;
  readonly maxTicks?: number;
  readonly skipLiveSonarPoll?: boolean;
}): Promise<PatrolSummary> {
  const { config, gitManager, logger, shiftEndTimeMs, onNewSonarIssues, maxTicks, skipLiveSonarPoll } = params;
  const startedAt = new Date().toISOString();
  const existing = loadPatrolSummary(config.runsDir);
  const audits: PatrolAuditRecord[] = [...(existing?.audits ?? [])];

  const dbPath = path.join(config.runsDir, "patrol.sqlite");
  const store = await SqliteDurableRunStore.open(dbPath);
  const runtime = new OmegaRuntime();
  const controller = new DurableRunController({
    runtime,
    store,
  });

  const patrolAgentSpec: AgentSpec = {
    id: "night-shift-patrol",
    name: "Night Shift Patrol Worker",
    instructions: "Acknowledge scheduled Cookbook 41 patrol tick.",
    model: "echo",
    tools: [],
  };

  const scheduler = new DurableRunDueTaskScheduler({
    controller,
    maxAttempts: 1,
    resolveRun: (plan, context) => ({
      agent: patrolAgentSpec,
      input: {
        input: `Patrol tick for schedule ${plan.scheduleId} epoch ${plan.nextEpochId}`,
        metadata: {
          scheduleRunKey: context.scheduleRunKey,
          epochId: plan.nextEpochId,
        },
      },
      reason: `Cookbook 41 scheduled patrol tick (${plan.nextEpochId})`,
    }),
  });

  const tickIntervalMs = Math.max(500, Math.round(config.tickMinutes * 60_000));
  let lastRunAt = audits.length > 0 ? audits[audits.length - 1]?.timestamp : undefined;
  let lastEpochId = audits.length > 0 ? audits[audits.length - 1]?.epochId : undefined;
  let ticksThisSession = 0;

  try {
    while (true) {
      if (maxTicks !== undefined && ticksThisSession >= maxTicks) {
        break;
      }

      const nowMs = Date.now();
      if (ticksThisSession > 0 && nowMs >= shiftEndTimeMs) {
        logger.info("patrol", "Shift window elapsed; ending Cookbook 41 patrol loop");
        break;
      }

      const schedule: OmegaDurableTaskSchedule = {
        scheduleId: "night-shift-patrol-schedule",
        taskId: "night-shift-patrol",
        cadence: "interval",
        intervalMs: tickIntervalMs,
        ...(lastRunAt ? { lastRunAt } : {}),
        ...(lastEpochId ? { lastEpochId } : {}),
        epochPrefix: "patrol",
      };

      const dueReceipt = await runDueOmegaDurableTaskSchedules({
        schedules: [schedule],
        queue: scheduler,
        now: new Date(nowMs).toISOString(),
        force: ticksThisSession === 0 && !lastRunAt,
      });

      const firstRecord = dueReceipt.records[0];
      if (dueReceipt.counts.queued > 0 && firstRecord) {
        const dispatched = await controller.dispatchNext();
        const epochId = firstRecord.nextEpochId;
        const tickNumber = audits.length + 1;
        const tickTimestamp = new Date().toISOString();

        logger.event("patrol", `Executing Cookbook 41 patrol tick #${tickNumber} (${epochId})`, {
          durableRunId: dispatched?.id ?? null,
        });

        // 1. Re-poll SonarQube Cloud API on main for new/changed issues
        let sonarReachable = false;
        let newSonarIssuesCount = 0;
        if (!skipLiveSonarPoll) {
          const priorSnapshot = loadSonarSnapshot(config.runsDir);
          const knownKeys = new Set((priorSnapshot?.issues ?? []).map((i) => i.key));
          const fresh = await fetchSonarSnapshot(config, logger);
          sonarReachable = fresh.reachable;
          if (fresh.reachable) {
            const newlyAppeared = fresh.issues.filter((i) => !knownKeys.has(i.key));
            newSonarIssuesCount = newlyAppeared.length;
            if (newlyAppeared.length > 0) {
              saveSonarSnapshot(config.runsDir, fresh);
              logger.event("patrol", `Detected ${newlyAppeared.length} new SonarQube issue(s) on main; routing to Inspector/Fixer`);
              if (onNewSonarIssues) {
                await onNewSonarIssues(newlyAppeared);
              }
            }
          }
        }

        // 2. git fetch origin main (check upstream drift without altering local main)
        const drift = await gitManager.getUpstreamMainDrift();

        // 3. Re-run local verification (tsc, CLI + dashboard smoke tests, doctor)
        const verify = await runLocalVerification(gitManager);

        // 4. Read-only npm outdated & npm audit
        const [outdatedPackages, auditVulnerabilitiesTotal] = await Promise.all([
          runReadOnlyNpmOutdated(gitManager.cloneDir),
          runReadOnlyNpmAudit(gitManager.cloneDir),
        ]);

        // 5. Read-only docs-drift check + commit-trailer audit
        const docsDriftItems = runReadOnlyDocsDriftCheck(gitManager.cloneDir);
        const trailerAuditIssues = await runCommitTrailerAudit(gitManager, config.runsDir);

        const auditRecord: PatrolAuditRecord = {
          tickNumber,
          timestamp: tickTimestamp,
          epochId,
          durableRunId: dispatched?.id,
          sonarReachable,
          newSonarIssuesCount,
          upstreamDriftDetail: drift.detail,
          verificationPassed: verify.passed,
          verificationDetail: verify.passed
            ? "tsc + CLI smoke + dashboard smoke + doctor PASS"
            : verify.errorSummary,
          outdatedPackages,
          auditVulnerabilitiesTotal,
          docsDriftItems,
          trailerAuditIssues,
        };

        audits.push(auditRecord);
        lastRunAt = tickTimestamp;
        lastEpochId = epochId;
        ticksThisSession += 1;

        if (dispatched?.id) {
          await store.checkpoint(dispatched.id, {
            status: "succeeded",
            reason: `Patrol tick #${tickNumber} completed`,
            metadata: {
              verificationPassed: verify.passed,
              newSonarIssuesCount,
              outdatedCount: outdatedPackages.length,
              docsDriftCount: docsDriftItems.length,
            },
          });
        }

        logger.info("patrol", `Patrol tick #${tickNumber} complete`, {
          verificationPassed: verify.passed,
          upstreamDrift: drift.detail,
          outdatedCount: outdatedPackages.length,
          auditVulns: auditVulnerabilitiesTotal,
          docsDriftCount: docsDriftItems.length,
          trailerIssues: trailerAuditIssues.length,
        });

        savePatrolSummary(config.runsDir, {
          startedAt: existing?.startedAt ?? startedAt,
          endedAt: tickTimestamp,
          totalTicks: audits.length,
          latestAudit: auditRecord,
          audits,
        });
      }

      if (maxTicks !== undefined && ticksThisSession >= maxTicks) {
        break;
      }

      const remainingMs = shiftEndTimeMs - Date.now();
      if (remainingMs <= 0) {
        break;
      }

      const sleepMs = Math.min(tickIntervalMs, remainingMs);
      logger.info("patrol", `Sleeping ${Math.round(sleepMs / 1000)}s until next Cookbook 41 patrol tick`);
      await new Promise((resolve) => setTimeout(resolve, sleepMs));
    }
  } finally {
    store.close();
  }

  const finalSummary: PatrolSummary = {
    startedAt: existing?.startedAt ?? startedAt,
    endedAt: new Date().toISOString(),
    totalTicks: audits.length,
    latestAudit: audits[audits.length - 1],
    audits,
  };
  savePatrolSummary(config.runsDir, finalSummary);
  return finalSummary;
}
