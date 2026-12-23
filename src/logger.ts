import fs from "node:fs";
import path from "node:path";
import { collectSecretValues } from "./config.js";

export type LogLevel = "INFO" | "WARN" | "ERROR" | "EVENT";

const SECRET_TOKEN_PATTERNS: readonly RegExp[] = [
  /\bsqu_[A-Za-z0-9_-]{12,}\b/g,
  /\bsqp_[A-Za-z0-9_-]{12,}\b/g,
  /\bsqa_[A-Za-z0-9_-]{12,}\b/g,
  /\bAIza[0-9A-Za-z_-]{20,}\b/g,
  /\bgh[pousr]_[A-Za-z0-9_]{20,}\b/g,
  /\bsk-[A-Za-z0-9_-]{20,}\b/g,
  /(Authorization:\s*Bearer\s+)[^\s"']+/gi,
];

export function redactSecrets(input: string, extraSecrets: readonly string[] = []): string {
  let output = input;
  const secrets = [...collectSecretValues(), ...extraSecrets].filter((s) => s.length >= 6);
  for (const secret of secrets) {
    if (output.includes(secret)) {
      output = output.split(secret).join("[REDACTED]");
    }
  }
  for (const pattern of SECRET_TOKEN_PATTERNS) {
    output = output.replace(pattern, (_match, prefix: string | undefined) => {
      if (typeof prefix === "string" && prefix.length > 0) {
        return `${prefix}[REDACTED]`;
      }
      return "[REDACTED]";
    });
  }
  return output;
}

export interface LogMetadata {
  readonly [key: string]: string | number | boolean | null | undefined;
}

export class NightShiftLogger {
  readonly logFilePath: string;
  private readonly extraSecrets: readonly string[];
  private readonly silentStdout: boolean;

  constructor(runsDir: string, options?: { readonly extraSecrets?: readonly string[]; readonly silentStdout?: boolean }) {
    fs.mkdirSync(runsDir, { recursive: true });
    this.logFilePath = path.join(runsDir, "night-shift.log");
    this.extraSecrets = options?.extraSecrets ?? [];
    this.silentStdout = options?.silentStdout ?? false;
  }

  log(level: LogLevel, step: string, message: string, meta?: LogMetadata): void {
    const ts = new Date().toISOString();
    const safeMessage = redactSecrets(message, this.extraSecrets);
    const metaSuffix = meta ? ` ${redactSecrets(JSON.stringify(meta), this.extraSecrets)}` : "";
    const line = `[${ts}] [${level}] [${step}] ${safeMessage}${metaSuffix}`;
    fs.appendFileSync(this.logFilePath, `${line}\n`, "utf8");
    if (!this.silentStdout) {
      process.stdout.write(`${line}\n`);
    }
  }

  info(step: string, message: string, meta?: LogMetadata): void {
    this.log("INFO", step, message, meta);
  }

  warn(step: string, message: string, meta?: LogMetadata): void {
    this.log("WARN", step, message, meta);
  }

  error(step: string, message: string, meta?: LogMetadata): void {
    this.log("ERROR", step, message, meta);
  }

  event(step: string, message: string, meta?: LogMetadata): void {
    this.log("EVENT", step, message, meta);
  }
}
