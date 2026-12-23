import fs from "node:fs";
import path from "node:path";
import {
  createOmega,
  defineWorkflow,
  inputStep,
  outputStep,
  tool,
  toolStep,
  writeFileAtomicSync,
  type AgentWorkflowCheckpoint,
  type AgentWorkflowRunOutput,
  type AgentWorkflowStepResult,
  type AgentWorkflowStreamEvent,
} from "@future-agi/omega-core";
import { runReluctantFixer } from "./agents/fixer.js";
import { loadInspectionPlan, runGrumpyInspector } from "./agents/inspector.js";
import { generateMorningReport } from "./agents/reporter.js";
import { AttemptsLedger } from "./attempts.js";
import type { NightShiftConfig } from "./config.js";
import { GitManager } from "./git-manager.js";
import { NightShiftLogger } from "./logger.js";
import { runCookbook41Patrol } from "./patrol.js";
import { pushAndOpenDraftPr } from "./pr.js";
import { runPrQualityGateHeal } from "./pr-heal.js";
import { fetchSonarSnapshot, loadSonarSnapshot, saveSonarSnapshot, type SonarSnapshot } from "./sonar.js";
import type { IssueFixExecutor } from "./tirion.js";

export interface SavedWorkflowCheckpoint {
  readonly workflowId: string;
  readonly savedAt: string;
  readonly shiftEndTimeMs: number;
  readonly checkpoint: AgentWorkflowCheckpoint;
  readonly steps: readonly AgentWorkflowStepResult[];
  readonly checkpoints: readonly AgentWorkflowCheckpoint[];
}

export interface NightShiftWorkflowOptions {
  readonly config: NightShiftConfig;
  readonly logger?: NightShiftLogger;
  readonly executor?: IssueFixExecutor;
  readonly initialSnapshot?: SonarSnapshot;
  readonly disableLlm?: boolean;
  readonly forceFallbackReport?: boolean;
  readonly maxPatrolTicks?: number;
  readonly skipLiveSonarPoll?: boolean;
  readonly onAfterCommit?: (issueKey: string, commitSha: string) => Promise<void> | void;
}

export function checkpointFilePath(runsDir: string): string {
  return path.join(runsDir, "workflow-checkpoint.json");
}

export function loadSavedCheckpoint(runsDir: string): SavedWorkflowCheckpoint | undefined {
  const filePath = checkpointFilePath(runsDir);
  if (!fs.existsSync(filePath)) {
    return undefined;
  }
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8")) as SavedWorkflowCheckpoint;
  } catch {
    return undefined;
  }
}

export function saveWorkflowCheckpointAtomic(runsDir: string, data: SavedWorkflowCheckpoint): void {
  fs.mkdirSync(runsDir, { recursive: true });
  writeFileAtomicSync(checkpointFilePath(runsDir), `${JSON.stringify(data, null, 2)}\n`);
}

