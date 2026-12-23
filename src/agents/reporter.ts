import fs from "node:fs";
import path from "node:path";
import { createProviderFromModel, runAgent, writeFileAtomicSync } from "@future-agi/omega-core";
import { AttemptsLedger } from "../attempts.js";
import {
  generateAudioHandover,
  writeHandoverHtmlViewer,
  type AudioHandoverResult,
} from "../audio-handover.js";
import type { NightShiftConfig } from "../config.js";
import type { CommittedFixRecord, GitManager } from "../git-manager.js";
import type { NightShiftLogger } from "../logger.js";
import { loadPatrolSummary, type PatrolAuditRecord } from "../patrol.js";
import type { PrOutcome } from "../pr.js";
import { loadSonarSnapshot } from "../sonar.js";
import { loadInspectionPlan } from "./inspector.js";

export interface MorningReportFacts {
  readonly generatedAt: string;
  readonly shiftStatus: "COMPLETED" | "SHIFT ABORTED";
  readonly abortDetail: string | undefined;
  readonly windowStart: string;
  readonly windowEnd: string;
  readonly totalElapsedFormatted: string;
  readonly activeFixingDurationFormatted: string;
  readonly patrolDurationFormatted: string;
  readonly patrolTickCount: number;
  readonly snapshotReachable: boolean;
  readonly totalIssuesInSnapshot: number;
  readonly sonarConfirmedFixes: readonly CommittedFixRecord[];
  readonly locallyVerifiedFixes: readonly CommittedFixRecord[];
  readonly fixedKeys: readonly string[];
  readonly gaveUpSkipped: ReadonlyArray<{ readonly issueKey: string; readonly rule: string; readonly file: string; readonly reason: string }>;
  readonly untouchedCount: number;
  readonly sensitiveHumanReviewFixes: ReadonlyArray<{ readonly issueKey: string; readonly rule: string; readonly file: string; readonly sha: string }>;
  readonly crashesDetected: ReadonlyArray<{ readonly issueKey: string; readonly file: string; readonly timestamp: string }>;
  readonly restartsDetected: number;
  readonly filesFixedMoreThanOnce: ReadonlyArray<{ readonly file: string; readonly count: number }>;
  readonly prOutcome: PrOutcome | undefined;
  readonly latestPatrolAudit: PatrolAuditRecord | undefined;
}

export interface CommentaryVerificationResult {
  readonly valid: boolean;
  readonly unknownTokens: readonly string[];
  readonly rawDigitsFound: readonly string[];
  readonly profanityFound: readonly string[];
  readonly malformedBraces: boolean;
}

export interface MorningReportResult {
  readonly facts: MorningReportFacts;
  readonly markdown: string;
  readonly usedFallback: boolean;
  readonly fallbackReason?: string;
  readonly audio: AudioHandoverResult;
  readonly htmlViewerPath: string;
}

const PROFANITY_REGEX = /\b(fuck|fucking|fucked|shit|shitty|bitch|asshole|bastard|damn|crap|hell)\b/gi;

function formatDurationMs(ms: number): string {
  const safeMs = Math.max(0, Math.round(ms));
  const totalSeconds = Math.floor(safeMs / 1000);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  if (hours > 0) {
    return `${hours}h ${minutes}m ${seconds}s`;
  }
  if (minutes > 0) {
    return `${minutes}m ${seconds}s`;
  }
  return `${seconds}s`;
}

