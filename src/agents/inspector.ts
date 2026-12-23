import fs from "node:fs";
import path from "node:path";
import { createProviderFromModel, runAgent, writeFileAtomicSync } from "@future-agi/omega-core";
import type { AttemptsLedger } from "../attempts.js";
import type { NightShiftConfig } from "../config.js";
import type { CommittedFixRecord } from "../git-manager.js";
import type { NightShiftLogger } from "../logger.js";
import type { SonarIssue, SonarSnapshot } from "../sonar.js";

export interface ClassifiedIssue {
  readonly issue: SonarIssue;
  readonly priority: number;
  readonly category: "mechanical" | "reliability" | "accessibility" | "security_review" | "code_smell";
  readonly fixWithHumanReview: boolean;
  readonly rationale: string;
}

export interface InspectionPlan {
  readonly createdAt: string;
  readonly classifierMode: "omega-gemini" | "deterministic-fallback";
  readonly totalInSnapshot: number;
  readonly alreadyCommittedCount: number;
  readonly skippedTwoStrikeCount: number;
  readonly queue: readonly ClassifiedIssue[];
  readonly note?: string;
}

function isSecurityHumanReviewIssue(issue: SonarIssue): boolean {
  const lowerMsg = issue.message.toLowerCase();
  const lowerRule = issue.rule.toLowerCase();
  const lowerFile = issue.file.replaceAll("\\", "/").toLowerCase();
  if (issue.type === "VULNERABILITY" || issue.type === "SECURITY_HOTSPOT" || lowerRule.startsWith("tssecurity:")) {
    return true;
  }
  if (lowerFile.endsWith("src/cli.ts") && (lowerMsg.includes("path") || lowerMsg.includes("traversal") || lowerRule.includes("s2083") || lowerRule.includes("s6549"))) {
    return true;
  }
  return lowerMsg.includes("path traversal") || lowerMsg.includes("command injection") || lowerMsg.includes("prototype pollution");
}

function classifyDeterministicSingle(issue: SonarIssue): ClassifiedIssue {
  const lowerMsg = issue.message.toLowerCase();
  const lowerRule = issue.rule.toLowerCase();

  if (isSecurityHumanReviewIssue(issue)) {
    return {
      issue,
      priority: 30,
      category: "security_review",
      fixWithHumanReview: true,
      rationale: "Security/path-traversal issue required for Security Rating A; fix and flag needs human review.",
    };
  }

  if (
    lowerMsg.includes("isnan") ||
    lowerMsg.includes("isfinite") ||
    lowerRule.includes("s7773") ||
    lowerRule.includes("s2688") ||
    lowerMsg.includes("localecompare") ||
    lowerRule.includes("s2871")
  ) {
    return {
      issue,
      priority: 10,
      category: "mechanical",
      fixWithHumanReview: false,
      rationale: "Safe mechanical modern JS/TS replacement (Number.isNaN/Number.isFinite/localeCompare).",
    };
  }

  if (
    lowerRule.startsWith("web:") ||
    lowerMsg.includes("label") ||
    lowerMsg.includes("accessible") ||
    lowerMsg.includes("aria")
  ) {
    return {
      issue,
      priority: 15,
      category: "accessibility",
      fixWithHumanReview: false,
      rationale: "Safe accessibility/HTML attribute fix.",
    };
  }

  if (issue.type === "BUG" || issue.severity === "BLOCKER" || issue.severity === "CRITICAL") {
    return {
      issue,
      priority: 20,
      category: "reliability",
      fixWithHumanReview: false,
      rationale: "Reliability bug prioritized ahead of routine code smells.",
    };
  }

  return {
    issue,
    priority: 25,
    category: "code_smell",
    fixWithHumanReview: false,
    rationale: "Standard SonarQube maintainability issue.",
  };
}

function isAlreadyCommitted(issue: SonarIssue, commits: readonly CommittedFixRecord[]): boolean {
  const normalizedFile = issue.file.replaceAll("\\", "/");
  for (const commit of commits) {
    if (commit.issueKey && commit.issueKey === issue.key) {
      return true;
    }
    if (
      commit.rule &&
      commit.rule === issue.rule &&
      commit.files.some((f) => f.replaceAll("\\", "/") === normalizedFile)
    ) {
      // Only treat rule+file as duplicate when issue key matched or single-rule file fix already landed
      if (!commit.issueKey) {
        return true;
      }
    }
  }
  return false;
}

interface LlmClassificationItem {
  readonly key: string;
  readonly priority: number;
  readonly category: ClassifiedIssue["category"];
  readonly fix_with_human_review: boolean;
  readonly rationale: string;
}

function extractJsonArray(raw: string): LlmClassificationItem[] | undefined {
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(raw);
  const candidate = (fenced?.[1] ?? raw).trim();
  const start = candidate.indexOf("[");
  const end = candidate.lastIndexOf("]");
  if (start < 0 || end <= start) {
    return undefined;
  }
  try {
    const parsed = JSON.parse(candidate.slice(start, end + 1)) as unknown;
    if (!Array.isArray(parsed)) {
      return undefined;
    }
    return parsed as LlmClassificationItem[];
  } catch {
    return undefined;
  }
}

