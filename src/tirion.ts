import fs from "node:fs";
import path from "node:path";
import type { NightShiftConfig } from "./config.js";
import type { NightShiftLogger } from "./logger.js";
import { execCommand } from "./process-utils.js";
import type { SonarIssue } from "./sonar.js";

export interface TirionFixOutcome {
  readonly ok: boolean;
  readonly exitCode: number;
  readonly timedOut: boolean;
  readonly durationMs: number;
  readonly summary: string;
  readonly error?: string;
}

export type IssueFixExecutor = (
  issue: SonarIssue,
  context: {
    readonly cloneDir: string;
    readonly runsDir: string;
    readonly config: NightShiftConfig;
    readonly logger: NightShiftLogger;
  },
) => Promise<TirionFixOutcome>;

function sanitizeFileSegment(raw: string): string {
  return raw.replaceAll(/[^A-Za-z0-9_-]/g, "_").slice(0, 64);
}

export function buildTirionIssuePrompt(issue: SonarIssue): string {
  const lineHint = issue.line !== undefined ? ` (original snapshot line ~${issue.line})` : "";
  const isPathTraversal =
    issue.rule.toLowerCase().includes("s8707") ||
    issue.rule.toLowerCase().includes("s2083") ||
    issue.message.toLowerCase().includes("path traversal");

  const securityGuidance = isPathTraversal
    ? [
        "6. For SonarQube rule tssecurity:S8707 (path injection / symlink escape), Sonar's taint analyzer REQUIRES `fs.realpathSync` AND `throw new Error(...)` (NOT a custom `fail(...)` helper):",
        "   const resolved = fs.realpathSync(userInput);",
        "   const baseDir = fs.realpathSync(process.cwd());",
        "   if (resolved !== baseDir && !resolved.startsWith(baseDir + path.sep)) {",
        "     throw new Error(`path '${userInput}' is outside the allowed directory`);",
        "   }",
        "   Pass ONLY the canonicalized `resolved` variable (and for new files, `path.join(realParent, safeBasename)` validated against `^[A-Za-z0-9._-]+$`) to `fs` calls.",
      ]
    : [];

  return [
    "You are fixing ONE specific SonarQube issue in this TypeScript repository.",
    "",
    `Issue Key: ${issue.key}`,
    `Sonar Rule: ${issue.rule}`,
    `Severity / Type: ${issue.severity} / ${issue.type}`,
    `Target File: ${issue.file}${lineHint}`,
    `Sonar Message: ${issue.message}`,
    "",
    "Strict instructions:",
    "1. ALWAYS re-read the target file first because line numbers may have shifted after earlier commits.",
    "2. Make the minimal, clean, idiomatic TypeScript fix that resolves this exact SonarQube rule without changing unrelated behavior.",
    "3. Touch ONLY source files needed for this fix. NEVER modify sonar-project.properties, .github/, package-lock.json, .env*, or files outside this repository.",
    "4. Do NOT run git commit or git push — the orchestrator verifies and commits.",
    "5. After editing, reply with a concise one-line summary of the fix.",
    ...securityGuidance,
  ].join("\n");
}

const TIRION_MODEL_POOL: readonly string[] = [
  "gemini-3.5-flash-lite",
  "gemini-3.8-flash",
  "gemini-3.5-flash",
  "gemini-4-hydrogen",
];

let modelCursor = 0;

function isRetryableModelOrQuotaError(text: string): boolean {
  const lower = text.toLowerCase();
  return (
    lower.includes("resource_exhausted") ||
    lower.includes("exceeded your current quota") ||
    lower.includes("rate limit") ||
    lower.includes("429") ||
    lower.includes("503") ||
    lower.includes("high demand") ||
    lower.includes("temporarily unavailable") ||
    lower.includes("server error") ||
    lower.includes("not_found") ||
    lower.includes("no longer available")
  );
}

