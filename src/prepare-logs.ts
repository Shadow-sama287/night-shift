import fs from "node:fs";
import path from "node:path";
import { collectSecretValues, loadConfig } from "./config.js";

const TEXT_ARTIFACTS = [
  "night-shift.log",
  "attempts.jsonl",
  "morning-report.md",
  "morning-report.facts.json",
  "morning-report.html",
] as const;

const BINARY_ARTIFACTS = ["morning-report.wav"] as const;

const SECRET_REGEXES: ReadonlyArray<{ readonly name: string; readonly regex: RegExp }> = [
  { name: "Sonar user/project/analysis token", regex: /\bsq[upa]_[A-Za-z0-9_-]{12,}\b/ },
  { name: "Google API key", regex: /\bAIza[0-9A-Za-z_-]{20,}\b/ },
  { name: "GitHub token", regex: /\bgh[pousr]_[A-Za-z0-9_]{20,}\b/ },
  { name: "Bearer token", regex: /Authorization:\s*Bearer\s+(?!\[REDACTED\])[^\s"']{8,}/i },
  { name: "OpenAI/Anthropic sk- token", regex: /\bsk-[A-Za-z0-9_-]{20,}\b/ },
];

interface SecretFinding {
  readonly file: string;
  readonly lineNumber: number;
  readonly reason: string;
}

function scanContentForSecrets(
  fileName: string,
  content: string,
  envSecrets: readonly string[],
): SecretFinding[] {
  const findings: SecretFinding[] = [];
  const lines = content.split(/\r?\n/);

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? "";
    const lineNumber = i + 1;

    for (const secret of envSecrets) {
      if (line.includes(secret)) {
        findings.push({
          file: fileName,
          lineNumber,
          reason: "Matches active .env secret value",
        });
      } else if (secret.length >= 10 && line.includes(secret.slice(0, 10))) {
        findings.push({
          file: fileName,
          lineNumber,
          reason: "Matches active .env secret 10-char prefix",
        });
      }
    }

    for (const pattern of SECRET_REGEXES) {
      if (pattern.regex.test(line)) {
        findings.push({
          file: fileName,
          lineNumber,
          reason: `Matches secret pattern (${pattern.name})`,
        });
      }
    }
  }

  return findings;
}

function main(): void {
  const config = loadConfig();
  const submittedDir = path.join(config.runsDir, "submitted");
  fs.mkdirSync(submittedDir, { recursive: true });

  const envSecrets = collectSecretValues();
  const allFindings: SecretFinding[] = [];
  const copied: string[] = [];
  const missing: string[] = [];

  for (const fileName of TEXT_ARTIFACTS) {
    const srcPath = path.join(config.runsDir, fileName);
    if (!fs.existsSync(srcPath)) {
      missing.push(fileName);
      continue;
    }

    const content = fs.readFileSync(srcPath, "utf8");
    const findings = scanContentForSecrets(fileName, content, envSecrets);
    allFindings.push(...findings);
    if (findings.length === 0) {
      fs.writeFileSync(path.join(submittedDir, fileName), content, "utf8");
      copied.push(fileName);
    }
  }

  for (const fileName of BINARY_ARTIFACTS) {
    const srcPath = path.join(config.runsDir, fileName);
    if (fs.existsSync(srcPath)) {
      fs.copyFileSync(srcPath, path.join(submittedDir, fileName));
      copied.push(fileName);
    }
  }

  if (allFindings.length > 0) {
    console.error("SECRET LEAK DETECTED — aborting prepare-logs!");
    for (const finding of allFindings) {
      console.error(`  - ${finding.file}:${finding.lineNumber}: ${finding.reason}`);
    }
    process.exitCode = 1;
    return;
  }

  console.log(`Prepared ${copied.length} secret-clean artifact(s) in ${submittedDir}: ${copied.join(", ") || "none"}`);
  if (missing.length > 0) {
    console.log(`Skipped missing artifact(s): ${missing.join(", ")}`);
  }
}

main();
