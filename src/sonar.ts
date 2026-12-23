import fs from "node:fs";
import path from "node:path";
import { writeFileAtomicSync } from "@future-agi/omega-core";
import type { NightShiftConfig } from "./config.js";
import type { NightShiftLogger } from "./logger.js";

export interface SonarIssue {
  readonly key: string;
  readonly rule: string;
  readonly severity: string;
  readonly type: string;
  readonly component: string;
  readonly file: string;
  readonly line: number | undefined;
  readonly message: string;
  readonly effort: string | undefined;
  readonly status: string;
  readonly cleanCodeAttribute: string | undefined;
}

export interface SonarQualityGateStatus {
  readonly status: string;
  readonly failedConditions: readonly string[];
}

export interface SonarSnapshot {
  readonly fetchedAt: string;
  readonly reachable: boolean;
  readonly org: string | undefined;
  readonly projectKey: string | undefined;
  readonly qualityGate: SonarQualityGateStatus | undefined;
  readonly total: number;
  readonly issues: readonly SonarIssue[];
  readonly error?: string;
}

interface RawSonarIssue {
  readonly key?: string;
  readonly rule?: string;
  readonly severity?: string;
  readonly type?: string;
  readonly component?: string;
  readonly line?: number;
  readonly message?: string;
  readonly effort?: string;
  readonly status?: string;
  readonly cleanCodeAttribute?: string;
}

interface RawSonarSearchResponse {
  readonly total?: number;
  readonly paging?: {
    readonly pageIndex?: number;
    readonly pageSize?: number;
    readonly total?: number;
  };
  readonly issues?: readonly RawSonarIssue[];
}

interface RawQualityGateResponse {
  readonly projectStatus?: {
    readonly status?: string;
    readonly conditions?: ReadonlyArray<{
      readonly status?: string;
      readonly metricKey?: string;
      readonly actualValue?: string;
      readonly errorThreshold?: string;
    }>;
  };
}

function extractRelativeFile(component: string, projectKey: string): string {
  const prefix = `${projectKey}:`;
  if (component.startsWith(prefix)) {
    return component.slice(prefix.length);
  }
  const colonIdx = component.indexOf(":");
  return colonIdx >= 0 ? component.slice(colonIdx + 1) : component;
}

async function sonarGetJson<T>(url: string, token: string): Promise<T> {
  const response = await fetch(url, {
    method: "GET",
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/json",
    },
    signal: AbortSignal.timeout(20_000),
  });

  if (!response.ok) {
    throw new Error(`SonarQube Cloud API HTTP ${response.status} (${response.statusText})`);
  }
  return (await response.json()) as T;
}

export async function fetchSonarSnapshot(
  config: NightShiftConfig,
  logger?: NightShiftLogger,
): Promise<SonarSnapshot> {
  const fetchedAt = new Date().toISOString();
  if (!config.sonarToken || !config.sonarProjectKey) {
    const detail = "SONAR_TOKEN or SONAR_PROJECT_KEY missing; skipping live Sonar API fetch.";
    logger?.warn("sonar", detail);
    return {
      fetchedAt,
      reachable: false,
      org: config.sonarOrg,
      projectKey: config.sonarProjectKey,
      qualityGate: undefined,
      total: 0,
      issues: [],
      error: detail,
    };
  }

  try {
    const allIssues: SonarIssue[] = [];
    let page = 1;
    const pageSize = 100;
    let total = 0;

    while (page <= 10) {
      const params = new URLSearchParams({
        componentKeys: config.sonarProjectKey,
        resolved: "false",
        ps: String(pageSize),
        p: String(page),
      });
      if (config.sonarOrg) {
        params.set("organization", config.sonarOrg);
      }

      const searchUrl = `https://sonarcloud.io/api/issues/search?${params.toString()}`;
      const data = await sonarGetJson<RawSonarSearchResponse>(searchUrl, config.sonarToken);
      const rawIssues = data.issues ?? [];
      total = data.paging?.total ?? data.total ?? rawIssues.length;

      for (const raw of rawIssues) {
        if (!raw.key || !raw.rule || !raw.component) {
          continue;
        }
        allIssues.push({
          key: raw.key,
          rule: raw.rule,
          severity: raw.severity ?? "MAJOR",
          type: raw.type ?? "CODE_SMELL",
          component: raw.component,
          file: extractRelativeFile(raw.component, config.sonarProjectKey),
          line: typeof raw.line === "number" && Number.isFinite(raw.line) ? raw.line : undefined,
          message: raw.message ?? "",
          effort: raw.effort,
          status: raw.status ?? "OPEN",
          cleanCodeAttribute: raw.cleanCodeAttribute,
        });
      }

      if (allIssues.length >= total || rawIssues.length < pageSize) {
        break;
      }
      page += 1;
    }

    let qualityGate: SonarQualityGateStatus | undefined;
    try {
      const gateParams = new URLSearchParams({ projectKey: config.sonarProjectKey });
      const gateUrl = `https://sonarcloud.io/api/qualitygates/project_status?${gateParams.toString()}`;
      const gateData = await sonarGetJson<RawQualityGateResponse>(gateUrl, config.sonarToken);
      const status = gateData.projectStatus?.status ?? "UNKNOWN";
      const failedConditions = (gateData.projectStatus?.conditions ?? [])
        .filter((cond) => cond.status && cond.status !== "OK")
        .map(
          (cond) =>
            `${cond.metricKey ?? "metric"}=${cond.actualValue ?? "?"} (threshold ${cond.errorThreshold ?? "?"})`,
        );
      qualityGate = { status, failedConditions };
    } catch (gateErr) {
      logger?.warn("sonar", "Could not fetch quality gate status", {
        error: gateErr instanceof Error ? gateErr.message : String(gateErr),
      });
    }

    logger?.info("sonar", `Fetched ${allIssues.length} open SonarQube issue(s) on main`, {
      qualityGate: qualityGate?.status ?? "UNKNOWN",
    });

    return {
      fetchedAt,
      reachable: true,
      org: config.sonarOrg,
      projectKey: config.sonarProjectKey,
      qualityGate,
      total: allIssues.length,
      issues: allIssues,
    };
  } catch (err) {
    const errorMsg = err instanceof Error ? err.message : String(err);
    logger?.warn("sonar", `SonarQube Cloud API unreachable: ${errorMsg}`);
    return {
      fetchedAt,
      reachable: false,
      org: config.sonarOrg,
      projectKey: config.sonarProjectKey,
      qualityGate: undefined,
      total: 0,
      issues: [],
      error: errorMsg,
    };
  }
}