function parseLogEntries(runsDir: string): {
  readonly firstTs: string | undefined;
  readonly lastTs: string | undefined;
  readonly lastStep: string | undefined;
  readonly shiftStartedCount: number;
  readonly shiftCompleted: boolean;
  readonly fixerFirstTs: string | undefined;
  readonly fixerLastTs: string | undefined;
  readonly patrolFirstTs: string | undefined;
  readonly patrolLastTs: string | undefined;
} {
  const logPath = path.join(runsDir, "night-shift.log");
  if (!fs.existsSync(logPath)) {
    return {
      firstTs: undefined,
      lastTs: undefined,
      lastStep: undefined,
      shiftStartedCount: 0,
      shiftCompleted: false,
      fixerFirstTs: undefined,
      fixerLastTs: undefined,
      patrolFirstTs: undefined,
      patrolLastTs: undefined,
    };
  }

  const lines = fs.readFileSync(logPath, "utf8").split(/\r?\n/);
  let firstTs: string | undefined;
  let lastTs: string | undefined;
  let lastStep: string | undefined;
  let shiftStartedCount = 0;
  let shiftCompleted = false;
  let fixerFirstTs: string | undefined;
  let fixerLastTs: string | undefined;
  let patrolFirstTs: string | undefined;
  let patrolLastTs: string | undefined;

  const lineRegex = /^\[([^\]]+)\]\s+\[([^\]]+)\]\s+\[([^\]]+)\]\s+(.*)$/;
  for (const line of lines) {
    const match = lineRegex.exec(line);
    if (!match) {
      continue;
    }
    const ts = match[1];
    const step = match[3];
    const msg = match[4] ?? "";
    if (!firstTs) firstTs = ts;
    lastTs = ts;
    lastStep = step;

    if (step === "workflow" && msg.includes("Night Shift workflow starting")) {
      shiftStartedCount += 1;
    }
    if (step === "workflow" && (msg.includes("Night Shift workflow completed") || msg.includes("Entering handover report"))) {
      shiftCompleted = true;
    }
    if (step === "fixer" || step === "tirion") {
      if (!fixerFirstTs) fixerFirstTs = ts;
      fixerLastTs = ts;
    }
    if (step === "patrol") {
      if (!patrolFirstTs) patrolFirstTs = ts;
      patrolLastTs = ts;
    }
  }

  return {
    firstTs,
    lastTs,
    lastStep,
    shiftStartedCount,
    shiftCompleted,
    fixerFirstTs,
    fixerLastTs,
    patrolFirstTs,
    patrolLastTs,
  };
}

function loadPrOutcome(runsDir: string): PrOutcome | undefined {
  const filePath = path.join(runsDir, "pr-result.json");
  if (!fs.existsSync(filePath)) {
    return undefined;
  }
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8")) as PrOutcome;
  } catch {
    return undefined;
  }
}

