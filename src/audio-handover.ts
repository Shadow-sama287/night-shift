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
    .replaceAll('"', "&quot;");
}

export function writeHandoverHtmlViewer(params: {
  readonly runsDir: string;
  readonly facts: MorningReportFacts;
  readonly markdown: string;
  readonly audioResult: AudioHandoverResult;
}): string {
  const { runsDir, facts, markdown, audioResult } = params;
  const totalFixed = facts.sonarConfirmedFixes.length + facts.locallyVerifiedFixes.length;
  const isAborted = facts.shiftStatus === "SHIFT ABORTED";

  const transcriptBlock = audioResult.spokenScript
    ? `<details class="transcript"><summary>Show voicemail transcript</summary><p>${escapeHtml(audioResult.spokenScript)}</p></details>`
    : "";

  const audioSection = audioResult.generated
    ? `
      <section class="audio-card">
        <div class="audio-head">
          <div>
            <div class="kicker">SPOKEN HANDOVER VOICEMAIL</div>
            <div class="audio-title">Night-Shift Sysadmin Briefing (${escapeHtml(audioResult.provider)}${audioResult.durationEstimateSec !== undefined ? `, ~${audioResult.durationEstimateSec}s` : ""})</div>
          </div>
          <a class="dl-link" href="morning-report.wav" download>Download WAV</a>
        </div>
        <audio controls preload="metadata" src="morning-report.wav">
          Your browser does not support embedded WAV playback. Open morning-report.wav directly.
        </audio>
        ${transcriptBlock}
      </section>`
    : "";

  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Night Shift — Morning Handover</title>
<style>
  :root{--bg:#0b101b;--card:#131b2b;--border:#243049;--text:#e6edf7;--muted:#93a4be;--accent:#38bdf8;--ok:#4ade80;--warn:#fbbf24;--bad:#f87171}
  *{box-sizing:border-box}
  body{margin:0;background:var(--bg);color:var(--text);font-family:Inter,system-ui,-apple-system,sans-serif;line-height:1.6}
  .wrap{max-width:920px;margin:0 auto;padding:2rem 1.25rem 4rem}
  header{display:flex;justify-content:space-between;align-items:flex-start;gap:1rem;flex-wrap:wrap;margin-bottom:1.5rem}
  h1{margin:0;font-size:1.65rem;letter-spacing:-.02em}
  .badge{display:inline-block;padding:.25rem .65rem;border-radius:999px;font-size:.78rem;font-weight:700;letter-spacing:.04em}
  .badge-ok{background:rgba(74,222,128,.15);color:var(--ok)}
  .badge-bad{background:rgba(248,113,113,.18);color:var(--bad)}
  .kpis{display:grid;grid-template-columns:repeat(4,1fr);gap:.75rem;margin-bottom:1.25rem}
  @media(max-width:680px){.kpis{grid-template-columns:repeat(2,1fr)}}
  .kpi{background:var(--card);border:1px solid var(--border);border-radius:12px;padding:.85rem 1rem}
  .kpi .v{font-size:1.45rem;font-weight:800;font-variant-numeric:tabular-nums}
  .kpi .l{font-size:.78rem;color:var(--muted)}
  .audio-card{background:linear-gradient(135deg,rgba(56,189,248,.12),var(--card));border:1px solid var(--border);border-left:4px solid var(--accent);border-radius:14px;padding:1.1rem 1.2rem;margin-bottom:1.25rem}
  .audio-head{display:flex;justify-content:space-between;align-items:center;gap:1rem;margin-bottom:.75rem;flex-wrap:wrap}
  .kicker{font-size:.72rem;font-weight:700;letter-spacing:.08em;color:var(--accent)}
  .audio-title{font-weight:700;font-size:1rem}
  .dl-link{color:var(--accent);text-decoration:none;font-size:.85rem;font-weight:600}
  audio{width:100%}
  .transcript{margin-top:.7rem;font-size:.86rem;color:var(--muted)}
  .transcript summary{cursor:pointer;color:var(--accent);font-weight:600}
  .transcript p{margin:.45rem 0 0;color:var(--text)}
  .md-card{background:var(--card);border:1px solid var(--border);border-radius:14px;padding:1.35rem 1.5rem}
  pre{white-space:pre-wrap;word-break:break-word;font-family:ui-monospace,SFMono-Regular,Consolas,monospace;font-size:.88rem;margin:0;color:var(--text)}
  .foot{margin-top:1rem;font-size:.8rem;color:var(--muted)}
</style>
</head>
<body>
<div class="wrap">
  <header>
    <div>
      <h1>Night Shift — Morning Handover</h1>
      <div style="color:var(--muted);font-size:.88rem">${escapeHtml(facts.windowStart)} → ${escapeHtml(facts.windowEnd)} (${escapeHtml(facts.totalElapsedFormatted)})</div>
    </div>
    <span class="badge ${isAborted ? "badge-bad" : "badge-ok"}">${escapeHtml(facts.shiftStatus)}</span>
  </header>

  <section class="kpis">
    <div class="kpi"><div class="v">${totalFixed} / ${facts.totalIssuesInSnapshot}</div><div class="l">Fixes Committed</div></div>
    <div class="kpi"><div class="v">${facts.sensitiveHumanReviewFixes.length}</div><div class="l">Needs Human Review</div></div>
    <div class="kpi"><div class="v">${facts.crashesDetected.length}</div><div class="l">Crashes Recovered</div></div>
    <div class="kpi"><div class="v">${facts.patrolTickCount}</div><div class="l">Patrol Ticks</div></div>
  </section>
  ${audioSection}
  <section class="md-card">
    <pre>${escapeHtml(markdown)}</pre>
  </section>
  <div class="foot">Audit sidecar: morning-report.facts.json · Markdown source: morning-report.md</div>
</div>
</body>
</html>
`;

  const htmlPath = path.join(runsDir, "morning-report.html");
  writeFileAtomicSync(htmlPath, html);
  return htmlPath;
}
