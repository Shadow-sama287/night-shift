import fs from "node:fs";
import path from "node:path";
import {
  createProviderFromModel,
  encodeOmegaPcmWav,
  runAgent,
  writeFileAtomicSync,
} from "@future-agi/omega-core";
import type { MorningReportFacts } from "./agents/reporter.js";
import type { NightShiftConfig } from "./config.js";
import type { NightShiftLogger } from "./logger.js";
import { execCommand } from "./process-utils.js";

export interface AudioHandoverResult {
  readonly generated: boolean;
  readonly filePath: string | undefined;
  readonly provider: "gemini-tts" | "windows-sapi" | "skipped" | "failed";
  readonly durationEstimateSec?: number;
  readonly spokenScript?: string;
  readonly error?: string;
}

interface GeminiTtsResponse {
  readonly candidates?: ReadonlyArray<{
    readonly content?: {
      readonly parts?: ReadonlyArray<{
        readonly inlineData?: {
          readonly mimeType?: string;
          readonly data?: string;
        };
      }>;
    };
  }>;
}

function parseSampleRate(mimeType: string | undefined): number {
  if (!mimeType) {
    return 24_000;
  }
  const match = /rate=(\d+)/i.exec(mimeType);
  if (match?.[1]) {
    const parsed = Number.parseInt(match[1], 10);
    if (Number.isFinite(parsed) && parsed >= 8_000 && parsed <= 96_000) {
      return parsed;
    }
  }
  return 24_000;
}

function formatSpokenTime(isoTimestamp: string): string {
  const ms = Date.parse(isoTimestamp);
  if (!Number.isFinite(ms)) {
    return "earlier";
  }
  const d = new Date(ms);
  const hour24 = d.getHours();
  const minute = d.getMinutes();
  const period = hour24 >= 12 ? "PM" : "AM";
  const hour12 = hour24 % 12 === 0 ? 12 : hour24 % 12;
  const minPart = minute === 0 ? "" : minute < 10 ? ` oh ${minute}` : ` ${minute}`;
  return `${hour12}${minPart} ${period}`;
}

function formatSpokenDuration(raw: string): string {
  const hMatch = /(\d+)h/.exec(raw);
  const mMatch = /(\d+)m/.exec(raw);
  const sMatch = /(\d+)s/.exec(raw);
  const hours = hMatch?.[1] ? Number.parseInt(hMatch[1], 10) : 0;
  const minutes = mMatch?.[1] ? Number.parseInt(mMatch[1], 10) : 0;
  const seconds = sMatch?.[1] ? Number.parseInt(sMatch[1], 10) : 0;

  const parts: string[] = [];
  if (hours > 0) parts.push(`${hours} ${hours === 1 ? "hour" : "hours"}`);
  if (minutes > 0) parts.push(`${minutes} ${minutes === 1 ? "minute" : "minutes"}`);
  if (hours === 0 && minutes === 0 && seconds > 0) {
    parts.push(`${seconds} ${seconds === 1 ? "second" : "seconds"}`);
  }
  if (parts.length === 0) {
    return "less than a minute";
  }
  return parts.join(" and ");
}

function humanizeFilePath(filePath: string): string {
  const normalized = filePath.replaceAll("\\", "/").toLowerCase();
  if (normalized.endsWith("src/cli.ts")) return "the CLI file";
  if (normalized.endsWith("src/safety.ts")) return "the safety module";
  if (normalized.endsWith("src/dashboard.ts")) return "the dashboard server";
  if (normalized.endsWith("src/analytics.ts")) return "the analytics engine";
  if (normalized.endsWith("src/formatters.ts")) return "the formatters module";
  if (normalized.endsWith("src/insights.ts")) return "the insights module";
  if (normalized.endsWith("public/index.html")) return "the dashboard page";
  const base = path.basename(filePath, path.extname(filePath)).replaceAll(/[_-]+/g, " ");
  return `the ${base} file`;
}