export async function runNightShiftWorkflow(
  options: NightShiftWorkflowOptions,
): Promise<AgentWorkflowRunOutput> {
  const { config } = options;
  fs.mkdirSync(config.runsDir, { recursive: true });

  const logger = options.logger ?? new NightShiftLogger(config.runsDir);
  const gitManager = new GitManager(config.fixerCloneDir, config.targetRepoUrl, logger);
  const attemptsLedger = new AttemptsLedger(config.runsDir);

  const saved = loadSavedCheckpoint(config.runsDir);
  const canResume = Boolean(
    saved &&
      saved.checkpoint &&
      saved.checkpoint.phase !== "finished" &&
      saved.checkpoint.nextNodeIds.length > 0,
  );

  const shiftEndTimeMs =
    canResume && saved ? saved.shiftEndTimeMs : Date.now() + Math.round(config.shiftHours * 3_600_000);

  logger.event("workflow", "Night Shift workflow starting", {
    resuming: canResume,
    dryRun: config.dryRunMode,
    tickMinutes: config.tickMinutes,
    shiftHours: config.shiftHours,
    cloneDir: config.fixerCloneDir,
  });

  // Always ensure clone & branch exist (needed on both fresh runs and crash resumes)
  await gitManager.ensureCloneAndBranch();

  const snapshotTool = tool({
    name: "night_shift_snapshot",
    description: "Snapshot open SonarQube issues on main into runs/issues.snapshot.json.",
    inputSchema: { type: "object", additionalProperties: true },
    annotations: { idempotent: true },
    execute: async () => {
      if (options.initialSnapshot) {
        saveSonarSnapshot(config.runsDir, options.initialSnapshot);
        logger.info("snapshot", `Loaded provided snapshot (${options.initialSnapshot.issues.length} issue(s))`);
        return {
          reachable: options.initialSnapshot.reachable,
          total: options.initialSnapshot.issues.length,
        };
      }
      const existing = loadSonarSnapshot(config.runsDir);
      if (existing && existing.issues.length > 0 && options.skipLiveSonarPoll) {
        return { reachable: existing.reachable, total: existing.issues.length };
      }
      const snapshot = await fetchSonarSnapshot(config, logger);
      saveSonarSnapshot(config.runsDir, snapshot);
      return { reachable: snapshot.reachable, total: snapshot.total };
    },
  });

  const inspectTool = tool({
    name: "night_shift_inspect",
    description: "Agent 1 (Grumpy Inspector): triage and prioritize open SonarQube issues.",
    inputSchema: { type: "object", additionalProperties: true },
    annotations: { idempotent: true },
    execute: async () => {
      const snapshot = loadSonarSnapshot(config.runsDir) ?? {
        fetchedAt: new Date().toISOString(),
        reachable: false,
        org: config.sonarOrg,
        projectKey: config.sonarProjectKey,
        qualityGate: undefined,
        total: 0,
        issues: [],
      };
      const committedFixes = await gitManager.getCommittedFixes();
      const plan = await runGrumpyInspector({
        snapshot,
        committedFixes,
        attemptsLedger,
        config,
        logger,
        disableLlm: options.disableLlm,
      });
      return {
        classifierMode: plan.classifierMode,
        queuedCount: plan.queue.length,
        alreadyCommittedCount: plan.alreadyCommittedCount,
        skippedTwoStrikeCount: plan.skippedTwoStrikeCount,
      };
    },
  });

  const fixTool = tool({
    name: "night_shift_fix",
    description: "Agent 2 (Reluctant Fixer): remediate queued issues with Tirion, local verifier, and Git commits.",
    inputSchema: { type: "object", additionalProperties: true },
    annotations: { idempotent: true },
    execute: async () => {
      let plan = loadInspectionPlan(config.runsDir);
      if (!plan) {
        const snapshot = loadSonarSnapshot(config.runsDir);
        if (snapshot) {
          plan = await runGrumpyInspector({
            snapshot,
            committedFixes: await gitManager.getCommittedFixes(),
            attemptsLedger,
            config,
            logger,
            disableLlm: options.disableLlm,
          });
        }
      }
      const result = await runReluctantFixer({
        queue: plan?.queue ?? [],
        gitManager,
        attemptsLedger,
        config,
        logger,
        executor: options.executor,
        onAfterCommit: options.onAfterCommit,
      });
      return {
        dirtyTreeCleanedOnStartup: result.dirtyTreeCleanedOnStartup,
        crashesReconciled: result.crashesReconciled.length,
        attempted: result.attempted,
        committed: result.committed,
        failed: result.failed,
        skipped: result.skipped,
      };
    },
  });

  const patrolTool = tool({
    name: "night_shift_patrol",
    description: "Cookbook 41 scheduled patrol loop using SqliteDurableRunStore and DurableRunDueTaskScheduler.",
    inputSchema: { type: "object", additionalProperties: true },
    annotations: { idempotent: true },
    execute: async () => {
      const summary = await runCookbook41Patrol({
        config,
        gitManager,
        logger,
        shiftEndTimeMs,
        maxTicks: options.maxPatrolTicks,
        skipLiveSonarPoll: options.skipLiveSonarPoll,
        onNewSonarIssues: async (newIssues) => {
          const freshSnapshot = loadSonarSnapshot(config.runsDir);
          if (!freshSnapshot) return;
          const committed = await gitManager.getCommittedFixes();
          const newPlan = await runGrumpyInspector({
            snapshot: { ...freshSnapshot, issues: newIssues, total: newIssues.length },
            committedFixes: committed,
            attemptsLedger,
            config,
            logger,
            disableLlm: options.disableLlm,
          });
          if (newPlan.queue.length > 0) {
            await runReluctantFixer({
              queue: newPlan.queue,
              gitManager,
              attemptsLedger,
              config,
              logger,
              executor: options.executor,
              onAfterCommit: options.onAfterCommit,
            });
          }
        },
      });
      return {
        totalTicks: summary.totalTicks,
        latestVerificationPassed: summary.latestAudit?.verificationPassed ?? true,
      };
    },
  });

  const reportTool = tool({
    name: "night_shift_report",
    description: "Agent 3 (Passive-Aggressive Handover Bot): compute facts and generate verified Morning Report.",
    inputSchema: { type: "object", additionalProperties: true },
    annotations: { idempotent: true },
    execute: async () => {
      logger.event("workflow", "Entering handover report generation");
      const report = await generateMorningReport({
        config,
        gitManager,
        logger,
        markCompleted: true,
        forceFallback: options.forceFallbackReport ?? options.disableLlm,
        skipAudio: options.disableLlm,
      });
      return {
        shiftStatus: report.facts.shiftStatus,
        usedFallback: report.usedFallback,
        fixedCount: report.facts.locallyVerifiedFixes.length + report.facts.sonarConfirmedFixes.length,
        audioGenerated: report.audio.generated,
      };
    },
  });

  const prTool = tool({
    name: "night_shift_pr",
    description: "Push night-shift branch (never main) and open/update Draft PR with Morning Report body.",
    inputSchema: { type: "object", additionalProperties: true },
    annotations: { idempotent: true },
    execute: async () => {
      const reportPath = path.join(config.runsDir, "morning-report.md");
      const outcome = await pushAndOpenDraftPr({
        config,
        gitManager,
        logger,
        reportFilePath: reportPath,
      });
      // If a real Draft PR is open, check SonarCloud PR Quality Gate and self-heal any remaining PR issues
      let healGate: string | null = null;
      if ((outcome.status === "created" || outcome.status === "updated") && !options.skipLiveSonarPoll) {
        await new Promise((r) => setTimeout(r, 25_000));
        const heal = await runPrQualityGateHeal({ config, gitManager, logger, maxRounds: 2 });
        healGate = heal.finalGate;
      } else if (outcome.status === "created" || outcome.status === "updated" || outcome.status === "failed") {
        await generateMorningReport({
          config,
          gitManager,
          logger,
          markCompleted: true,
          forceFallback: options.forceFallbackReport ?? options.disableLlm,
          skipAudio: options.disableLlm,
        });
      }
      return {
        status: outcome.status,
        url: outcome.url ?? null,
        error: outcome.error ?? null,
        prQualityGate: healGate,
      };
    },
  });

  const workflow = defineWorkflow({
    id: "night-shift-remediation",
    name: "Night Shift SonarQube Remediation Workflow",
    steps: [
      inputStep("start"),
      toolStep("snapshot", snapshotTool),
      toolStep("inspect", inspectTool),
      toolStep("fix", fixTool),
      toolStep("patrol", patrolTool),
      toolStep("report", reportTool),
      toolStep("pr", prTool),
      outputStep("done"),
    ],
  });

  const app = createOmega({
    tools: [snapshotTool, inspectTool, fixTool, patrolTool, reportTool, prTool],
  });

  const recordedSteps: AgentWorkflowStepResult[] = canResume && saved ? [...saved.steps] : [];
  const recordedCheckpoints: AgentWorkflowCheckpoint[] = canResume && saved ? [...saved.checkpoints] : [];

  const handleEvent = (event: AgentWorkflowStreamEvent): void => {
    if (event.kind === "workflow.step.finished" && event.step) {
      recordedSteps.push(event.step);
      logger.info("omega", `Step '${event.step.nodeId}' finished (${event.step.status})`);
    } else if (event.kind === "workflow.step.failed" && event.step) {
      recordedSteps.push(event.step);
      logger.error("omega", `Step '${event.step.nodeId}' failed: ${event.error ?? "unknown"}`);
    } else if (event.kind === "workflow.checkpointed" && event.checkpoint) {
      recordedCheckpoints.push(event.checkpoint);
      saveWorkflowCheckpointAtomic(config.runsDir, {
        workflowId: event.workflowId,
        savedAt: new Date().toISOString(),
        shiftEndTimeMs,
        checkpoint: event.checkpoint,
        steps: recordedSteps,
        checkpoints: recordedCheckpoints,
      });
      logger.info("omega", `Saved atomic checkpoint (phase=${event.checkpoint.phase}, next=${event.checkpoint.nextNodeIds.join(",") || "none"})`);
    }
  };

  let output: AgentWorkflowRunOutput;
  if (canResume && saved) {
    logger.event("workflow", `Resuming Omega workflow from checkpoint '${saved.checkpoint.id}'`, {
      nextNodes: saved.checkpoint.nextNodeIds.join(","),
    });
    output = await app.resumeWorkflow(
      workflow,
      { mode: "resume", dryRun: config.dryRunMode },
      {
        checkpoint: saved.checkpoint,
        previousSteps: saved.steps,
        previousCheckpoints: saved.checkpoints,
        onEvent: handleEvent,
      },
    );
  } else {
    output = await app.runWorkflow(
      workflow,
      { mode: "start", dryRun: config.dryRunMode },
      {
        onEvent: handleEvent,
      },
    );
  }

  logger.event("workflow", `Night Shift workflow completed with status '${output.status}'`);
  return output;
}