export async function computeMorningReportFacts(params: {
  readonly runsDir: string;
  readonly gitManager?: GitManager;
  readonly markCompleted?: boolean;
}): Promise<MorningReportFacts> {
  const { runsDir, gitManager, markCompleted } = params;
  const generatedAt = new Date().toISOString();
  const snapshot = loadSonarSnapshot(runsDir);
  const plan = loadInspectionPlan(runsDir);
  const patrol = loadPatrolSummary(runsDir);
  const prOutcome = loadPrOutcome(runsDir);
  const ledger = new AttemptsLedger(runsDir);
  const reconciled = ledger.reconcile();
  const logInfo = parseLogEntries(runsDir);

  let committedFixes: CommittedFixRecord[] = [];
  if (gitManager) {
    try {
      committedFixes = await gitManager.getCommittedFixes();
    } catch {
      committedFixes = [];
    }
  } else {
    // Standalone report fallback when the clone directory is absent (e.g. archived runs/)
    committedFixes = reconciled.entries
      .filter((e) => e.status === "finished" && typeof e.commitSha === "string")
      .map((e) => ({
        sha: e.commitSha ?? "unknown",
        timestamp: e.timestamp,
        subject: `fix(sonar): ${e.rule} in ${e.file}`,
        issueKey: e.issueKey,
        rule: e.rule,
        files: [e.file],
      }));
  }

  const windowStart = logInfo.firstTs ?? snapshot?.fetchedAt ?? generatedAt;
  const windowEnd = markCompleted ? generatedAt : (logInfo.lastTs ?? generatedAt);
  const totalElapsedMs = Date.parse(windowEnd) - Date.parse(windowStart);

  const activeFixingMs =
    logInfo.fixerFirstTs && logInfo.fixerLastTs
      ? Date.parse(logInfo.fixerLastTs) - Date.parse(logInfo.fixerFirstTs)
      : 0;
  const patrolMs =
    logInfo.patrolFirstTs && logInfo.patrolLastTs
      ? Date.parse(logInfo.patrolLastTs) - Date.parse(logInfo.patrolFirstTs)
      : 0;

  // Overnight fixes land on night-shift branch (SonarQube Automatic Analysis only scans main/PRs)
  const sonarConfirmedFixes: CommittedFixRecord[] = [];
  const locallyVerifiedFixes = committedFixes;

  const fixedKeys = committedFixes
    .map((c) => c.issueKey)
    .filter((k): k is string => typeof k === "string" && k.length > 0);
  const fixedKeySet = new Set(fixedKeys);

  // Build gave-up / skipped list from attempts ledger
  const gaveUpSkipped: Array<{ issueKey: string; rule: string; file: string; reason: string }> = [];
  for (const [issueKey, reason] of reconciled.skippedIssues.entries()) {
    if (fixedKeySet.has(issueKey)) {
      continue;
    }
    const sampleEntry = reconciled.entries.find((e) => e.issueKey === issueKey);
    gaveUpSkipped.push({
      issueKey,
      rule: sampleEntry?.rule ?? "unknown",
      file: sampleEntry?.file ?? "unknown",
      reason,
    });
  }

  const totalInSnapshot = snapshot?.issues.length ?? 0;
  const untouchedCount = Math.max(0, totalInSnapshot - fixedKeySet.size - gaveUpSkipped.length);

  // Sensitive human-review fixes (path traversal in src/cli.ts or marked by Inspector)
  const reviewKeySet = new Set(
    (plan?.queue ?? []).filter((q) => q.fixWithHumanReview).map((q) => q.issue.key),
  );
  const sensitiveHumanReviewFixes = committedFixes
    .filter((c) => {
      if (c.issueKey && reviewKeySet.has(c.issueKey)) {
        return true;
      }
      return c.files.some((f) => f.replaceAll("\\", "/").endsWith("src/cli.ts"));
    })
    .map((c) => ({
      issueKey: c.issueKey ?? "unknown",
      rule: c.rule ?? "unknown",
      file: c.files[0] ?? "src/cli.ts",
      sha: c.sha,
    }));

  // Crashes detected (both unclosed starts and recorded crashed_mid_attempt failures)
  const crashList: Array<{ issueKey: string; file: string; timestamp: string }> = [];
  const seenCrashKeyTs = new Set<string>();
  for (const c of reconciled.crashedAttempts) {
    const sig = `${c.issueKey}@${c.startedAt}`;
    if (!seenCrashKeyTs.has(sig)) {
      seenCrashKeyTs.add(sig);
      crashList.push({ issueKey: c.issueKey, file: c.file, timestamp: c.startedAt });
    }
  }
  for (const e of reconciled.entries) {
    if (e.status === "failed" && e.reason?.includes("crashed_mid_attempt")) {
      const tsMatch = /started at ([^)]+)/.exec(e.reason);
      const ts = tsMatch?.[1] ?? e.timestamp;
      const sig = `${e.issueKey}@${ts}`;
      if (!seenCrashKeyTs.has(sig)) {
        seenCrashKeyTs.add(sig);
        crashList.push({ issueKey: e.issueKey, file: e.file, timestamp: ts });
      }
    }
  }

  // Files fixed more than once
  const fileCounts = new Map<string, number>();
  for (const commit of committedFixes) {
    for (const file of commit.files) {
      fileCounts.set(file, (fileCounts.get(file) ?? 0) + 1);
    }
  }
  const filesFixedMoreThanOnce = Array.from(fileCounts.entries())
    .filter(([, count]) => count > 1)
    .map(([file, count]) => ({ file, count }))
    .sort((a, b) => b.count - a.count || a.file.localeCompare(b.file));

  const isCompleted = Boolean(markCompleted || logInfo.shiftCompleted);
  const shiftStatus: MorningReportFacts["shiftStatus"] = isCompleted ? "COMPLETED" : "SHIFT ABORTED";
  const abortDetail = isCompleted
    ? undefined
    : `SHIFT ABORTED — died at ${logInfo.lastTs ?? "unknown timestamp"}, last step: ${logInfo.lastStep ?? "unknown"}`;

  const facts: MorningReportFacts = {
    generatedAt,
    shiftStatus,
    abortDetail,
    windowStart,
    windowEnd,
    totalElapsedFormatted: formatDurationMs(totalElapsedMs),
    activeFixingDurationFormatted: formatDurationMs(activeFixingMs),
    patrolDurationFormatted: formatDurationMs(patrolMs),
    patrolTickCount: patrol?.totalTicks ?? 0,
    snapshotReachable: snapshot?.reachable ?? false,
    totalIssuesInSnapshot: totalInSnapshot,
    sonarConfirmedFixes,
    locallyVerifiedFixes,
    fixedKeys,
    gaveUpSkipped,
    untouchedCount,
    sensitiveHumanReviewFixes,
    crashesDetected: crashList,
    restartsDetected: Math.max(0, logInfo.shiftStartedCount - 1),
    filesFixedMoreThanOnce,
    prOutcome,
    latestPatrolAudit: patrol?.latestAudit,
  };

  fs.mkdirSync(runsDir, { recursive: true });
  writeFileAtomicSync(
    path.join(runsDir, "morning-report.facts.json"),
    `${JSON.stringify(facts, null, 2)}\n`,
  );

  return facts;
}