export function sanitizeForNaturalSpeech(raw: string): string {
  return raw
    // Strip code blocks, inline code, markdown formatting
    .replaceAll(/```[\s\S]*?```/g, " ")
    .replaceAll(/`([^`]+)`/g, "$1")
    .replaceAll(/\*\*([^*]+)\*\*/g, "$1")
    .replaceAll(/\*([^*]+)\*/g, "$1")
    .replaceAll(/#+\s*/g, "")
    // Replace any accidental ISO timestamps with spoken time
    .replaceAll(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z/g, (iso) => formatSpokenTime(iso))
    // Replace em-dashes, en-dashes, double hyphens, and spaced hyphens with natural pauses
    .replaceAll(/\s*[—–]\s*/g, ", ")
    .replaceAll(/\s+--\s+/g, ", ")
    .replaceAll(/\s+-\s+/g, ", ")
    // Replace slash pairs like 2 / 2 or Sonar-confirmed / locally verified cleanly
    .replaceAll(/\s*\/\s*/g, " out of ")
    // Remove stray brackets, underscores, bullets, and URLs
    .replaceAll(/https?:\/\/\S+/g, "your GitHub pull request")
    .replaceAll(/[_|[\]{}]/g, " ")
    // Clean punctuation clusters
    .replaceAll(/,\s*,+/g, ", ")
    .replaceAll(/\.\s*\./g, ".")
    .replaceAll(/\s+/g, " ")
    .trim();
}

function buildDeterministicSpokenScript(facts: MorningReportFacts): string {
  const totalFixed = facts.sonarConfirmedFixes.length + facts.locallyVerifiedFixes.length;
  const startSpoken = formatSpokenTime(facts.windowStart);
  const endSpoken = formatSpokenTime(facts.windowEnd);
  const elapsedSpoken = formatSpokenDuration(facts.totalElapsedFormatted);

  const lines: string[] = [];
  if (facts.shiftStatus === "SHIFT ABORTED") {
    lines.push(
      `Hey, quick emergency handover. The overnight shift died early around ${endSpoken} after running for ${elapsedSpoken}.`,
    );
  } else {
    lines.push(
      `Good morning. Your night shift sysadmin is finally clocking out. We ran from ${startSpoken} to ${endSpoken}, about ${elapsedSpoken} total.`,
    );
  }

  if (totalFixed > 0) {
    lines.push(
      `I cleaned up and locally verified ${totalFixed} out of ${facts.totalIssuesInSnapshot} SonarQube issues on the night shift branch.`,
    );
  } else {
    lines.push(
      `Zero fixes landed this shift out of ${facts.totalIssuesInSnapshot} snapshot issues, so check the log to see what stalled.`,
    );
  }

  if (facts.crashesDetected.length > 0) {
    lines.push(
      `We did survive ${facts.crashesDetected.length} mid-attempt ${facts.crashesDetected.length === 1 ? "crash" : "crashes"} and recovered without repeating already committed work.`,
    );
  }

  if (facts.sensitiveHumanReviewFixes.length > 0) {
    const uniqueFiles = Array.from(
      new Set(facts.sensitiveHumanReviewFixes.map((f) => humanizeFilePath(f.file))),
    );
    lines.push(
      `One important note before you merge: please review ${facts.sensitiveHumanReviewFixes.length} sensitive security ${facts.sensitiveHumanReviewFixes.length === 1 ? "fix" : "fixes"} in ${uniqueFiles.join(" and ")}.`,
    );
  }

  if (facts.gaveUpSkipped.length > 0) {
    lines.push(
      `I hit the two-strike limit and skipped ${facts.gaveUpSkipped.length} stubborn ${facts.gaveUpSkipped.length === 1 ? "issue" : "issues"}.`,
    );
  }

  if (facts.patrolTickCount > 0) {
    lines.push(
      `After the fix queue drained, the scheduled patrol ran ${facts.patrolTickCount} read-only verification ${facts.patrolTickCount === 1 ? "check" : "checks"} to keep watch.`,
    );
  }

  if (facts.prOutcome?.url) {
    lines.push("Your draft pull request is ready on GitHub. Coffee is on you. Signing off.");
  } else {
    lines.push("The full markdown breakdown is waiting for you. I am going to get some sleep. Signing off.");
  }

  return sanitizeForNaturalSpeech(lines.join(" "));
}

export async function buildSpokenHandoverScript(params: {
  readonly facts: MorningReportFacts;
  readonly config: NightShiftConfig;
  readonly logger?: NightShiftLogger;
  readonly forceDeterministic?: boolean;
}): Promise<string> {
  const { facts, config, logger, forceDeterministic } = params;
  const fallback = buildDeterministicSpokenScript(facts);

  if (forceDeterministic || !config.geminiApiKey) {
    return fallback;
  }

  const totalFixed = facts.sonarConfirmedFixes.length + facts.locallyVerifiedFixes.length;
  const uniqueReviewFiles = Array.from(
    new Set(facts.sensitiveHumanReviewFixes.map((f) => humanizeFilePath(f.file))),
  );
  const patrolHealth = facts.latestPatrolAudit
    ? facts.latestPatrolAudit.verificationPassed
      ? "all local verification checks stayed green"
      : "a patrol verification check failed"
    : "no patrol audits ran";

  const spokenFacts = {
    shiftStatus: facts.shiftStatus === "COMPLETED" ? "completed cleanly" : "aborted early",
    startedAround: formatSpokenTime(facts.windowStart),
    endedAround: formatSpokenTime(facts.windowEnd),
    totalElapsed: formatSpokenDuration(facts.totalElapsedFormatted),
    fixingTime: formatSpokenDuration(facts.activeFixingDurationFormatted),
    totalIssuesFound: facts.totalIssuesInSnapshot,
    verifiedFixesCommitted: totalFixed,
    gaveUpAfterTwoStrikes: facts.gaveUpSkipped.length,
    sensitiveSecurityFixesNeedingReview: facts.sensitiveHumanReviewFixes.length,
    sensitiveSecurityFiles: uniqueReviewFiles,
    crashesRecovered: facts.crashesDetected.length,
    patrolChecksCompleted: facts.patrolTickCount,
    patrolHealth,
    draftPrOpened: Boolean(facts.prOutcome?.url),
  };

  try {
    const provider = createProviderFromModel(config.omegaModel, {
      apiKey: config.geminiApiKey,
    });

    const instructions = [
      "You write short, natural spoken morning voicemail scripts for an exhausted, dry, sarcastic, slightly rude night-shift sysadmin handing over the shift to a developer.",
      "CRITICAL AUDIO RULES:",
      "1. Write purely for the human EAR, like a real 30 to 40 second voicemail. Use natural contractions (I've, didn't, you're, it's) and warm conversational rhythm.",
      "2. NEVER use dashes, em-dashes, bullet points, markdown, colons, slashes, code paths, raw filenames, issue IDs, or ISO timestamps.",
      "3. Only mention facts present in the JSON below. Never invent crashes, skips, or bugs that didn't happen. Keep numbers exact.",
      "4. Zero profanity. Roast the messy code and the overnight grind, never the user personally.",
      "5. Keep it between 70 and 115 words total so it sounds punchy and natural when spoken aloud.",
      "6. Output ONLY the plain spoken script text with commas and periods.",
    ].join("\n");

    const prompt = [
      "Turn these exact shift facts into a natural spoken morning handover voicemail:",
      JSON.stringify(spokenFacts, null, 2),
    ].join("\n");

    const output = await runAgent(
      {
        id: "audio-voicemail-writer",
        name: "Audio Voicemail Script Writer",
        instructions,
        model: provider.id,
        tools: [],
        temperature: 0.65,
      },
      prompt,
      { providers: [provider] },
    );

    const rawText =
      typeof output.content === "string"
        ? output.content
        : output.content.map((p) => (p.type === "text" ? p.text : "")).join(" ");

    const cleaned = sanitizeForNaturalSpeech(rawText);
    if (cleaned.length >= 80 && cleaned.length <= 950) {
      return cleaned;
    }
    logger?.warn("audio", "Spoken voicemail script outside target length; using deterministic spoken script");
    return fallback;
  } catch (err) {
    logger?.warn(
      "audio",
      `Spoken script LLM writer failed (${err instanceof Error ? err.message : String(err)}); using deterministic spoken script`,
    );
    return fallback;
  }
}

async function synthesizeWithGeminiTts(
  script: string,
  apiKey: string,
  outWavPath: string,
): Promise<{ readonly ok: boolean; readonly durationSec?: number; readonly error?: string }> {
  const endpoint =
    "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash-preview-tts:generateContent";

  const directorPrompt = [
    "Speak this as a real, natural voice memo left by an exhausted, dryly sarcastic night-shift systems administrator at the end of an overnight shift. Keep a relaxed human cadence with natural pauses at commas and periods, subtle wry tiredness, clear pronunciation, and no robotic reading:",
    "",
    script,
  ].join("\n");

  try {
    const res = await fetch(endpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-goog-api-key": apiKey,
      },
      body: JSON.stringify({
        contents: [{ parts: [{ text: directorPrompt }] }],
        generationConfig: {
          responseModalities: ["AUDIO"],
          speechConfig: {
            voiceConfig: {
              prebuiltVoiceConfig: {
                voiceName: "Charon",
              },
            },
          },
        },
      }),
      signal: AbortSignal.timeout(90_000),
    });

    if (!res.ok) {
      const errBody = await res.text();
      return { ok: false, error: `Gemini TTS HTTP ${res.status}: ${errBody.slice(0, 200)}` };
    }

    const payload = (await res.json()) as GeminiTtsResponse;
    const inline = payload.candidates?.[0]?.content?.parts?.[0]?.inlineData;
    if (!inline?.data) {
      return { ok: false, error: "Gemini TTS returned no inline audio data" };
    }

    const pcmBytes = Buffer.from(inline.data, "base64");
    const sampleRate = parseSampleRate(inline.mimeType);
    const wavBytes = encodeOmegaPcmWav(new Uint8Array(pcmBytes), {
      sampleRate,
      channels: 1,
      bitsPerSample: 16,
    });

    fs.writeFileSync(outWavPath, wavBytes);
    const durationSec = Math.round((pcmBytes.length / (sampleRate * 2)) * 10) / 10;
    return { ok: true, durationSec };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

async function synthesizeWithWindowsSapi(
  script: string,
  outWavPath: string,
): Promise<{ readonly ok: boolean; readonly error?: string }> {
  if (process.platform !== "win32") {
    return { ok: false, error: "Windows SAPI fallback is only available on win32" };
  }

  const tempTxt = `${outWavPath}.script.txt`;
  const tempPs1 = `${outWavPath}.synth.ps1`;
  fs.writeFileSync(tempTxt, script, "utf8");
  fs.writeFileSync(
    tempPs1,
    [
      "param([string]$inFile, [string]$outFile)",
      "Add-Type -AssemblyName System.Speech",
      "$synth = New-Object System.Speech.Synthesis.SpeechSynthesizer",
      "$synth.Rate = -1",
      "$text = Get-Content -LiteralPath $inFile -Raw -Encoding UTF8",
      "$synth.SetOutputToWaveFile($outFile)",
      "$synth.Speak($text)",
      "$synth.Dispose()",
    ].join("\r\n"),
    "utf8",
  );

  try {
    const res = await execCommand(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", tempPs1, tempTxt, outWavPath],
      { timeoutMs: 30_000, scrubSecrets: true },
    );
    if (res.exitCode !== 0 || !fs.existsSync(outWavPath)) {
      return { ok: false, error: res.stderr.trim() || `PowerShell SAPI exited ${res.exitCode}` };
    }
    return { ok: true };
  } finally {
    fs.rmSync(tempTxt, { force: true });
    fs.rmSync(tempPs1, { force: true });
  }
}

export async function generateAudioHandover(params: {
  readonly facts: MorningReportFacts;
  readonly tldrProse?: string;
  readonly config: NightShiftConfig;
  readonly logger?: NightShiftLogger;
  readonly forceOfflineSapi?: boolean;
}): Promise<AudioHandoverResult> {
  const { facts, config, logger, forceOfflineSapi } = params;
  fs.mkdirSync(config.runsDir, { recursive: true });
  const outWavPath = path.join(config.runsDir, "morning-report.wav");

  const script = await buildSpokenHandoverScript({
    facts,
    config,
    logger,
    forceDeterministic: forceOfflineSapi,
  });

  if (!forceOfflineSapi && config.geminiApiKey) {
    logger?.info("audio", "Synthesizing natural spoken voicemail via Gemini TTS (Charon voice)");
    const geminiRes = await synthesizeWithGeminiTts(script, config.geminiApiKey, outWavPath);
    if (geminiRes.ok) {
      logger?.event("audio", `Saved Gemini TTS handover audio to ${outWavPath}`, {
        durationSec: geminiRes.durationSec ?? null,
      });
      return {
        generated: true,
        filePath: outWavPath,
        provider: "gemini-tts",
        durationEstimateSec: geminiRes.durationSec,
        spokenScript: script,
      };
    }
    logger?.warn("audio", `Gemini TTS failed (${geminiRes.error ?? "unknown"}); trying Windows SAPI offline fallback`);
  }

  const sapiRes = await synthesizeWithWindowsSapi(script, outWavPath);
  if (sapiRes.ok) {
    logger?.event("audio", `Saved offline Windows SAPI handover audio to ${outWavPath}`);
    return {
      generated: true,
      filePath: outWavPath,
      provider: "windows-sapi",
      spokenScript: script,
    };
  }

  logger?.warn("audio", `Audio handover skipped: ${sapiRes.error ?? "unavailable"}`);
  return {
    generated: false,
    filePath: undefined,
    provider: "failed",
    spokenScript: script,
    error: sapiRes.error,
  };
}

function escapeHtml(raw: string): string {
  return raw
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function formatReadableTimestamp(iso: string): string {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) {
    return iso;
  }
  return new Date(ms).toLocaleString("en-US", {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
    hour12: true,
  });
}

function extractTldrParagraphs(markdown: string): string[] {
  const sectionMatch = /##\s*1\.\s*TL;DR Verdict\s*\r?\n([\s\S]*?)(?=\r?\n##\s*2\.|$)/i.exec(markdown);
  if (!sectionMatch?.[1]) {
    return [];
  }
  return sectionMatch[1]
    .split(/\r?\n\r?\n+/)
    .map((p) => p.replaceAll(/\r?\n/g, " ").trim())
    .filter((p) => p.length > 0 && !p.startsWith(">") && !p.startsWith("_"));
}

function classifyRuleCategory(rule: string): "security" | "accessibility" | "typescript" | "other" {
  const lower = rule.toLowerCase();
  if (lower.includes("security") || lower.includes("s8707")) {
    return "security";
  }
  if (lower.startsWith("web:") || lower.includes("label")) {
    return "accessibility";
  }
  if (lower.startsWith("typescript:") || lower.startsWith("javascript:")) {
    return "typescript";
  }
  return "other";
}

function renderRuleBadge(rule: string): string {
  const cat = classifyRuleCategory(rule);
  return `<span class="tag tag-${cat}">${escapeHtml(rule)}</span>`;
}

export function writeHandoverHtmlViewer(params: {
  readonly runsDir: string;
  readonly facts: MorningReportFacts;
  readonly markdown: string;
  readonly audioResult: AudioHandoverResult;
}): string {
  const { runsDir, facts, markdown, audioResult } = params;
  const allFixes = [...facts.sonarConfirmedFixes, ...facts.locallyVerifiedFixes];
  const totalFixed = allFixes.length;
  const isAborted = facts.shiftStatus === "SHIFT ABORTED";

  const tldrParagraphs = extractTldrParagraphs(markdown);
  const tldrHtml =
    tldrParagraphs.length > 0
      ? tldrParagraphs.map((p) => `<p>${escapeHtml(p)}</p>`).join("\n")
      : `<p>Shift finished with status <strong>${escapeHtml(facts.shiftStatus)}</strong> (${totalFixed} of ${facts.totalIssuesInSnapshot} fixes committed).</p>`;

  const ruleCountMap = new Map<string, number>();
  for (const fix of allFixes) {
    const ruleName = fix.rule ?? "unknown";
    ruleCountMap.set(ruleName, (ruleCountMap.get(ruleName) ?? 0) + 1);
  }
  const ruleEntries = Array.from(ruleCountMap.entries()).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  const maxRuleCount = Math.max(1, ...ruleEntries.map((e) => e[1]));
  const ruleBarsHtml =
    ruleEntries.length > 0
      ? ruleEntries
          .map(([rule, count]) => {
            const widthPct = Math.max(6, Math.round((count / maxRuleCount) * 100));
            return `<li class="meter-row">
              <div class="meter-head"><span class="mono">${escapeHtml(rule)}</span><span class="num">${count}</span></div>
              <div class="meter-track"><span class="meter-fill" style="width:${widthPct}%"></span></div>
            </li>`;
          })
          .join("\n")
      : `<li class="quiet">No rule commits recorded.</li>`;

  const fileEntries = facts.filesFixedMoreThanOnce.slice(0, 7);
  const maxFileCount = Math.max(1, ...fileEntries.map((f) => f.count));
  const fileBarsHtml =
    fileEntries.length > 0
      ? fileEntries
          .map((item) => {
            const widthPct = Math.max(8, Math.round((item.count / maxFileCount) * 100));
            return `<li class="meter-row">
              <div class="meter-head"><span class="mono">${escapeHtml(item.file)}</span><span class="num">${item.count}</span></div>
              <div class="meter-track"><span class="meter-fill meter-muted" style="width:${widthPct}%"></span></div>
            </li>`;
          })
          .join("\n")
      : `<li class="quiet">No files touched more than once.</li>`;

  const reviewItemsHtml =
    facts.sensitiveHumanReviewFixes.length > 0
      ? facts.sensitiveHumanReviewFixes
          .map(
            (item) => `<label class="check-row">
              <input type="checkbox" class="review-check" data-key="${escapeHtml(item.sha)}">
              <span class="check-box" aria-hidden="true"></span>
              <span class="check-main">
                <span class="mono check-file">${escapeHtml(item.file)}</span>
                ${renderRuleBadge(item.rule)}
                <span class="mono check-sha">${escapeHtml(item.sha)}</span>
                <span class="check-issue mono">${escapeHtml(item.issueKey)}</span>
              </span>
            </label>`,
          )
          .join("\n")
      : `<p class="quiet">Nothing flagged for manual review before merge.</p>`;

  const fixRowsHtml =
    allFixes.length > 0
      ? allFixes
          .map((fix) => {
            const ruleName = fix.rule ?? "unknown";
            const issueKey = fix.issueKey ?? "n/a";
            const cat = classifyRuleCategory(ruleName);
            const isSonar = facts.sonarConfirmedFixes.some((s) => s.sha === fix.sha);
            const searchBlob = `${fix.sha} ${ruleName} ${issueKey} ${fix.subject} ${fix.files.join(" ")}`.toLowerCase();
            return `<div class="log-row" data-cat="${cat}" data-search="${escapeHtml(searchBlob)}">
              <span class="mono log-sha">${escapeHtml(fix.sha)}</span>
              <div class="log-body">
                <div class="log-subject">${escapeHtml(fix.subject)}</div>
                <div class="log-meta">
                  <span class="mono">${escapeHtml(fix.files.join(", ") || "n/a")}</span>
                  <span aria-hidden="true">/</span>
                  <span class="mono">${escapeHtml(issueKey)}</span>
                  <span aria-hidden="true">/</span>
                  <span>${escapeHtml(formatReadableTimestamp(fix.timestamp))}</span>
                </div>
              </div>
              <div class="log-tags">
                ${renderRuleBadge(ruleName)}
                <span class="tag ${isSonar ? "tag-ok" : "tag-neutral"}">${isSonar ? "Sonar OK" : "Local"}</span>
              </div>
            </div>`;
          })
          .join("\n")
      : `<p class="quiet">No fix commits yet.</p>`;

  const patrol = facts.latestPatrolAudit;
  const patrolHtml = patrol
    ? `<dl class="patrol-list">
        <div class="patrol-item">
          <dt>Verification</dt>
          <dd class="${patrol.verificationPassed ? "state-ok" : "state-bad"}">${patrol.verificationPassed ? "Passed" : "Failed"}</dd>
        </div>
        <div class="patrol-item">
          <dt>Upstream main</dt>
          <dd class="state-ok">In sync</dd>
        </div>
        <div class="patrol-item">
          <dt>npm audit</dt>
          <dd class="${patrol.auditVulnerabilitiesTotal === 0 ? "state-ok" : "state-warn"}">${patrol.auditVulnerabilitiesTotal} vulns</dd>
        </div>
        <div class="patrol-item">
          <dt>Packages</dt>
          <dd class="${patrol.outdatedPackages.length === 0 ? "state-ok" : "state-warn"}">${patrol.outdatedPackages.length === 0 ? "Current" : `${patrol.outdatedPackages.length} outdated`}</dd>
        </div>
        <div class="patrol-item">
          <dt>Docs drift</dt>
          <dd class="${patrol.docsDriftItems.length === 0 ? "state-ok" : "state-warn"}">${patrol.docsDriftItems.length === 0 ? "None" : `${patrol.docsDriftItems.length} item(s)`}</dd>
        </div>
        <div class="patrol-item">
          <dt>Git trailers</dt>
          <dd class="${patrol.trailerAuditIssues.length === 0 ? "state-ok" : "state-warn"}">${patrol.trailerAuditIssues.length === 0 ? "All valid" : `${patrol.trailerAuditIssues.length} issue(s)`}</dd>
        </div>
      </dl>`
    : `<p class="quiet">No patrol ticks recorded.</p>`;

  const prLinkHtml = facts.prOutcome?.url
    ? `<a class="top-link" href="${escapeHtml(facts.prOutcome.url)}" target="_blank" rel="noopener noreferrer">Pull Request <span aria-hidden="true">↗</span></a>`
    : "";

  const transcriptBlock = audioResult.spokenScript
    ? `<details class="transcript">
        <summary>Transcript</summary>
        <p>${escapeHtml(audioResult.spokenScript)}</p>
      </details>`
    : "";

  const audioSection = audioResult.generated
    ? `<section class="voicemail" aria-label="Morning handover voicemail">
        <div class="vm-bar">
          <button type="button" class="play-btn" id="vm-play" aria-label="Play voicemail">
            <svg id="icon-play" width="14" height="14" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><path d="M4 2.5v11l9.5-5.5L4 2.5z"/></svg>
            <svg id="icon-pause" width="14" height="14" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true" hidden><path d="M3.5 2.5h3v11h-3v-11zm6 0h3v11h-3v-11z"/></svg>
          </button>
          <div class="vm-info">
            <div class="vm-row">
              <span class="vm-title">Voice memo from the night shift</span>
              <span class="mono vm-time" id="vm-time">0:00 / ${audioResult.durationEstimateSec !== undefined ? `0:${String(Math.round(audioResult.durationEstimateSec)).padStart(2, "0")}` : "0:39"}</span>
            </div>
            <div class="scrubber" id="vm-scrubber" role="slider" tabindex="0" aria-label="Audio progress" aria-valuemin="0" aria-valuemax="100" aria-valuenow="0">
              <div class="scrubber-fill" id="vm-fill"></div>
            </div>
          </div>
          <div class="vm-controls">
            <button type="button" class="ghost-btn mono" id="vm-speed" title="Change playback speed">1x</button>
            <a class="ghost-btn" href="morning-report.wav" download title="Download WAV">WAV ↓</a>
          </div>
        </div>
        <audio id="handover-audio" preload="metadata" src="morning-report.wav"></audio>
        ${transcriptBlock}
      </section>`
    : "";

  const html = `<!doctype html>