export async function runGrumpyInspector(params: {
  readonly snapshot: SonarSnapshot;
  readonly committedFixes: readonly CommittedFixRecord[];
  readonly attemptsLedger: AttemptsLedger;
  readonly config: NightShiftConfig;
  readonly logger: NightShiftLogger;
  readonly disableLlm?: boolean;
}): Promise<InspectionPlan> {
  const { snapshot, committedFixes, attemptsLedger, config, logger, disableLlm } = params;
  let alreadyCommittedCount = 0;
  let skippedTwoStrikeCount = 0;
  const remaining: SonarIssue[] = [];

  for (const issue of snapshot.issues) {
    if (isAlreadyCommitted(issue, committedFixes)) {
      alreadyCommittedCount += 1;
      continue;
    }
    if (attemptsLedger.isSkipped(issue.key)) {
      skippedTwoStrikeCount += 1;
      continue;
    }
    remaining.push(issue);
  }

  const deterministicByKey = new Map<string, ClassifiedIssue>();
  for (const issue of remaining) {
    deterministicByKey.set(issue.key, classifyDeterministicSingle(issue));
  }

  let classifierMode: InspectionPlan["classifierMode"] = "deterministic-fallback";
  let classified: ClassifiedIssue[] = Array.from(deterministicByKey.values());
  let note: string | undefined;

  if (remaining.length > 0 && !disableLlm && config.geminiApiKey) {
    try {
      const provider = createProviderFromModel(config.omegaModel, {
        apiKey: config.geminiApiKey,
      });

      const compactIssues = remaining.map((i) => ({
        key: i.key,
        rule: i.rule,
        severity: i.severity,
        type: i.type,
        file: i.file,
        message: i.message,
      }));

      const prompt = [
        "Classify and prioritize these open SonarQube issues for overnight automated remediation.",
        "Return ONLY a JSON array of objects with exact fields: key, priority (integer 1-100, lower runs first), category (one of: mechanical, accessibility, reliability, code_smell, security_review), fix_with_human_review (boolean), rationale (short string).",
        "Rules:",
        "- Put safe mechanical fixes (isNaN/isFinite -> Number.isNaN/Number.isFinite, localeCompare, accessibility labels) first (priority 10-15).",
        "- Put reliability bugs next (priority 20), then routine code smells (priority 25).",
        "- Mark any path-traversal / security vulnerability (especially in src/cli.ts) with fix_with_human_review: true and priority 30 so it gets fixed for Security Rating A AND flagged for morning review.",
        "",
        JSON.stringify(compactIssues),
      ].join("\n");

      const output = await runAgent(
        {
          id: "grumpy-inspector",
          name: "Grumpy Inspector",
          instructions:
            "You are Agent 1 (The Grumpy Inspector), a meticulous static-analysis triager. Output strict JSON arrays only.",
          model: provider.id,
          tools: [],
          temperature: 0.1,
        },
        prompt,
        { providers: [provider] },
      );

      const rawText =
        typeof output.content === "string"
          ? output.content
          : output.content
              .map((part) => (part.type === "text" ? part.text : ""))
              .join("\n");
      const items = extractJsonArray(rawText);
      if (items && items.length > 0) {
        const merged: ClassifiedIssue[] = [];
        const byKey = new Map(items.map((item) => [item.key, item]));
        for (const issue of remaining) {
          const fallback = deterministicByKey.get(issue.key)!;
          const llmItem = byKey.get(issue.key);
          if (llmItem && Number.isFinite(llmItem.priority)) {
            const mustReview = fallback.fixWithHumanReview || Boolean(llmItem.fix_with_human_review);
            const validCategories = new Set([
              "mechanical",
              "reliability",
              "accessibility",
              "security_review",
              "code_smell",
            ]);
            const category = validCategories.has(llmItem.category) ? llmItem.category : fallback.category;
            merged.push({
              issue,
              priority: Math.max(1, Math.min(100, Math.round(llmItem.priority))),
              category,
              fixWithHumanReview: mustReview,
              rationale: typeof llmItem.rationale === "string" && llmItem.rationale.trim().length > 0
                ? llmItem.rationale.trim()
                : fallback.rationale,
            });
          } else {
            merged.push(fallback);
          }
        }
        classified = merged;
        classifierMode = "omega-gemini";
      } else {
        note = "Inspector LLM output was not parseable JSON; used deterministic rule classifier.";
      }
    } catch (err) {
      note = `Inspector LLM unavailable (${err instanceof Error ? err.message : String(err)}); used deterministic rule classifier.`;
      logger.warn("inspector", note);
    }
  } else if (remaining.length > 0 && !config.geminiApiKey) {
    note = "GEMINI_API_KEY not configured; used deterministic rule classifier.";
  }

  classified.sort((a, b) => {
    if (a.priority !== b.priority) {
      return a.priority - b.priority;
    }
    return a.issue.file.localeCompare(b.issue.file) || a.issue.key.localeCompare(b.issue.key);
  });

  const plan: InspectionPlan = {
    createdAt: new Date().toISOString(),
    classifierMode,
    totalInSnapshot: snapshot.issues.length,
    alreadyCommittedCount,
    skippedTwoStrikeCount,
    queue: classified,
    ...(note ? { note } : {}),
  };

  saveInspectionPlan(config.runsDir, plan);
  logger.info("inspector", `Triaged ${snapshot.issues.length} snapshot issue(s): ${classified.length} queued, ${alreadyCommittedCount} already committed, ${skippedTwoStrikeCount} two-strike skipped`, {
    mode: classifierMode,
    humanReviewCount: classified.filter((c) => c.fixWithHumanReview).length,
  });

  return plan;
}

export function inspectionPlanPath(runsDir: string): string {
  return path.join(runsDir, "inspection-plan.json");
}

export function saveInspectionPlan(runsDir: string, plan: InspectionPlan): void {
  fs.mkdirSync(runsDir, { recursive: true });
  writeFileAtomicSync(inspectionPlanPath(runsDir), `${JSON.stringify(plan, null, 2)}\n`);
}

export function loadInspectionPlan(runsDir: string): InspectionPlan | undefined {
  const filePath = inspectionPlanPath(runsDir);
  if (!fs.existsSync(filePath)) {
    return undefined;
  }
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8")) as InspectionPlan;
  } catch {
    return undefined;
  }
}