export function buildFactTokens(facts: MorningReportFacts): Record<string, string> {
  const prSummary = facts.prOutcome
    ? facts.prOutcome.url
      ? `Draft PR ready: ${facts.prOutcome.url}`
      : `PR/push note: ${facts.prOutcome.error ?? facts.prOutcome.status}`
    : "No draft PR attempted yet";

  const multiFileSummary =
    facts.filesFixedMoreThanOnce.length > 0
      ? facts.filesFixedMoreThanOnce.map((f) => `${f.file} (${f.count} times)`).join(", ")
      : "none";

  const gaveUpSummary =
    facts.gaveUpSkipped.length > 0
      ? facts.gaveUpSkipped.map((g) => `${g.issueKey} in ${g.file} (${g.reason})`).join("; ")
      : "none";

  const humanReviewSummary =
    facts.sensitiveHumanReviewFixes.length > 0
      ? facts.sensitiveHumanReviewFixes.map((h) => `${h.file} [${h.rule}, commit ${h.sha}]`).join("; ")
      : "none";

  const crashSummary =
    facts.crashesDetected.length > 0
      ? facts.crashesDetected.map((c) => `${c.issueKey} at ${c.timestamp}`).join("; ")
      : "none";

  return {
    shift_status: facts.shiftStatus,
    window_start: facts.windowStart,
    window_end: facts.windowEnd,
    elapsed_duration: facts.totalElapsedFormatted,
    active_fixing_duration: facts.activeFixingDurationFormatted,
    patrol_duration: facts.patrolDurationFormatted,
    patrol_ticks: String(facts.patrolTickCount),
    total_snapshot_issues: String(facts.totalIssuesInSnapshot),
    fixed_count: String(facts.locallyVerifiedFixes.length + facts.sonarConfirmedFixes.length),
    sonar_confirmed_count: String(facts.sonarConfirmedFixes.length),
    locally_verified_count: String(facts.locallyVerifiedFixes.length),
    gave_up_count: String(facts.gaveUpSkipped.length),
    untouched_count: String(facts.untouchedCount),
    human_review_count: String(facts.sensitiveHumanReviewFixes.length),
    crash_count: String(facts.crashesDetected.length),
    restart_count: String(facts.restartsDetected),
    repeat_files: multiFileSummary,
    gave_up_list: gaveUpSummary,
    human_review_list: humanReviewSummary,
    crash_list: crashSummary,
    pr_status: prSummary,
    outdated_count: String(facts.latestPatrolAudit?.outdatedPackages.length ?? 0),
    audit_vulns_count: String(facts.latestPatrolAudit?.auditVulnerabilitiesTotal ?? 0),
    docs_drift_count: String(facts.latestPatrolAudit?.docsDriftItems.length ?? 0),
  };
}

export function verifyCommentaryTemplate(
  template: string,
  allowedTokens: Readonly<Record<string, string>>,
): CommentaryVerificationResult {
  const unknownTokens: string[] = [];
  const tokenRegex = /\{\{([a-zA-Z0-9_]+)\}\}/g;
  for (const match of template.matchAll(tokenRegex)) {
    const tokenName = match[1];
    if (tokenName && !Object.prototype.hasOwnProperty.call(allowedTokens, tokenName)) {
      unknownTokens.push(tokenName);
    }
  }

  const stripped = template.replace(tokenRegex, "");
  const malformedBraces = stripped.includes("{{") || stripped.includes("}}");

  const digitMatches = stripped.match(/\d+/g) ?? [];
  const profanityMatches = stripped.match(PROFANITY_REGEX) ?? [];

  const valid =
    unknownTokens.length === 0 &&
    digitMatches.length === 0 &&
    profanityMatches.length === 0 &&
    !malformedBraces &&
    template.trim().length > 0;

  return {
    valid,
    unknownTokens: Array.from(new Set(unknownTokens)),
    rawDigitsFound: digitMatches,
    profanityFound: Array.from(new Set(profanityMatches.map((m) => m.toLowerCase()))),
    malformedBraces,
  };
}