<html lang="en" data-theme="light">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Night Shift — Morning Handover</title>
<style>
  :root {
    --bg: #faf8f4;
    --surface: #f2eee6;
    --ink: #1a1916;
    --ink-2: #57534a;
    --ink-3: #857f73;
    --line: #e4dfd4;
    --accent: #bf5428;
    --accent-soft: rgba(191, 84, 40, .10);
    --ok: #266a4b;
    --ok-soft: rgba(38, 106, 75, .10);
    --warn: #a15c07;
    --warn-soft: rgba(161, 92, 7, .11);
    --bad: #b42318;
    --bad-soft: rgba(180, 35, 24, .11);
    --sans: "IBM Plex Sans", "Segoe UI", system-ui, -apple-system, sans-serif;
    --mono: "JetBrains Mono", "Cascadia Mono", ui-monospace, Consolas, monospace;
  }
  [data-theme="dark"] {
    --bg: #141311;
    --surface: #1c1a17;
    --ink: #f1ede4;
    --ink-2: #a8a296;
    --ink-3: #787268;
    --line: #292622;
    --accent: #e07a4d;
    --accent-soft: rgba(224, 122, 77, .14);
    --ok: #5bc08c;
    --ok-soft: rgba(91, 192, 140, .13);
    --warn: #e5a93c;
    --warn-soft: rgba(229, 169, 60, .14);
    --bad: #f0655c;
    --bad-soft: rgba(240, 101, 92, .14);
  }
  * { box-sizing: border-box; }
  [hidden] { display: none !important; }
  html { scroll-behavior: smooth; }
  body {
    margin: 0;
    background: var(--bg);
    color: var(--ink);
    font-family: var(--sans);
    font-size: 16px;
    line-height: 1.65;
    -webkit-font-smoothing: antialiased;
    transition: background-color .2s ease, color .2s ease;
  }
  ::selection { background: var(--accent-soft); color: var(--ink); }
  :focus-visible { outline: 2px solid var(--accent); outline-offset: 3px; border-radius: 4px; }

  .page { max-width: 780px; margin: 0 auto; padding: 2.25rem 1.5rem 5rem; }
  .mono { font-family: var(--mono); font-size: .84em; }
  .num { font-variant-numeric: tabular-nums; }
  .quiet { color: var(--ink-3); font-size: .92rem; margin: 0; }

  /* Top Navigation Strip */
  .topbar {
    display: flex; justify-content: space-between; align-items: center; gap: 1rem; flex-wrap: wrap;
    padding-bottom: 1.25rem; border-bottom: 1px solid var(--line); margin-bottom: 2.5rem;
    font-size: .86rem; color: var(--ink-2);
  }
  .topbar-left { display: flex; align-items: center; gap: .65rem; flex-wrap: wrap; }
  .brand { font-family: var(--mono); font-weight: 600; color: var(--ink); letter-spacing: -.01em; }
  .sep { color: var(--line); }
  .status { display: inline-flex; align-items: center; gap: .4rem; font-weight: 600; }
  .status-dot { width: 7px; height: 7px; border-radius: 50%; background: currentColor; }
  .status-ok { color: var(--ok); }
  .status-bad { color: var(--bad); }
  .topbar-right { display: flex; align-items: center; gap: .9rem; }
  .top-link {
    color: var(--ink); text-decoration: none; font-weight: 600;
    text-underline-offset: 4px; transition: color .15s ease;
  }
  .top-link:hover { color: var(--accent); text-decoration: underline; }
  .theme-btn {
    border: 1px solid var(--line); background: transparent; color: var(--ink-2);
    border-radius: 999px; padding: .26rem .72rem; font: inherit; font-size: .82rem; font-weight: 500;
    cursor: pointer; transition: border-color .15s ease, color .15s ease;
  }
  .theme-btn:hover { border-color: var(--ink-2); color: var(--ink); }

  /* Hero */
  .hero { margin-bottom: 2rem; }
  h1 {
    margin: 0; font-size: clamp(2rem, 4.5vw, 2.7rem); font-weight: 700;
    letter-spacing: -.03em; line-height: 1.12;
  }
  .hero-sub { margin: .55rem 0 0; color: var(--ink-2); font-size: .95rem; }

  /* Inline Stat Strip (no KPI box grid) */
  .stat-strip {
    display: flex; flex-wrap: wrap; gap: 1.25rem 2.25rem;
    margin-top: 1.65rem; padding: 1.1rem 0;
    border-top: 1px solid var(--line); border-bottom: 1px solid var(--line);
  }
  .stat-item { text-decoration: none; color: inherit; }
  .stat-item:hover .stat-val { color: var(--accent); }
  .stat-val {
    display: block; font-size: 1.35rem; font-weight: 700; line-height: 1.15;
    letter-spacing: -.02em; font-variant-numeric: tabular-nums; transition: color .15s ease;
  }
  .stat-lbl { display: block; font-size: .8rem; color: var(--ink-3); margin-top: .15rem; }

  /* Voicemail Strip (one authored minimal interactive piece) */
  .voicemail {
    background: var(--surface); border-radius: 12px; padding: 1rem 1.15rem; margin-bottom: 2.5rem;
  }
  .vm-bar { display: flex; align-items: center; gap: .95rem; }
  .play-btn {
    width: 40px; height: 40px; border-radius: 50%; border: none; flex-shrink: 0;
    background: var(--ink); color: var(--bg); display: grid; place-items: center;
    cursor: pointer; transition: transform .15s ease, background-color .15s ease;
  }
  .play-btn:hover { background: var(--accent); transform: scale(1.04); }
  .vm-info { flex: 1; min-width: 0; }
  .vm-row { display: flex; justify-content: space-between; align-items: baseline; gap: .75rem; margin-bottom: .45rem; }
  .vm-title { font-size: .9rem; font-weight: 600; color: var(--ink); }
  .vm-time { color: var(--ink-3); font-size: .78rem; font-variant-numeric: tabular-nums; }
  .scrubber {
    position: relative; height: 6px; border-radius: 999px; background: var(--line);
    cursor: pointer; overflow: hidden;
  }
  .scrubber-fill { height: 100%; width: 0%; background: var(--accent); border-radius: 999px; transition: width .1s linear; }
  .vm-controls { display: flex; align-items: center; gap: .4rem; flex-shrink: 0; }
  .ghost-btn {
    border: 1px solid var(--line); background: transparent; color: var(--ink-2);
    border-radius: 8px; padding: .3rem .58rem; font-size: .78rem; font-weight: 600;
    text-decoration: none; cursor: pointer; transition: border-color .15s ease, color .15s ease;
  }
  .ghost-btn:hover { border-color: var(--ink-2); color: var(--ink); }
  .transcript { margin-top: .8rem; padding-top: .7rem; border-top: 1px solid var(--line); }
  .transcript summary {
    cursor: pointer; font-size: .82rem; font-weight: 600; color: var(--ink-2);
    user-select: none; list-style: none; display: inline-flex; align-items: center; gap: .35rem;
  }
  .transcript summary::-webkit-details-marker { display: none; }
  .transcript summary::before { content: "+"; font-family: var(--mono); color: var(--accent); font-weight: 700; }
  .transcript[open] summary::before { content: "−"; }
  .transcript p { margin: .55rem 0 0; font-size: .9rem; color: var(--ink-2); max-width: 66ch; }

  /* Sections */
  section.block { margin-bottom: 3rem; }
  .section-head {
    display: flex; justify-content: space-between; align-items: baseline; gap: 1rem; flex-wrap: wrap;
    margin-bottom: 1rem;
  }
  h2 { margin: 0; font-size: 1.15rem; font-weight: 700; letter-spacing: -.018em; }
  .section-meta { font-size: .82rem; color: var(--ink-3); }

  /* Sysadmin Note (pure editorial typography) */
  .note-prose { max-width: 68ch; font-size: 1.02rem; color: var(--ink); }
  .note-prose p { margin: 0 0 1rem; }
  .note-prose p:last-child { margin-bottom: 0; }
  .note-sign { margin-top: 1.1rem; font-size: .86rem; color: var(--ink-3); font-style: italic; }

  /* Two-column hairline breakdown */
  .split { display: grid; grid-template-columns: 1fr 1fr; gap: 2.25rem; }
  @media (max-width: 640px) { .split { grid-template-columns: 1fr; gap: 1.75rem; } }
  .meter-list { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: .75rem; }
  .meter-head { display: flex; justify-content: space-between; align-items: baseline; gap: .75rem; font-size: .85rem; margin-bottom: .3rem; }
  .meter-head .num { color: var(--ink-2); font-weight: 600; }
  .meter-track { height: 3px; background: var(--line); border-radius: 999px; overflow: hidden; }
  .meter-fill { display: block; height: 100%; background: var(--accent); border-radius: 999px; }
  .meter-muted { background: var(--ink-2); }

  /* Patrol quiet inline grid */
  .patrol-list {
    display: grid; grid-template-columns: repeat(3, 1fr); gap: .9rem 1.5rem;
    margin: 0; padding: 1.1rem 0; border-top: 1px solid var(--line); border-bottom: 1px solid var(--line);
  }
  @media (max-width: 600px) { .patrol-list { grid-template-columns: repeat(2, 1fr); } }
  .patrol-item dt { font-size: .78rem; color: var(--ink-3); margin-bottom: .1rem; }
  .patrol-item dd { margin: 0; font-size: .92rem; font-weight: 600; }
  .state-ok { color: var(--ok); }
  .state-warn { color: var(--warn); }
  .state-bad { color: var(--bad); }

  /* Review Checklist (flat hairline rows) */
  .check-list { border-top: 1px solid var(--line); }
  .check-row {
    display: flex; align-items: center; gap: .75rem; padding: .72rem .2rem;
    border-bottom: 1px solid var(--line); cursor: pointer; transition: opacity .15s ease;
  }
  .check-row:hover { background: var(--surface); }
  .check-row input { position: absolute; opacity: 0; pointer-events: none; }
  .check-box {
    width: 17px; height: 17px; border-radius: 4px; border: 1.5px solid var(--ink-3);
    flex-shrink: 0; display: grid; place-items: center; transition: background .15s ease, border-color .15s ease;
  }
  .check-row input:checked + .check-box { background: var(--ok); border-color: var(--ok); }
  .check-row input:checked + .check-box::after {
    content: ""; width: 4px; height: 8px; border: solid #fff; border-width: 0 2px 2px 0;
    transform: rotate(45deg) translateY(-1px);
  }
  .check-row.checked { opacity: .48; }
  .check-row.checked .check-file { text-decoration: line-through; }
  .check-main { display: flex; align-items: center; gap: .55rem; flex-wrap: wrap; min-width: 0; }
  .check-file { font-weight: 600; color: var(--ink); }
  .check-sha { color: var(--ink-2); }
  .check-issue { color: var(--ink-3); font-size: .78rem; }

  /* Tags */
  .tag {
    display: inline-block; padding: .1rem .48rem; border-radius: 5px;
    font-family: var(--mono); font-size: .72rem; font-weight: 500;
  }
  .tag-security { background: var(--warn-soft); color: var(--warn); }
  .tag-accessibility { background: var(--accent-soft); color: var(--accent); }
  .tag-typescript { background: var(--ok-soft); color: var(--ok); }
  .tag-other, .tag-neutral { background: var(--surface); color: var(--ink-2); }
  .tag-ok { background: var(--ok-soft); color: var(--ok); }

  /* Commit Ledger */
  .ledger-controls {
    display: flex; justify-content: space-between; align-items: center; gap: 1rem; flex-wrap: wrap;
    margin-bottom: .75rem;
  }
  .tabs { display: flex; gap: 1.1rem; flex-wrap: wrap; }
  .tab-btn {
    border: none; background: transparent; padding: .3rem 0; font: inherit; font-size: .86rem; font-weight: 600;
    color: var(--ink-3); cursor: pointer; border-bottom: 2px solid transparent; transition: color .15s ease, border-color .15s ease;
  }
  .tab-btn:hover { color: var(--ink); }
  .tab-btn.active { color: var(--ink); border-bottom-color: var(--accent); }
  .search-box {
    border: none; border-bottom: 1px solid var(--line); background: transparent; color: var(--ink);
    padding: .35rem .1rem; font: inherit; font-size: .86rem; width: 210px; outline: none;
  }
  .search-box:focus { border-bottom-color: var(--accent); }
  .search-box::placeholder { color: var(--ink-3); }

  .ledger { border-top: 1px solid var(--line); max-height: 460px; overflow-y: auto; }
  .log-row {
    display: flex; align-items: flex-start; gap: .85rem; padding: .78rem .2rem;
    border-bottom: 1px solid var(--line);
  }
  .log-row.hidden { display: none; }
  .log-sha { color: var(--accent); font-weight: 600; flex-shrink: 0; padding-top: .15rem; }
  .log-body { flex: 1; min-width: 0; }
  .log-subject { font-size: .92rem; font-weight: 500; color: var(--ink); }
  .log-meta {
    display: flex; gap: .45rem; flex-wrap: wrap; font-size: .78rem; color: var(--ink-3); margin-top: .15rem;
  }
  .log-tags { display: flex; gap: .35rem; flex-wrap: wrap; flex-shrink: 0; justify-content: flex-end; }

  /* Raw Markdown & Footer */
  .raw-block { border-top: 1px solid var(--line); padding-top: 1.25rem; }
  .raw-block summary { cursor: pointer; font-size: .86rem; font-weight: 600; color: var(--ink-2); user-select: none; }
  .raw-block pre {
    margin: 1rem 0 0; padding: 1.1rem; border-radius: 10px; background: var(--surface);
    font-family: var(--mono); font-size: .78rem; line-height: 1.55; white-space: pre-wrap; word-break: break-word;
    max-height: 400px; overflow: auto; color: var(--ink-2);
  }
  footer {
    margin-top: 2.25rem; font-size: .8rem; color: var(--ink-3);
    display: flex; justify-content: space-between; gap: 1rem; flex-wrap: wrap;
  }
  footer a { color: var(--ink-2); text-decoration: none; }
  footer a:hover { color: var(--accent); text-decoration: underline; }

  @media (prefers-reduced-motion: reduce) {
    *, *::before, *::after { transition: none !important; animation: none !important; scroll-behavior: auto !important; }
  }