export const runTirionFix: IssueFixExecutor = async (issue, { cloneDir, runsDir, config, logger }) => {
  const promptsDir = path.join(runsDir, "prompts");
  const resultsDir = path.join(runsDir, "tirion-results");
  fs.mkdirSync(promptsDir, { recursive: true });
  fs.mkdirSync(resultsDir, { recursive: true });

  const safeKey = sanitizeFileSegment(issue.key);
  const stamp = Date.now();
  const promptFile = path.join(promptsDir, `${safeKey}-${stamp}.md`);

  fs.writeFileSync(promptFile, buildTirionIssuePrompt(issue), "utf8");

  const maxModelTries = TIRION_MODEL_POOL.length + 1;
  let lastOutcome: TirionFixOutcome | undefined;

  for (let attempt = 0; attempt < maxModelTries; attempt += 1) {
    const model = TIRION_MODEL_POOL[modelCursor % TIRION_MODEL_POOL.length] ?? "gemini-3.5-flash-lite";
    const resultFile = path.join(resultsDir, `${safeKey}-${stamp}-try${attempt + 1}.json`);

    const args = [
      "-C",
      cloneDir,
      "--mode",
      "build",
      "--build-base-model",
      model,
      "--prompt",
      `@${promptFile}`,
      "--format",
      "result-json",
      "--result-file",
      resultFile,
      "--access",
      "workspace",
      "--shell-sandbox",
      "required",
      "--timeout",
      "180",
      "--max-model-requests",
      "15",
      "--prompt-permission-mode",
      config.tirionPermissionMode,
      "--ephemeral",
    ];

    logger.info("tirion", `Invoking Tirion headless for ${issue.key} (${issue.rule})`, {
      file: issue.file,
      model,
      permissionMode: config.tirionPermissionMode,
      attempt: attempt + 1,
    });

    const res = await execCommand(config.tirionBin, args, {
      cwd: cloneDir,
      timeoutMs: 195_000,
      scrubSecrets: true,
    });

    let assistantSummary = `Resolve ${issue.rule} in ${issue.file}`;
    if (fs.existsSync(resultFile)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(resultFile, "utf8")) as {
          readonly final_message?: string;
          readonly answer?: string;
          readonly text?: string;
        };
        const candidate = parsed.final_message ?? parsed.answer ?? parsed.text;
        if (typeof candidate === "string" && candidate.trim().length > 0) {
          const firstLine = candidate.trim().split(/\r?\n/)[0]?.trim();
          if (firstLine && firstLine.length > 0) {
            assistantSummary = firstLine.slice(0, 120);
          }
        }
      } catch {
        // Fall back to deterministic summary
      }
    }

    if (res.timedOut) {
      return {
        ok: false,
        exitCode: res.exitCode,
        timedOut: true,
        durationMs: res.durationMs,
        summary: assistantSummary,
        error: `Tirion timed out after ${Math.round(res.durationMs / 1000)}s (model ${model})`,
      };
    }

    if (res.exitCode === 0) {
      return {
        ok: true,
        exitCode: 0,
        timedOut: false,
        durationMs: res.durationMs,
        summary: assistantSummary,
      };
    }

    const errText = (res.stderr || res.stdout).trim().slice(0, 400);
    lastOutcome = {
      ok: false,
      exitCode: res.exitCode,
      timedOut: false,
      durationMs: res.durationMs,
      summary: assistantSummary,
      error: `Tirion exited ${res.exitCode} (${model}): ${errText || "unknown error"}`,
    };

    if (isRetryableModelOrQuotaError(errText) && attempt < maxModelTries - 1) {
      modelCursor = (modelCursor + 1) % TIRION_MODEL_POOL.length;
      const waitMs = attempt >= TIRION_MODEL_POOL.length - 1 ? 65_000 : 12_000;
      logger.warn(
        "tirion",
        `Rate limit/transient error on ${model}; rotating model and backing off ${Math.round(waitMs / 1000)}s`,
        { nextModel: TIRION_MODEL_POOL[modelCursor] ?? "gemini-3.5-flash-lite" },
      );
      await new Promise((resolve) => setTimeout(resolve, waitMs));
      continue;
    }

    return lastOutcome;
  }

  return (
    lastOutcome ?? {
      ok: false,
      exitCode: 1,
      timedOut: false,
      durationMs: 0,
      summary: `Resolve ${issue.rule} in ${issue.file}`,
      error: "Tirion failed across all models in rotation pool",
    }
  );
};