export function substituteFactTokens(
  template: string,
  tokens: Readonly<Record<string, string>>,
): string {
  return template.replace(/\{\{([a-zA-Z0-9_]+)\}\}/g, (_match, key: string) => {
    return Object.prototype.hasOwnProperty.call(tokens, key) ? (tokens[key] ?? "") : "";
  });
}

function renderStructuredSections(facts: MorningReportFacts, tldrProse: string, commentaryNote?: string): string {
  const lines: string[] = [];

  if (facts.shiftStatus === "SHIFT ABORTED" && facts.abortDetail) {
    lines.push(`# ${facts.abortDetail}`);
    lines.push("");
    lines.push("> **WARNING:** The overnight shift did not reach normal handover. This report was reconstructed directly from `runs/` artifacts and `git log night-shift`.");
    lines.push("");
  } else {
    lines.push("# Night Shift Morning Handover Report");
    lines.push("");
  }

  if (commentaryNote) {
    lines.push(`> *Note:* ${commentaryNote}`);
    lines.push("");
  }

  // 1. TL;DR Verdict
  lines.push("## 1. TL;DR Verdict");
  lines.push("");
  lines.push(tldrProse.trim());
  lines.push("");

  // 2. Needs Your Attention
  lines.push("## 2. Needs Your Attention");
  lines.push("");
  if (facts.sensitiveHumanReviewFixes.length > 0) {
    lines.push("### Sensitive Fixes (`needs human review`)");
    for (const item of facts.sensitiveHumanReviewFixes) {
      lines.push(`- \`${item.file}\` — \`${item.rule}\` (issue \`${item.issueKey}\`, commit \`${item.sha}\`) — **needs human review** before merging.`);
    }
    lines.push("");
  }
  if (facts.gaveUpSkipped.length > 0) {
    lines.push("### Gave Up On These (Two-Strike Skips)");
    for (const item of facts.gaveUpSkipped) {
      lines.push(`- \`${item.issueKey}\` (\`${item.rule}\` in \`${item.file}\`): ${item.reason}`);
    }
    lines.push("");
  }
  if (facts.prOutcome) {
    lines.push("### Draft PR Status");
    if (facts.prOutcome.url) {
      lines.push(`- Draft PR open on branch \`night-shift\`: ${facts.prOutcome.url}`);
    } else {
      lines.push(`- Draft PR not created (${facts.prOutcome.status}): ${facts.prOutcome.error ?? "no remote action"}`);
    }
    lines.push("");
  }
  if (
    facts.sensitiveHumanReviewFixes.length === 0 &&
    facts.gaveUpSkipped.length === 0 &&
    (!facts.prOutcome || Boolean(facts.prOutcome.url))
  ) {
    lines.push("- No critical blockers or two-strike skips require emergency triage.");
    lines.push("");
  }

  // 3. Fixes (Sonar-confirmed vs Locally Verified)
  lines.push("## 3. Fixes");
  lines.push("");
  lines.push(`### Sonar-Confirmed (${facts.sonarConfirmedFixes.length})`);
  if (facts.sonarConfirmedFixes.length === 0) {
    lines.push(
      facts.snapshotReachable
        ? "- None yet — SonarQube Cloud Automatic Analysis evaluates `main` and Pull Requests (not `night-shift` overnight). Re-analysis triggers on the draft PR."
        : "- None — locally verified only (Sonar API unreachable at handover).",
    );
  } else {
    for (const fix of facts.sonarConfirmedFixes) {
      lines.push(`- \`${fix.sha}\` ${fix.subject} (\`${fix.issueKey ?? "?"}\`, \`${fix.rule ?? "?"}\`)`);
    }
  }
  lines.push("");

  const localSuffix = facts.snapshotReachable ? "" : " (Sonar API unreachable)";
  lines.push(`### Locally Verified Only${localSuffix} (${facts.locallyVerifiedFixes.length})`);
  if (facts.locallyVerifiedFixes.length === 0) {
    lines.push("- Zero fixes were committed during this shift.");
  } else {
    for (const fix of facts.locallyVerifiedFixes) {
      const filesLabel = fix.files.length > 0 ? ` [${fix.files.join(", ")}]` : "";
      lines.push(`- \`${fix.sha}\` ${fix.subject} — \`${fix.issueKey ?? "?"}\` / \`${fix.rule ?? "?"}\`${filesLabel}`);
    }
  }
  lines.push("");

  // 4. Crashes & Restarts
  lines.push("## 4. Crashes & Restarts");
  lines.push("");
  lines.push(`- Process restarts observed in log: **${facts.restartsDetected}**`);
  lines.push(`- Mid-attempt crashes detected in \`attempts.jsonl\`: **${facts.crashesDetected.length}**`);
  for (const crash of facts.crashesDetected) {
    lines.push(`  - \`${crash.issueKey}\` in \`${crash.file}\` (started at \`${crash.timestamp}\`, died before completion)`);
  }
  if (facts.filesFixedMoreThanOnce.length > 0) {
    lines.push("- Files touched by multiple fix commits:");
    for (const f of facts.filesFixedMoreThanOnce) {
      lines.push(`  - \`${f.file}\`: ${f.count} commits`);
    }
  } else {
    lines.push("- Files fixed more than once: none.");
  }
  lines.push("");

  // 5. Patrol & Read-Only Audits
  lines.push("## 5. Patrol & Read-Only Audits");
  lines.push("");
  lines.push(`- Cookbook 41 scheduled patrol ticks completed: **${facts.patrolTickCount}**`);
  if (facts.latestPatrolAudit) {
    const a = facts.latestPatrolAudit;
    lines.push(`- Last tick (\`${a.timestamp}\`, epoch \`${a.epochId}\`):`);
    lines.push(`  - Upstream \`origin/main\` drift: ${a.upstreamDriftDetail}`);
    lines.push(`  - Verification re-check (\`tsc\` + CLI + dashboard + \`doctor\`): ${a.verificationPassed ? "PASS" : `FAIL (${a.verificationDetail})`}`);
    lines.push(`  - Read-only \`npm outdated\`: ${a.outdatedPackages.length > 0 ? a.outdatedPackages.join(", ") : "all packages current"}`);
    lines.push(`  - Read-only \`npm audit\`: ${a.auditVulnerabilitiesTotal} vulnerability finding(s)`);
    lines.push(`  - Docs-drift check: ${a.docsDriftItems.length > 0 ? a.docsDriftItems.join("; ") : "no drift detected"}`);
    lines.push(`  - Commit-trailer audit: ${a.trailerAuditIssues.length > 0 ? a.trailerAuditIssues.join("; ") : "all fix commits carry valid Sonar trailers"}`);
  } else {
    lines.push("- No patrol tick audit recorded yet.");
  }
  lines.push("");

  // 6. Full Timeline & Stats
  lines.push("## 6. Full Timeline & Stats");
  lines.push("");
  lines.push("| Metric | Value |");
  lines.push("| --- | --- |");
  lines.push(`| Shift Status | ${facts.shiftStatus} |`);
  lines.push(`| Window Start | \`${facts.windowStart}\` |`);
  lines.push(`| Window End | \`${facts.windowEnd}\` |`);
  lines.push(`| Total Elapsed | ${facts.totalElapsedFormatted} |`);
  lines.push(`| Active Fixing Duration | ${facts.activeFixingDurationFormatted} |`);
  lines.push(`| Patrol Duration | ${facts.patrolDurationFormatted} |`);
  lines.push(`| Patrol Ticks | ${facts.patrolTickCount} |`);
  lines.push(`| Snapshot Issues (Total) | ${facts.totalIssuesInSnapshot} |`);
  lines.push(`| Fixed (Sonar-Confirmed / Locally Verified) | ${facts.sonarConfirmedFixes.length} / ${facts.locallyVerifiedFixes.length} |`);
  lines.push(`| Gave Up / Two-Strike Skipped | ${facts.gaveUpSkipped.length} |`);
  lines.push(`| Untouched | ${facts.untouchedCount} |`);
  lines.push(`| Needs Human Review | ${facts.sensitiveHumanReviewFixes.length} |`);
  lines.push("");

  return `${lines.join("\n")}\n`;
}

