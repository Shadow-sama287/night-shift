import dotenv from "dotenv";
import fs from "node:fs";
import path from "node:path";

export type TirionPermissionMode = "allow-and-record" | "fail-on-ask" | "auto-approve-ask";

export interface NightShiftConfig {
  readonly projectRoot: string;
  readonly runsDir: string;
  readonly targetRepoUrl: string;
  readonly fixerCloneDir: string;
  readonly tirionBin: string;
  readonly tirionPermissionMode: TirionPermissionMode;
  readonly tickMinutes: number;
  readonly shiftHours: number;
  readonly maxFixesPerRun: number | undefined;
  readonly dryRunMode: boolean;
  readonly geminiApiKey: string | undefined;
  readonly sonarToken: string | undefined;
  readonly sonarOrg: string | undefined;
  readonly sonarProjectKey: string | undefined;
  readonly omegaModel: string;
}

const DEFAULT_WINDOWS_TIRION = "C:\\Users\\Karan\\AppData\\Local\\Programs\\tirion\\tirion.exe";
const DEFAULT_TARGET_REPO_URL = "https://github.com/Shadow-sama287/goal-tracker-2027.git";
const DEFAULT_FIXER_CLONE_DIR = "../goal-tracker-2027-fixer";

function parsePositiveNumber(raw: string | undefined, fallback: number): number {
  if (!raw || raw.trim().length === 0) {
    return fallback;
  }
  const parsed = Number(raw.trim());
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return fallback;
  }
  return parsed;
}

function parseOptionalPositiveInt(raw: string | undefined): number | undefined {
  if (!raw || raw.trim().length === 0) {
    return undefined;
  }
  const parsed = Number.parseInt(raw.trim(), 10);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return undefined;
  }
  return parsed;
}

function parseBoolean(raw: string | undefined, fallback: boolean): boolean {
  if (!raw || raw.trim().length === 0) {
    return fallback;
  }
  const normalized = raw.trim().toLowerCase();
  if (normalized === "true" || normalized === "1" || normalized === "yes") {
    return true;
  }
  if (normalized === "false" || normalized === "0" || normalized === "no") {
    return false;
  }
  return fallback;
}

function parsePermissionMode(raw: string | undefined): TirionPermissionMode {
  const trimmed = raw?.trim();
  if (trimmed === "fail-on-ask" || trimmed === "auto-approve-ask" || trimmed === "allow-and-record") {
    return trimmed;
  }
  return "allow-and-record";
}

function nonEmpty(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed && trimmed.length > 0 ? trimmed : undefined;
}

export function resolveTirionBinary(configured: string | undefined): string {
  const candidate = nonEmpty(configured);
  if (candidate && fs.existsSync(candidate)) {
    return candidate;
  }
  if (fs.existsSync(DEFAULT_WINDOWS_TIRION)) {
    return DEFAULT_WINDOWS_TIRION;
  }
  return candidate ?? "tirion";
}

export interface LoadConfigOverrides {
  readonly projectRoot?: string;
  readonly runsDir?: string;
  readonly fixerCloneDir?: string;
  readonly targetRepoUrl?: string;
  readonly dryRun?: boolean;
  readonly tickMinutes?: number;
  readonly shiftHours?: number;
  readonly maxFixesPerRun?: number;
}

export function loadConfig(overrides: LoadConfigOverrides = {}): NightShiftConfig {
  const projectRoot = path.resolve(overrides.projectRoot ?? process.cwd());
  const envPath = path.join(projectRoot, ".env");
  if (fs.existsSync(envPath)) {
    dotenv.config({ path: envPath, quiet: true });
  }

  const dryRunMode = overrides.dryRun ?? parseBoolean(process.env.DRY_RUN_MODE, false);
  const defaultTick = dryRunMode ? 2 : 30;
  const defaultHours = dryRunMode ? 0.1 : 6;

  const tickMinutes = overrides.tickMinutes ?? (dryRunMode ? 2 : parsePositiveNumber(process.env.TICK_MINUTES, defaultTick));
  const shiftHours = overrides.shiftHours ?? (dryRunMode ? 0.1 : parsePositiveNumber(process.env.SHIFT_HOURS, defaultHours));
  const maxFixesPerRun = overrides.maxFixesPerRun ?? parseOptionalPositiveInt(process.env.MAX_FIXES_PER_RUN);

  const rawCloneDir = overrides.fixerCloneDir ?? nonEmpty(process.env.FIXER_CLONE_DIR) ?? DEFAULT_FIXER_CLONE_DIR;
  const fixerCloneDir = path.isAbsolute(rawCloneDir) ? rawCloneDir : path.resolve(projectRoot, rawCloneDir);
  const runsDir = path.resolve(overrides.runsDir ?? path.join(projectRoot, "runs"));

  return {
    projectRoot,
    runsDir,
    targetRepoUrl: overrides.targetRepoUrl ?? nonEmpty(process.env.TARGET_REPO_URL) ?? DEFAULT_TARGET_REPO_URL,
    fixerCloneDir,
    tirionBin: resolveTirionBinary(process.env.TIRION_BIN),
    tirionPermissionMode: parsePermissionMode(process.env.TIRION_PERMISSION_MODE),
    tickMinutes,
    shiftHours,
    maxFixesPerRun,
    dryRunMode,
    geminiApiKey: nonEmpty(process.env.GEMINI_API_KEY) ?? nonEmpty(process.env.GOOGLE_API_KEY),
    sonarToken: nonEmpty(process.env.SONAR_TOKEN),
    sonarOrg: nonEmpty(process.env.SONAR_ORG),
    sonarProjectKey: nonEmpty(process.env.SONAR_PROJECT_KEY),
    omegaModel: nonEmpty(process.env.OMEGA_MODEL) ?? "google:gemini-2.5-flash",
  };
}

const SECRET_ENV_KEYS = [
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "SONAR_TOKEN",
  "OPENAI_API_KEY",
  "ANTHROPIC_API_KEY",
  "GITHUB_TOKEN",
  "GH_TOKEN",
] as const;

export function collectSecretValues(env: NodeJS.ProcessEnv = process.env): string[] {
  const secrets = new Set<string>();
  for (const key of SECRET_ENV_KEYS) {
    const val = env[key]?.trim();
    if (val && val.length >= 6) {
      secrets.add(val);
    }
  }
  return Array.from(secrets);
}
