import fs from "node:fs";
import path from "node:path";
import { redactSecrets } from "./logger.js";

export type AttemptStatus = "started" | "finished" | "failed" | "rejected" | "skipped";

export interface AttemptEntry {
  readonly timestamp: string;
  readonly issueKey: string;
  readonly rule: string;
  readonly file: string;
  readonly status: AttemptStatus;
  readonly reason?: string;
  readonly commitSha?: string;
}

export interface DetectedCrash {
  readonly issueKey: string;
  readonly rule: string;
  readonly file: string;
  readonly startedAt: string;
}

export interface ReconciledAttempts {
  readonly entries: readonly AttemptEntry[];
  readonly crashedAttempts: readonly DetectedCrash[];
  readonly strikeCounts: ReadonlyMap<string, number>;
  readonly skippedIssues: ReadonlyMap<string, string>;
  readonly finishedIssues: ReadonlySet<string>;
}

export const TWO_STRIKE_LIMIT = 2;

export class AttemptsLedger {
  readonly filePath: string;

  constructor(runsDir: string) {
    fs.mkdirSync(runsDir, { recursive: true });
    this.filePath = path.join(runsDir, "attempts.jsonl");
  }

  append(entry: Omit<AttemptEntry, "timestamp"> & { readonly timestamp?: string }): AttemptEntry {
    const record: AttemptEntry = {
      timestamp: entry.timestamp ?? new Date().toISOString(),
      issueKey: entry.issueKey,
      rule: entry.rule,
      file: entry.file,
      status: entry.status,
      ...(entry.reason !== undefined ? { reason: redactSecrets(entry.reason) } : {}),
      ...(entry.commitSha !== undefined ? { commitSha: entry.commitSha } : {}),
    };
    fs.appendFileSync(this.filePath, `${JSON.stringify(record)}\n`, "utf8");
    return record;
  }

  readAll(): AttemptEntry[] {
    if (!fs.existsSync(this.filePath)) {
      return [];
    }
    const raw = fs.readFileSync(this.filePath, "utf8");
    const entries: AttemptEntry[] = [];
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (trimmed.length === 0) {
        continue;
      }
      try {
        const parsed = JSON.parse(trimmed) as AttemptEntry;
        if (parsed && typeof parsed.issueKey === "string" && typeof parsed.status === "string") {
          entries.push(parsed);
        }
      } catch {
        // Ignore truncated trailing line after a hard crash
      }
    }
    return entries;
  }

  reconcile(): ReconciledAttempts {
    const entries = this.readAll();
    const openStarts = new Map<string, AttemptEntry>();
    const crashedAttempts: DetectedCrash[] = [];
    const strikeCounts = new Map<string, number>();
    const skippedIssues = new Map<string, string>();
    const finishedIssues = new Set<string>();

    const incrementStrike = (issueKey: string): void => {
      strikeCounts.set(issueKey, (strikeCounts.get(issueKey) ?? 0) + 1);
    };

    for (const entry of entries) {
      if (entry.status === "started") {
        const prevOpen = openStarts.get(entry.issueKey);
        if (prevOpen) {
          crashedAttempts.push({
            issueKey: prevOpen.issueKey,
            rule: prevOpen.rule,
            file: prevOpen.file,
            startedAt: prevOpen.timestamp,
          });
          incrementStrike(prevOpen.issueKey);
        }
        openStarts.set(entry.issueKey, entry);
      } else if (entry.status === "finished") {
        openStarts.delete(entry.issueKey);
        finishedIssues.add(entry.issueKey);
      } else if (entry.status === "failed" || entry.status === "rejected") {
        openStarts.delete(entry.issueKey);
        incrementStrike(entry.issueKey);
      } else if (entry.status === "skipped") {
        openStarts.delete(entry.issueKey);
        skippedIssues.set(entry.issueKey, entry.reason ?? "gave up on this one");
      }
    }

    // Any remaining open 'started' entry without a terminal event is an orphaned crash
    for (const orphaned of openStarts.values()) {
      crashedAttempts.push({
        issueKey: orphaned.issueKey,
        rule: orphaned.rule,
        file: orphaned.file,
        startedAt: orphaned.timestamp,
      });
      incrementStrike(orphaned.issueKey);
    }

    for (const [issueKey, strikes] of strikeCounts.entries()) {
      if (strikes >= TWO_STRIKE_LIMIT && !finishedIssues.has(issueKey) && !skippedIssues.has(issueKey)) {
        skippedIssues.set(issueKey, `Reached ${strikes} failed/crashed attempts (2-strike skip)`);
      }
    }

    return {
      entries,
      crashedAttempts,
      strikeCounts,
      skippedIssues,
      finishedIssues,
    };
  }

  reconcileOrphansOnStartup(): DetectedCrash[] {
    const reconciled = this.reconcile();
    const entries = reconciled.entries;
    const activeOpen = new Map<string, AttemptEntry>();
    for (const entry of entries) {
      if (entry.status === "started") {
        activeOpen.set(entry.issueKey, entry);
      } else {
        activeOpen.delete(entry.issueKey);
      }
    }

    const newlyLoggedCrashes: DetectedCrash[] = [];
    for (const orphaned of activeOpen.values()) {
      const crash: DetectedCrash = {
        issueKey: orphaned.issueKey,
        rule: orphaned.rule,
        file: orphaned.file,
        startedAt: orphaned.timestamp,
      };
      newlyLoggedCrashes.push(crash);
      this.append({
        issueKey: orphaned.issueKey,
        rule: orphaned.rule,
        file: orphaned.file,
        status: "failed",
        reason: `crashed_mid_attempt (orphaned started at ${orphaned.timestamp})`,
      });
    }

    // After recording any orphaned crash failures, emit explicit skipped entries for 2-strike issues
    const updated = this.reconcile();
    const alreadyExplicitlySkipped = new Set(
      updated.entries.filter((e) => e.status === "skipped").map((e) => e.issueKey),
    );
    for (const [issueKey, strikes] of updated.strikeCounts.entries()) {
      if (
        strikes >= TWO_STRIKE_LIMIT &&
        !updated.finishedIssues.has(issueKey) &&
        !alreadyExplicitlySkipped.has(issueKey)
      ) {
        const lastEntry = [...updated.entries].reverse().find((e) => e.issueKey === issueKey);
        this.append({
          issueKey,
          rule: lastEntry?.rule ?? "unknown",
          file: lastEntry?.file ?? "unknown",
          status: "skipped",
          reason: `gave up on this one after ${strikes} failed/crashed attempts`,
        });
      }
    }

    return newlyLoggedCrashes;
  }

  getStrikeCount(issueKey: string): number {
    return this.reconcile().strikeCounts.get(issueKey) ?? 0;
  }

  isSkipped(issueKey: string): boolean {
    const rec = this.reconcile();
    return rec.skippedIssues.has(issueKey) || (rec.strikeCounts.get(issueKey) ?? 0) >= TWO_STRIKE_LIMIT;
  }
}