export function renderDeterministicFallbackReport(
  facts: MorningReportFacts,
  reason: string,
): string {
  const totalFixed = facts.sonarConfirmedFixes.length + facts.locallyVerifiedFixes.length;
  const tldr = [
    `Shift status: **${facts.shiftStatus}** (${facts.totalElapsedFormatted} elapsed, ${facts.patrolTickCount} patrol tick(s)).`,
    `Committed **${totalFixed}** verified fix(es) out of **${facts.totalIssuesInSnapshot}** snapshot issue(s) (**${facts.sonarConfirmedFixes.length}** Sonar-confirmed, **${facts.locallyVerifiedFixes.length}** locally verified), skipped **${facts.gaveUpSkipped.length}** after two strikes, left **${facts.untouchedCount}** untouched, and survived **${facts.crashesDetected.length}** crash(es).`,
  ].join(" ");

  return renderStructuredSections(
    facts,
    tldr,
    `Deterministic plain-fact fallback report emitted (${reason}). All counts are computed directly from runs/ artifacts and git history.`,
  );
}

async function generateVerifiedSysadminCommentary(
  facts: MorningReportFacts,
  tokens: Readonly<Record<string, string>>,
  config: NightShiftConfig,
  logger?: NightShiftLogger,
): Promise<{ readonly prose?: string; readonly fallbackReason?: string }> {
  if (!config.geminiApiKey) {
    return { fallbackReason: "GEMINI_API_KEY not configured" };
  }

  const provider = createProviderFromModel(config.omegaModel, {
    apiKey: config.geminiApiKey,
  });

  const allowedKeys = Object.keys(tokens).sort((a, b) => a.localeCompare(b));
  const systemInstructions = [
    "You are Agent 3 (The Passive-Aggressive Handover Bot), an exhausted, grumpy, sarcastic, slightly rude night-shift sysadmin handing over the morning shift.",
    "STRICT RULES (violating ANY rule fails automated verification):",
    "1. ZERO profanity.",
    "2. Roast the codebase, the ungodly hour, and the operational chaos — NEVER insult the user personally.",
    "3. Reference ONLY events that actually happened according to the fact summary below. Never invent crashes, skips, or fixes that did not happen.",
    "4. NEVER output ANY raw digit characters (0-9) ANYWHERE in your response! Not even in words like '3 AM' (write 'the middle of the night' or 'before dawn'), not in bullet numbers, not in markdown headings.",
    "5. Whenever you mention ANY count, duration, timestamp, issue key, or metric, you MUST use ONLY these exact {{token}} placeholders:",
    allowedKeys.map((k) => `{{${k}}}`).join(", "),
    "6. Write a punchy two-to-three paragraph TL;DR handover monologue (plain prose paragraphs, no numbered lists).",
  ].join("\n");

  const factBrief = [
    `Facts context (for deciding what jokes apply — DO NOT copy any digits from here, use {{tokens}} instead!):`,
    `- Shift completed cleanly: ${facts.shiftStatus === "COMPLETED"}`,
    `- Any fixes committed: ${facts.locallyVerifiedFixes.length + facts.sonarConfirmedFixes.length > 0}`,
    `- Any two-strike skips: ${facts.gaveUpSkipped.length > 0}`,
    `- Any crashes recovered: ${facts.crashesDetected.length > 0}`,
    `- Any files fixed multiple times: ${facts.filesFixedMoreThanOnce.length > 0}`,
    `- Any sensitive fixes needing human review: ${facts.sensitiveHumanReviewFixes.length > 0}`,
    `- Any patrol ticks run: ${facts.patrolTickCount > 0}`,
    `- Draft PR created: ${Boolean(facts.prOutcome?.url)}`,
    "",
    "Write the sarcastic, brutally honest TL;DR handover monologue now using ONLY allowed {{token}} placeholders and ZERO raw digits.",
  ].join("\n");

  let lastPrompt = factBrief;
  let lastError = "LLM commentary failed verification";

  for (let attempt = 1; attempt <= 2; attempt += 1) {
    try {
      const output = await runAgent(
        {
          id: "passive-aggressive-handover-bot",
          name: "Passive-Aggressive Handover Bot",
          instructions: systemInstructions,
          model: provider.id,
          tools: [],
          temperature: 0.7,
        },
        lastPrompt,
        { providers: [provider] },
      );

      const rawText =
        typeof output.content === "string"
          ? output.content
          : output.content
              .map((part) => (part.type === "text" ? part.text : ""))
              .join("\n");
      const candidate = rawText.trim();
      const check = verifyCommentaryTemplate(candidate, tokens);
      if (check.valid) {
        logger?.info("reporter", `Sysadmin commentary passed strict zero-digit placeholder verification on attempt ${attempt}`);
        return { prose: substituteFactTokens(candidate, tokens) };
      }

      const mismatchParts: string[] = [];
      if (check.unknownTokens.length > 0) {
        mismatchParts.push(`Unknown tokens used: ${check.unknownTokens.join(", ")}`);
      }
      if (check.rawDigitsFound.length > 0) {
        mismatchParts.push(`Raw digits found (FORBIDDEN): ${check.rawDigitsFound.join(", ")}`);
      }
      if (check.profanityFound.length > 0) {
        mismatchParts.push(`Profanity found (FORBIDDEN): ${check.profanityFound.join(", ")}`);
      }
      if (check.malformedBraces) {
        mismatchParts.push("Malformed {{ or }} braces found");
      }
      lastError = mismatchParts.join("; ") || "Empty output";
      logger?.warn("reporter", `Commentary verification failed on attempt ${attempt}: ${lastError}`);

      lastPrompt = [
        factBrief,
        "",
        `Your previous draft FAILED automated verification with these exact errors:`,
        lastError,
        `Rewrite the entire monologue fixing EVERY error above. Remember: ZERO raw digits (0-9) anywhere outside {{token}} placeholders!`,
      ].join("\n");
    } catch (err) {
      lastError = `LLM call failed: ${err instanceof Error ? err.message : String(err)}`;
      logger?.warn("reporter", `Handover LLM call failed on attempt ${attempt}: ${lastError}`);
      break;
    }
  }

  return { fallbackReason: lastError };
}