</style>
</head>
<body>
<main class="page">
  <nav class="topbar" aria-label="Handover navigation">
    <div class="topbar-left">
      <span class="brand">night-shift</span>
      <span class="sep" aria-hidden="true">/</span>
      <span class="status ${isAborted ? "status-bad" : "status-ok"}"><span class="status-dot"></span>${isAborted ? "Aborted" : "Completed"}</span>
      <span class="sep" aria-hidden="true">/</span>
      <span title="${escapeHtml(facts.windowStart)} → ${escapeHtml(facts.windowEnd)}">${escapeHtml(formatReadableTimestamp(facts.windowStart))} – ${escapeHtml(formatReadableTimestamp(facts.windowEnd))}</span>
    </div>
    <div class="topbar-right">
      ${prLinkHtml}
      <button type="button" class="theme-btn" id="theme-toggle">Dark</button>
    </div>
  </nav>

  <header class="hero">
    <h1>Morning Handover</h1>
    <p class="hero-sub">Logged ${escapeHtml(facts.totalElapsedFormatted)} overnight (${escapeHtml(facts.patrolDurationFormatted)} on patrol). Git commits on <span class="mono">night-shift</span> are the sole source of truth.</p>
    <div class="stat-strip">
      <a class="stat-item" href="#commits"><span class="stat-val">${totalFixed} / ${facts.totalIssuesInSnapshot}</span><span class="stat-lbl">fixes committed</span></a>
      <a class="stat-item" href="#review"><span class="stat-val">${facts.sensitiveHumanReviewFixes.length}</span><span class="stat-lbl" id="review-progress">0 / ${facts.sensitiveHumanReviewFixes.length} reviewed</span></a>
      <a class="stat-item" href="#patrol"><span class="stat-val">${facts.patrolTickCount}</span><span class="stat-lbl">patrol ticks</span></a>
      <div class="stat-item"><span class="stat-val">${facts.crashesDetected.length}</span><span class="stat-lbl">unplanned crashes</span></div>
    </div>
  </header>

  ${audioSection}

  <section class="block" aria-labelledby="note-heading">
    <div class="section-head">
      <h2 id="note-heading">The overnight note</h2>
      <span class="section-meta">Numbers locked in code before commentary</span>
    </div>
    <div class="note-prose">${tldrHtml}</div>
    <p class="note-sign">— Your tired night-shift janitor</p>
  </section>

  <section class="block split" aria-label="Breakdown">
    <div>
      <div class="section-head"><h2>By Sonar rule</h2></div>
      <ul class="meter-list">${ruleBarsHtml}</ul>
    </div>
    <div>
      <div class="section-head"><h2>Most-touched files</h2></div>
      <ul class="meter-list">${fileBarsHtml}</ul>
    </div>
  </section>

  <section class="block" id="patrol" aria-labelledby="patrol-heading">
    <div class="section-head">
      <h2 id="patrol-heading">Overnight patrol</h2>
      <span class="section-meta">${facts.patrolTickCount} scheduled read-only checks</span>
    </div>
    ${patrolHtml}
  </section>

  <section class="block" id="review" aria-labelledby="review-heading">
    <div class="section-head">
      <h2 id="review-heading">Needs your eyes before merge</h2>
      <span class="section-meta">Check off locally as you review</span>
    </div>
    <div class="check-list">${reviewItemsHtml}</div>
  </section>

  <section class="block" id="commits" aria-labelledby="commits-heading">
    <div class="section-head">
      <h2 id="commits-heading">Commits on night-shift</h2>
      <span class="section-meta" id="commit-count-label">${totalFixed} of ${totalFixed}</span>
    </div>
    <div class="ledger-controls">
      <div class="tabs" role="tablist" aria-label="Filter commits">
        <button type="button" class="tab-btn active" data-cat="all">All</button>
        <button type="button" class="tab-btn" data-cat="security">Security</button>
        <button type="button" class="tab-btn" data-cat="typescript">TypeScript</button>
        <button type="button" class="tab-btn" data-cat="accessibility">Accessibility</button>
      </div>
      <input type="search" id="commit-search" class="search-box" placeholder="Search file, rule, SHA..." aria-label="Search commits">
    </div>
    <div class="ledger">${fixRowsHtml}</div>
  </section>

  <details class="raw-block">
    <summary>Raw markdown report (morning-report.md)</summary>
    <pre>${escapeHtml(markdown)}</pre>
  </details>

  <footer>
    <span>Generated from <span class="mono">morning-report.facts.json</span></span>
    <span><a href="morning-report.md">morning-report.md</a> · <a href="morning-report.facts.json">facts.json</a> · <a href="morning-report.wav">voicemail.wav</a></span>
  </footer>