export async function fetchSonarPrSnapshot(
  config: NightShiftConfig,
  prNumber: number,
  logger?: NightShiftLogger,
): Promise<SonarSnapshot> {
  const fetchedAt = new Date().toISOString();
  if (!config.sonarToken || !config.sonarProjectKey) {
    return {
      fetchedAt,
      reachable: false,
      org: config.sonarOrg,
      projectKey: config.sonarProjectKey,
      qualityGate: undefined,
      total: 0,
      issues: [],
      error: "SONAR_TOKEN or SONAR_PROJECT_KEY missing",
    };
  }

  try {
    const params = new URLSearchParams({
      componentKeys: config.sonarProjectKey,
      pullRequest: String(prNumber),
      resolved: "false",
      ps: "100",
    });
    if (config.sonarOrg) {
      params.set("organization", config.sonarOrg);
    }

    const searchUrl = `https://sonarcloud.io/api/issues/search?${params.toString()}`;
    const data = await sonarGetJson<RawSonarSearchResponse>(searchUrl, config.sonarToken);
    const issues: SonarIssue[] = [];
    for (const raw of data.issues ?? []) {
      if (!raw.key || !raw.rule || !raw.component) continue;
      issues.push({
        key: raw.key,
        rule: raw.rule,
        severity: raw.severity ?? "MAJOR",
        type: raw.type ?? "CODE_SMELL",
        component: raw.component,
        file: extractRelativeFile(raw.component, config.sonarProjectKey),
        line: typeof raw.line === "number" && Number.isFinite(raw.line) ? raw.line : undefined,
        message: raw.message ?? "",
        effort: raw.effort,
        status: raw.status ?? "OPEN",
        cleanCodeAttribute: raw.cleanCodeAttribute,
      });
    }

    const gateParams = new URLSearchParams({
      projectKey: config.sonarProjectKey,
      pullRequest: String(prNumber),
    });
    const gateData = await sonarGetJson<RawQualityGateResponse>(
      `https://sonarcloud.io/api/qualitygates/project_status?${gateParams.toString()}`,
      config.sonarToken,
    );
    const status = gateData.projectStatus?.status ?? "UNKNOWN";
    const failedConditions = (gateData.projectStatus?.conditions ?? [])
      .filter((cond) => cond.status && cond.status !== "OK")
      .map(
        (cond) =>
          `${cond.metricKey ?? "metric"}=${cond.actualValue ?? "?"} (threshold ${cond.errorThreshold ?? "?"})`,
      );

    logger?.info("sonar", `PR #${prNumber} Quality Gate: ${status} (${issues.length} open PR issue(s))`);
    return {
      fetchedAt,
      reachable: true,
      org: config.sonarOrg,
      projectKey: config.sonarProjectKey,
      qualityGate: { status, failedConditions },
      total: issues.length,
      issues,
    };
  } catch (err) {
    const errorMsg = err instanceof Error ? err.message : String(err);
    logger?.warn("sonar", `SonarCloud PR #${prNumber} API error: ${errorMsg}`);
    return {
      fetchedAt,
      reachable: false,
      org: config.sonarOrg,
      projectKey: config.sonarProjectKey,
      qualityGate: undefined,
      total: 0,
      issues: [],
      error: errorMsg,
    };
  }
}

export function snapshotFilePath(runsDir: string): string {
  return path.join(runsDir, "issues.snapshot.json");
}

export function saveSonarSnapshot(runsDir: string, snapshot: SonarSnapshot): void {
  fs.mkdirSync(runsDir, { recursive: true });
  writeFileAtomicSync(snapshotFilePath(runsDir), `${JSON.stringify(snapshot, null, 2)}\n`);
}

export function loadSonarSnapshot(runsDir: string): SonarSnapshot | undefined {
  const filePath = snapshotFilePath(runsDir);
  if (!fs.existsSync(filePath)) {
    return undefined;
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8")) as SonarSnapshot;
    return parsed;
  } catch {
    return undefined;
  }
}