export async function generateMorningReport(params: {
  readonly config: NightShiftConfig;
  readonly gitManager?: GitManager;
  readonly logger?: NightShiftLogger;
  readonly markCompleted?: boolean;
  readonly forceFallback?: boolean;
  readonly skipAudio?: boolean;
}): Promise<MorningReportResult> {
  const { config, gitManager, logger, markCompleted, forceFallback, skipAudio } = params;
  const facts = await computeMorningReportFacts({
    runsDir: config.runsDir,
    gitManager,
    markCompleted,
  });

  const tokens = buildFactTokens(facts);
  let markdown: string;
  let tldrForSpeech: string;
  let usedFallback = false;
  let fallbackReason: string | undefined;

  if (forceFallback) {
    usedFallback = true;
    fallbackReason = "requested deterministic fallback mode";
    markdown = renderDeterministicFallbackReport(facts, fallbackReason);
    const totalFixed = facts.sonarConfirmedFixes.length + facts.locallyVerifiedFixes.length;
    tldrForSpeech = `Shift status ${facts.shiftStatus}. Committed ${totalFixed} verified fixes out of ${facts.totalIssuesInSnapshot} snapshot issues, completed ${facts.patrolTickCount} patrol ticks, and survived ${facts.crashesDetected.length} crashes.`;
  } else {
    const commentary = await generateVerifiedSysadminCommentary(facts, tokens, config, logger);
    if (commentary.prose) {
      markdown = renderStructuredSections(facts, commentary.prose);
      tldrForSpeech = commentary.prose;
    } else {
      usedFallback = true;
      fallbackReason = commentary.fallbackReason ?? "commentary skipped";
      markdown = renderDeterministicFallbackReport(facts, fallbackReason);
      const totalFixed = facts.sonarConfirmedFixes.length + facts.locallyVerifiedFixes.length;
      tldrForSpeech = `Shift status ${facts.shiftStatus}. Committed ${totalFixed} verified fixes out of ${facts.totalIssuesInSnapshot} snapshot issues, completed ${facts.patrolTickCount} patrol ticks, and survived ${facts.crashesDetected.length} crashes.`;
    }
  }

  const reportPath = path.join(config.runsDir, "morning-report.md");
  writeFileAtomicSync(reportPath, markdown);

  const audio: AudioHandoverResult = skipAudio
    ? { generated: false, filePath: undefined, provider: "skipped" }
    : await generateAudioHandover({
        facts,
        tldrProse: tldrForSpeech,
        config,
        logger,
        forceOfflineSapi: forceFallback,
      });

  const htmlViewerPath = writeHandoverHtmlViewer({
    runsDir: config.runsDir,
    facts,
    markdown,
    audioResult: audio,
  });

  logger?.info("reporter", `Wrote Morning Report to ${reportPath}`, {
    usedFallback,
    shiftStatus: facts.shiftStatus,
    audioProvider: audio.provider,
    htmlViewerPath,
  });

  return {
    facts,
    markdown,
    usedFallback,
    ...(fallbackReason ? { fallbackReason } : {}),
    audio,
    htmlViewerPath,
  };
}