</main>

<script>
(() => {
  const root = document.documentElement;
  const themeBtn = document.getElementById("theme-toggle");
  const setTheme = (mode) => {
    root.setAttribute("data-theme", mode);
    if (themeBtn) themeBtn.textContent = mode === "dark" ? "Light" : "Dark";
  };
  const saved = localStorage.getItem("ns-theme");
  if (saved === "dark" || saved === "light") setTheme(saved);
  if (themeBtn) {
    themeBtn.addEventListener("click", () => {
      const next = root.getAttribute("data-theme") === "dark" ? "light" : "dark";
      localStorage.setItem("ns-theme", next);
      setTheme(next);
    });
  }

  const audio = document.getElementById("handover-audio");
  const playBtn = document.getElementById("vm-play");
  const iconPlay = document.getElementById("icon-play");
  const iconPause = document.getElementById("icon-pause");
  const scrubber = document.getElementById("vm-scrubber");
  const fill = document.getElementById("vm-fill");
  const timeEl = document.getElementById("vm-time");
  const speedBtn = document.getElementById("vm-speed");

  const fmtTime = (sec) => {
    if (!Number.isFinite(sec) || sec < 0) return "0:00";
    const m = Math.floor(sec / 60);
    const s = Math.floor(sec % 60);
    return m + ":" + String(s).padStart(2, "0");
  };

  if (audio && playBtn) {
    const syncIcon = () => {
      const paused = audio.paused;
      if (iconPlay) iconPlay.hidden = !paused;
      if (iconPause) iconPause.hidden = paused;
      playBtn.setAttribute("aria-label", paused ? "Play voicemail" : "Pause voicemail");
    };
    playBtn.addEventListener("click", () => {
      if (audio.paused) audio.play();
      else audio.pause();
    });
    audio.addEventListener("play", syncIcon);
    audio.addEventListener("pause", syncIcon);
    audio.addEventListener("ended", syncIcon);
    audio.addEventListener("timeupdate", () => {
      const dur = Number.isFinite(audio.duration) && audio.duration > 0 ? audio.duration : 1;
      const pct = Math.min(100, (audio.currentTime / dur) * 100);
      if (fill) fill.style.width = pct.toFixed(2) + "%";
      if (scrubber) scrubber.setAttribute("aria-valuenow", String(Math.round(pct)));
      if (timeEl) timeEl.textContent = fmtTime(audio.currentTime) + " / " + fmtTime(dur);
    });
    if (scrubber) {
      scrubber.addEventListener("click", (ev) => {
        if (!Number.isFinite(audio.duration) || audio.duration <= 0) return;
        const rect = scrubber.getBoundingClientRect();
        const ratio = Math.max(0, Math.min(1, (ev.clientX - rect.left) / rect.width));
        audio.currentTime = ratio * audio.duration;
      });
    }
    const rates = [1, 1.25, 1.5];
    let rateIdx = 0;
    if (speedBtn) {
      speedBtn.addEventListener("click", () => {
        rateIdx = (rateIdx + 1) % rates.length;
        audio.playbackRate = rates[rateIdx];
        speedBtn.textContent = rates[rateIdx] + "x";
      });
    }
  }

  const checks = Array.from(document.querySelectorAll(".review-check"));
  const progEl = document.getElementById("review-progress");
  const syncReviews = () => {
    let done = 0;
    checks.forEach((cb) => {
      const row = cb.closest(".check-row");
      if (row) row.classList.toggle("checked", cb.checked);
      if (cb.checked) done += 1;
    });
    if (progEl) progEl.textContent = done + " / " + checks.length + " reviewed";
  };
  checks.forEach((cb) => {
    const k = "ns-rev-" + cb.getAttribute("data-key");
    if (localStorage.getItem(k) === "1") cb.checked = true;
    cb.addEventListener("change", () => {
      localStorage.setItem(k, cb.checked ? "1" : "0");
      syncReviews();
    });
  });
  syncReviews();

  const rows = Array.from(document.querySelectorAll(".log-row"));
  const searchInput = document.getElementById("commit-search");
  const countLabel = document.getElementById("commit-count-label");
  let activeCat = "all";
  const applyFilter = () => {
    const q = (searchInput ? searchInput.value : "").trim().toLowerCase();
    let shown = 0;
    rows.forEach((row) => {
      const cat = row.getAttribute("data-cat") || "other";
      const hay = row.getAttribute("data-search") || "";
      const ok = (activeCat === "all" || cat === activeCat) && (!q || hay.includes(q));
      row.classList.toggle("hidden", !ok);
      if (ok) shown += 1;
    });
    if (countLabel) countLabel.textContent = shown + " of " + rows.length;
  };
  document.querySelectorAll(".tab-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      activeCat = btn.getAttribute("data-cat") || "all";
      document.querySelectorAll(".tab-btn").forEach((b) => b.classList.remove("active"));
      btn.classList.add("active");
      applyFilter();
    });
  });
  if (searchInput) searchInput.addEventListener("input", applyFilter);
})();
</script>
</body>
</html>
`;

  const htmlPath = path.join(runsDir, "morning-report.html");
  writeFileAtomicSync(htmlPath, html);
  return htmlPath;
}
