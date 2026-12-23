import fs from "node:fs";
import path from "node:path";
import type { NightShiftLogger } from "./logger.js";
import { execCommand } from "./process-utils.js";

export const NIGHT_SHIFT_BRANCH = "night-shift";

export interface CommittedFixRecord {
  readonly sha: string;
  readonly timestamp: string;
  readonly subject: string;
  readonly issueKey: string | undefined;
  readonly rule: string | undefined;
  readonly files: readonly string[];
}

export interface ProtectedPathsResult {
  readonly ok: boolean;
  readonly changedFiles: readonly string[];
  readonly violations: readonly string[];
}

const PROTECTED_PATTERNS: readonly RegExp[] = [
  /^sonar-project\.properties$/i,
  /^\.github(\/|$)/i,
  /^package-lock\.json$/i,
  /^\.env(\..+)?$/i,
  /(^|\/)\.env(\..+)?$/i,
];

export function isProtectedPath(relativePath: string): boolean {
  const normalized = relativePath.replaceAll("\\", "/").replace(/^\.\//, "");
  if (normalized.length === 0) {
    return false;
  }
  if (path.isAbsolute(normalized) || normalized.startsWith("../") || normalized === "..") {
    return true;
  }
  return PROTECTED_PATTERNS.some((pattern) => pattern.test(normalized));
}

export class GitManager {
  readonly cloneDir: string;
  readonly targetRepoUrl: string;
  private readonly logger: NightShiftLogger;

  constructor(cloneDir: string, targetRepoUrl: string, logger: NightShiftLogger) {
    const resolvedClone = path.resolve(cloneDir);
    const forbiddenDevFolder = path.resolve(process.cwd(), "..", "goal-tracker-2027");
    if (resolvedClone.toLowerCase() === forbiddenDevFolder.toLowerCase()) {
      throw new Error(
        `Refusing to operate on developer working copy '${forbiddenDevFolder}'. Set FIXER_CLONE_DIR to an isolated clone folder.`,
      );
    }
    this.cloneDir = resolvedClone;
    this.targetRepoUrl = targetRepoUrl;
    this.logger = logger;
  }

  async ensureCloneAndBranch(): Promise<void> {
    const gitDir = path.join(this.cloneDir, ".git");
    if (!fs.existsSync(gitDir)) {
      fs.mkdirSync(path.dirname(this.cloneDir), { recursive: true });
      this.logger.info("git", `Cloning target repo into isolated clone ${this.cloneDir}`);
      const cloneRes = await execCommand("git", ["clone", this.targetRepoUrl, this.cloneDir], {
        timeoutMs: 120_000,
        scrubSecrets: true,
      });
      if (cloneRes.exitCode !== 0) {
        throw new Error(`git clone failed: ${cloneRes.stderr.trim() || cloneRes.stdout.trim()}`);
      }
    }

    // Ensure target dependencies exist so tsc and smoke tests can run locally
    const pkgPath = path.join(this.cloneDir, "package.json");
    const nodeModulesPath = path.join(this.cloneDir, "node_modules");
    if (fs.existsSync(pkgPath) && !fs.existsSync(nodeModulesPath)) {
      this.logger.info("git", "Installing target repo dependencies in isolated clone");
      const npmCmd = process.platform === "win32" ? "npm.cmd" : "npm";
      const installRes = await execCommand(npmCmd, ["ci"], {
        cwd: this.cloneDir,
        timeoutMs: 180_000,
        scrubSecrets: true,
      });
      if (installRes.exitCode !== 0) {
        const fallbackRes = await execCommand(npmCmd, ["install"], {
          cwd: this.cloneDir,
          timeoutMs: 180_000,
          scrubSecrets: true,
        });
        if (fallbackRes.exitCode !== 0) {
          this.logger.warn("git", "npm install in clone failed; verification may be impacted", {
            stderr: fallbackRes.stderr.slice(0, 300),
          });
        }
      }
    }

    await this.fetchOrigin();
    await this.checkoutNightShiftBranch();
  }

  async fetchOrigin(): Promise<{ readonly ok: boolean; readonly detail: string }> {
    const res = await execCommand("git", ["fetch", "origin"], {
      cwd: this.cloneDir,
      timeoutMs: 60_000,
      scrubSecrets: true,
    });
    if (res.exitCode !== 0) {
      return { ok: false, detail: res.stderr.trim() || res.stdout.trim() };
    }
    return { ok: true, detail: "fetched origin" };
  }

  async checkoutNightShiftBranch(): Promise<void> {
    const checkLocal = await execCommand("git", ["rev-parse", "--verify", NIGHT_SHIFT_BRANCH], {
      cwd: this.cloneDir,
      scrubSecrets: true,
    });

    if (checkLocal.exitCode === 0) {
      const co = await execCommand("git", ["checkout", NIGHT_SHIFT_BRANCH], {
        cwd: this.cloneDir,
        scrubSecrets: true,
      });
      if (co.exitCode !== 0) {
        throw new Error(`git checkout ${NIGHT_SHIFT_BRANCH} failed: ${co.stderr.trim()}`);
      }
      return;
    }

    const checkRemote = await execCommand(
      "git",
      ["rev-parse", "--verify", `origin/${NIGHT_SHIFT_BRANCH}`],
      { cwd: this.cloneDir, scrubSecrets: true },
    );

    const createArgs =
      checkRemote.exitCode === 0
        ? ["checkout", "-b", NIGHT_SHIFT_BRANCH, `origin/${NIGHT_SHIFT_BRANCH}`]
        : ["checkout", "-b", NIGHT_SHIFT_BRANCH];

    const created = await execCommand("git", createArgs, {
      cwd: this.cloneDir,
      scrubSecrets: true,
    });
    if (created.exitCode !== 0) {
      throw new Error(`git checkout -b ${NIGHT_SHIFT_BRANCH} failed: ${created.stderr.trim()}`);
    }
    this.logger.info("git", `Checked out working branch '${NIGHT_SHIFT_BRANCH}'`);
  }

  async getCurrentBranch(): Promise<string> {
    const res = await execCommand("git", ["rev-parse", "--abbrev-ref", "HEAD"], {
      cwd: this.cloneDir,
      scrubSecrets: true,
    });
    return res.stdout.trim();
  }

  async resetClean(): Promise<void> {
    const resetRes = await execCommand("git", ["reset", "--hard", "HEAD"], {
      cwd: this.cloneDir,
      scrubSecrets: true,
    });
    if (resetRes.exitCode !== 0) {
      throw new Error(`git reset --hard HEAD failed: ${resetRes.stderr.trim()}`);
    }
    // NEVER pass -x so ignored files (.env, node_modules, etc.) stay untouched
    const cleanRes = await execCommand("git", ["clean", "-fd"], {
      cwd: this.cloneDir,
      scrubSecrets: true,
    });
    if (cleanRes.exitCode !== 0) {
      throw new Error(`git clean -fd failed: ${cleanRes.stderr.trim()}`);
    }
  }

  async hasDirtyTree(): Promise<boolean> {
    const res = await execCommand("git", ["status", "--porcelain"], {
      cwd: this.cloneDir,
      scrubSecrets: true,
    });
    return res.stdout.trim().length > 0;
  }

  async checkProtectedPaths(): Promise<ProtectedPathsResult> {
    const diffRes = await execCommand("git", ["diff", "--name-only"], {
      cwd: this.cloneDir,
      scrubSecrets: true,
    });
    const stagedRes = await execCommand("git", ["diff", "--cached", "--name-only"], {
      cwd: this.cloneDir,
      scrubSecrets: true,
    });
    const untrackedRes = await execCommand("git", ["ls-files", "--others", "--exclude-standard"], {
      cwd: this.cloneDir,
      scrubSecrets: true,
    });

    const changedSet = new Set<string>();
    for (const block of [diffRes.stdout, stagedRes.stdout, untrackedRes.stdout]) {
      for (const rawLine of block.split(/\r?\n/)) {
        const trimmed = rawLine.trim();
        if (trimmed.length > 0) {
          changedSet.add(trimmed);
        }
      }
    }

    const changedFiles = Array.from(changedSet).sort((a, b) => a.localeCompare(b));
    const violations = changedFiles.filter((filePath) => {
      const resolved = path.resolve(this.cloneDir, filePath);
      const rel = path.relative(this.cloneDir, resolved);
      return isProtectedPath(filePath) || isProtectedPath(rel);
    });

    return {
      ok: violations.length === 0,
      changedFiles,
      violations,
    };
  }

  async commitFix(summary: string, issueKey: string, rule: string): Promise<string> {
    const branch = await this.getCurrentBranch();
    if (branch !== NIGHT_SHIFT_BRANCH) {
      throw new Error(
        `Safety refusal: expected branch '${NIGHT_SHIFT_BRANCH}', found '${branch}'. Night Shift never commits to main.`,
      );
    }

    const guard = await this.checkProtectedPaths();
    if (!guard.ok) {
      await this.resetClean();
      throw new Error(`Protected-paths violation rejected: ${guard.violations.join(", ")}`);
    }
    if (guard.changedFiles.length === 0) {
      throw new Error("No modified files to commit.");
    }

    const addRes = await execCommand("git", ["add", "-A"], {
      cwd: this.cloneDir,
      scrubSecrets: true,
    });
    if (addRes.exitCode !== 0) {
      throw new Error(`git add failed: ${addRes.stderr.trim()}`);
    }

    const cleanSummary = summary.replaceAll(/\s+/g, " ").trim().slice(0, 72);
    const commitMsg = `fix(sonar): ${cleanSummary}\n\nSonar-Issue: ${issueKey}\nSonar-Rule: ${rule}\n`;
    const commitRes = await execCommand("git", ["commit", "-m", commitMsg], {
      cwd: this.cloneDir,
      scrubSecrets: true,
    });
    if (commitRes.exitCode !== 0) {
      throw new Error(`git commit failed: ${commitRes.stderr.trim() || commitRes.stdout.trim()}`);
    }

    const shaRes = await execCommand("git", ["rev-parse", "--short", "HEAD"], {
      cwd: this.cloneDir,
      scrubSecrets: true,
    });
    return shaRes.stdout.trim();
  }

  async getCommittedFixes(): Promise<CommittedFixRecord[]> {
    const branchExists = await execCommand("git", ["rev-parse", "--verify", NIGHT_SHIFT_BRANCH], {
      cwd: this.cloneDir,
      scrubSecrets: true,
    });
    if (branchExists.exitCode !== 0) {
      return [];
    }

    const logRes = await execCommand(
      "git",
      [
        "log",
        NIGHT_SHIFT_BRANCH,
        "--format=---COMMIT---%n%H%n%aI%n%s%n%b%n---FILES---",
        "--name-only",
      ],
      { cwd: this.cloneDir, scrubSecrets: true },
    );

    if (logRes.exitCode !== 0 || logRes.stdout.trim().length === 0) {
      return [];
    }

    const records: CommittedFixRecord[] = [];
    const blocks = logRes.stdout.split("---COMMIT---").slice(1);

    for (const block of blocks) {
      const parts = block.split("---FILES---");
      const headerPart = parts[0] ?? "";
      const filesPart = parts[1] ?? "";
      const lines = headerPart.trim().split(/\r?\n/);
      const sha = lines[0]?.trim() ?? "";
      const timestamp = lines[1]?.trim() ?? "";
      const subject = lines[2]?.trim() ?? "";
      const bodyLines = lines.slice(3);

      let issueKey: string | undefined;
      let rule: string | undefined;
      for (const bodyLine of bodyLines) {
        const issueMatch = /^Sonar-Issue:\s*(.+)$/i.exec(bodyLine.trim());
        if (issueMatch?.[1]) {
          issueKey = issueMatch[1].trim();
        }
        const ruleMatch = /^Sonar-Rule:\s*(.+)$/i.exec(bodyLine.trim());
        if (ruleMatch?.[1]) {
          rule = ruleMatch[1].trim();
        }
      }

      if (!issueKey && !rule) {
        continue;
      }

      const files = filesPart
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line.length > 0);

      records.push({
        sha: sha.slice(0, 7),
        timestamp,
        subject,
        issueKey,
        rule,
        files,
      });
    }

    return records;
  }

  async getUpstreamMainDrift(): Promise<{
    readonly reachable: boolean;
    readonly commitsAheadOfBase: number;
    readonly originMainSha: string | undefined;
    readonly detail: string;
  }> {
    const fetchRes = await this.fetchOrigin();
    if (!fetchRes.ok) {
      return {
        reachable: false,
        commitsAheadOfBase: 0,
        originMainSha: undefined,
        detail: `git fetch origin failed: ${fetchRes.detail}`,
      };
    }

    const mainRefRes = await execCommand("git", ["rev-parse", "--short", "origin/main"], {
      cwd: this.cloneDir,
      scrubSecrets: true,
    });
    if (mainRefRes.exitCode !== 0) {
      return {
        reachable: true,
        commitsAheadOfBase: 0,
        originMainSha: undefined,
        detail: "origin/main ref not present",
      };
    }

    const countRes = await execCommand(
      "git",
      ["rev-list", "--count", `${NIGHT_SHIFT_BRANCH}..origin/main`],
      { cwd: this.cloneDir, scrubSecrets: true },
    );
    const parsedCount = Number.parseInt(countRes.stdout.trim(), 10);
    const commitsAhead = Number.isFinite(parsedCount) ? parsedCount : 0;
    const sha = mainRefRes.stdout.trim();
    return {
      reachable: true,
      commitsAheadOfBase: commitsAhead,
      originMainSha: sha,
      detail:
        commitsAhead > 0
          ? `origin/main (${sha}) has ${commitsAhead} new commit(s) not on ${NIGHT_SHIFT_BRANCH}`
          : `origin/main (${sha}) has no upstream drift`,
    };
  }
}
