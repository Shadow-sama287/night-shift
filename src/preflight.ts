import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { SqliteDurableRunStore, writeFileAtomicSync } from "@future-agi/omega-core";
import { loadConfig, type TirionPermissionMode } from "./config.js";
import { redactSecrets } from "./logger.js";
import { buildScrubbedChildEnv, execCommand, killProcessTree } from "./process-utils.js";

export type ProbeStatus = "PASS" | "FAIL" | "BLOCKED";

export interface ProbeCheckResult {
  readonly status: ProbeStatus;
  readonly detail: string;
  readonly metadata?: Record<string, string | number | boolean | null>;
}

export interface PreflightReport {
  readonly timestamp: string;
  readonly nodeVersion: string;
  readonly platform: string;
  readonly checks: {
    readonly sqliteSigkillDurability: ProbeCheckResult;
    readonly tirionReachable: ProbeCheckResult;
    readonly tirionHeadlessPermissionMode: ProbeCheckResult;
    readonly credentialsAndGh: ProbeCheckResult;
  };
  readonly recommendedTirionPermissionMode: TirionPermissionMode;
}

async function probeSqliteSigkill(): Promise<ProbeCheckResult> {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "night-shift-sqlite-probe-"));
  const dbPath = path.join(tempDir, "probe.sqlite");
  const writerScript = path.join(tempDir, "writer.mjs");

  const omegaEntryUrl = new URL(
    "../node_modules/@future-agi/omega-core/dist/index.js",
    import.meta.url,
  ).href;

  const scriptBody = `
import { SqliteDurableRunStore } from ${JSON.stringify(omegaEntryUrl)};
const dbPath = process.argv[2];
const store = await SqliteDurableRunStore.open(dbPath);
const run = await store.create({
  agent: {
    id: "probe-agent",
    name: "Probe Agent",
    instructions: "SQLite SIGKILL durability probe.",
    model: "echo",
    tools: [],
  },
  status: "running",
  input: { input: "probe" },
  metadata: { stage: "before-kill" },
});
await store.checkpoint(run.id, {
  status: "running",
  reason: "persisted-before-kill",
  metadata: { committed: true, count: 1 },
});
process.stdout.write("READY:" + run.id + "\\n");
setInterval(() => {}, 1000);
`;
  fs.writeFileSync(writerScript, scriptBody, "utf8");

  try {
    const runId = await new Promise<string>((resolve, reject) => {
      const child = spawn(process.execPath, [writerScript, dbPath], {
        stdio: ["ignore", "pipe", "pipe"],
        env: buildScrubbedChildEnv(),
        windowsHide: true,
      });

      let stdoutBuf = "";
      let stderr = "";
      let readySeen = false;
      const timer = setTimeout(() => {
        killProcessTree(child);
        reject(new Error("SQLite probe child timed out before READY"));
      }, 15_000);

      child.stdout.on("data", (chunk: Buffer) => {
        stdoutBuf += chunk.toString("utf8");
        const match = /READY:([^\r\n]+)/.exec(stdoutBuf);
        if (!readySeen && match?.[1]) {
          readySeen = true;
          clearTimeout(timer);
          killProcessTree(child);
          resolve(match[1].trim());
        }
      });

      child.stderr.on("data", (chunk: Buffer) => {
        stderr += chunk.toString("utf8");
      });

      child.on("exit", (code) => {
        if (!readySeen) {
          clearTimeout(timer);
          reject(new Error(`SQLite probe child exited early (code ${String(code)}): ${stderr}`));
        }
      });
    });

    // Brief pause so Windows releases file handles after taskkill
    await new Promise((r) => setTimeout(r, 300));

    const reopened = await SqliteDurableRunStore.open(dbPath);
    try {
      const record = await reopened.get(runId);
      if (!record) {
        return { status: "FAIL", detail: "Reopened SQLite store did not contain pre-SIGKILL run record." };
      }
      const checkpointCount = record.checkpoints?.length ?? 0;
      if (checkpointCount < 1) {
        return { status: "FAIL", detail: "Reopened SQLite store lost checkpoint after SIGKILL." };
      }
      return {
        status: "PASS",
        detail: `SqliteDurableRunStore survived SIGKILL on ${process.platform} + Node ${process.version} (${checkpointCount} checkpoint intact).`,
        metadata: { runId, checkpoints: checkpointCount, status: record.status },
      };
    } finally {
      reopened.close();
    }
  } catch (err) {
    return {
      status: "FAIL",
      detail: `SQLite SIGKILL probe failed: ${err instanceof Error ? err.message : String(err)}`,
    };
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

async function probeTirionReachable(tirionBin: string): Promise<{
  readonly result: ProbeCheckResult;
  readonly hasConfiguredProvider: boolean;
}> {
  const versionRes = await execCommand(tirionBin, ["--version"], {
    timeoutMs: 10_000,
    scrubSecrets: true,
  });

  if (versionRes.exitCode !== 0) {
    return {
      result: {
        status: "FAIL",
        detail: `tirion binary not reachable at '${tirionBin}': ${versionRes.stderr.trim() || versionRes.stdout.trim()}`,
      },
      hasConfiguredProvider: false,
    };
  }

  const versionText = versionRes.stdout.trim();
  const doctorRes = await execCommand(tirionBin, ["doctor"], {
    timeoutMs: 20_000,
    scrubSecrets: true,
  });
  const combined = `${doctorRes.stdout}\n${doctorRes.stderr}`;
  const noRouteScrubbed = combined.includes("no provider route can currently send");

  let reliesOnScrubbedEnvVar = false;
  if (noRouteScrubbed) {
    const unscrubbedDoctor = await execCommand(tirionBin, ["doctor"], {
      timeoutMs: 20_000,
      scrubSecrets: false,
    });
    const unscrubbedCombined = `${unscrubbedDoctor.stdout}\n${unscrubbedDoctor.stderr}`;
    if (!unscrubbedCombined.includes("no provider route can currently send")) {
      reliesOnScrubbedEnvVar = true;
    }
  }

  return {
    result: {
      status: "PASS",
      detail: reliesOnScrubbedEnvVar
        ? `Reachable (${versionText}) at ${tirionBin}. Provider currently relies on env var scrubbed by Omega; run \`tirion auth set google\` to store it in Tirion protected credential storage.`
        : `Reachable (${versionText}) at ${tirionBin}. Provider ready (with scrubbed env): ${String(!noRouteScrubbed)}.`,
      metadata: {
        version: versionText,
        providerConfigured: !noRouteScrubbed,
        reliesOnScrubbedEnvVar,
      },
    },
    hasConfiguredProvider: !noRouteScrubbed,
  };
}

async function probeTirionPermissionMode(
  tirionBin: string,
  hasConfiguredProvider: boolean,
  projectRoot: string,
): Promise<{ readonly result: ProbeCheckResult; readonly mode: TirionPermissionMode }> {
  if (!hasConfiguredProvider) {
    return {
      result: {
        status: "BLOCKED",
        detail:
          "Tirion has no configured cloud provider route yet (run `tirion auth` to configure one). Defaulting unattended mode to `allow-and-record` per tirion --help.",
        metadata: { defaultMode: "allow-and-record" },
      },
      mode: "allow-and-record",
    };
  }

  const scratchRoot = fs.mkdtempSync(path.join(os.tmpdir(), "night-shift-tirion-probe-"));
  const targetSample = path.resolve(projectRoot, "..", "goal-tracker-2027");
  try {
    if (fs.existsSync(targetSample)) {
      fs.cpSync(path.join(targetSample, "package.json"), path.join(scratchRoot, "package.json"));
      fs.writeFileSync(path.join(scratchRoot, "probe.txt"), "before\n", "utf8");
    } else {
      fs.writeFileSync(path.join(scratchRoot, "probe.txt"), "before\n", "utf8");
    }

    const promptFile = path.join(scratchRoot, "prompt.txt");
    fs.writeFileSync(
      promptFile,
      "Replace the contents of probe.txt with the single word 'after' and reply DONE.",
      "utf8",
    );

    const modes: readonly TirionPermissionMode[] = ["fail-on-ask", "allow-and-record", "auto-approve-ask"];
    for (const mode of modes) {
      fs.writeFileSync(path.join(scratchRoot, "probe.txt"), "before\n", "utf8");
      const resultFile = path.join(scratchRoot, `result-${mode}.json`);
      const res = await execCommand(
        tirionBin,
        [
          "-C",
          scratchRoot,
          "--mode",
          "build",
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
          "45",
          "--max-model-requests",
          "5",
          "--prompt-permission-mode",
          mode,
          "--ephemeral",
        ],
        { timeoutMs: 55_000, scrubSecrets: true },
      );

      const contentAfter = fs.readFileSync(path.join(scratchRoot, "probe.txt"), "utf8").trim();
      if (res.exitCode === 0 && contentAfter.toLowerCase().includes("after")) {
        return {
          result: {
            status: "PASS",
            detail: `Headless workspace edit succeeded unattended with --prompt-permission-mode ${mode}.`,
            metadata: { verifiedMode: mode },
          },
          mode,
        };
      }
    }

    return {
      result: {
        status: "FAIL",
        detail: "None of fail-on-ask / allow-and-record / auto-approve-ask completed the headless scratch edit.",
      },
      mode: "allow-and-record",
    };
  } finally {
    fs.rmSync(scratchRoot, { recursive: true, force: true });
  }
}

async function probeCredentialsAndGh(): Promise<ProbeCheckResult> {
  const cfg = loadConfig();
  const missing: string[] = [];
  if (!cfg.geminiApiKey) missing.push("GEMINI_API_KEY");
  if (!cfg.sonarToken) missing.push("SONAR_TOKEN");
  if (!cfg.sonarOrg) missing.push("SONAR_ORG");
  if (!cfg.sonarProjectKey) missing.push("SONAR_PROJECT_KEY");

  const ghRes = await execCommand("gh", ["auth", "status"], {
    timeoutMs: 10_000,
    scrubSecrets: false,
  });
  const ghAuthenticated = ghRes.exitCode === 0;

  if (missing.length > 0 || !ghAuthenticated) {
    const parts: string[] = [];
    if (missing.length > 0) parts.push(`Missing .env keys: ${missing.join(", ")}`);
    if (!ghAuthenticated) parts.push("gh CLI not authenticated");
    return {
      status: "BLOCKED",
      detail: parts.join("; "),
      metadata: {
        geminiApiKeySet: Boolean(cfg.geminiApiKey),
        sonarTokenSet: Boolean(cfg.sonarToken),
        sonarOrgSet: Boolean(cfg.sonarOrg),
        sonarProjectKeySet: Boolean(cfg.sonarProjectKey),
        ghAuthenticated,
      },
    };
  }

  return {
    status: "PASS",
    detail: "All required .env keys are set (values hidden) and gh auth status succeeded.",
    metadata: {
      geminiApiKeySet: true,
      sonarTokenSet: true,
      sonarOrgSet: true,
      sonarProjectKeySet: true,
      ghAuthenticated: true,
    },
  };
}

export async function runPreflight(): Promise<PreflightReport> {
  const cfg = loadConfig();
  fs.mkdirSync(cfg.runsDir, { recursive: true });

  const [sqliteResult, tirionReach, credsResult] = await Promise.all([
    probeSqliteSigkill(),
    probeTirionReachable(cfg.tirionBin),
    probeCredentialsAndGh(),
  ]);

  const permissionProbe = await probeTirionPermissionMode(
    cfg.tirionBin,
    tirionReach.hasConfiguredProvider,
    cfg.projectRoot,
  );

  const report: PreflightReport = {
    timestamp: new Date().toISOString(),
    nodeVersion: process.version,
    platform: `${process.platform}-${process.arch}`,
    checks: {
      sqliteSigkillDurability: sqliteResult,
      tirionReachable: tirionReach.result,
      tirionHeadlessPermissionMode: permissionProbe.result,
      credentialsAndGh: credsResult,
    },
    recommendedTirionPermissionMode: permissionProbe.mode,
  };

  const outPath = path.join(cfg.runsDir, "preflight.json");
  const safeJson = redactSecrets(JSON.stringify(report, null, 2));
  writeFileAtomicSync(outPath, `${safeJson}\n`);
  return report;
}

const isDirectEntry = process.argv[1] && path.resolve(process.argv[1]).endsWith("preflight.ts");
if (isDirectEntry) {
  runPreflight()
    .then((report) => {
      console.log("=== Night Shift Phase 0 Preflight ===");
      for (const [name, check] of Object.entries(report.checks)) {
        console.log(`  [${check.status}] ${name}: ${check.detail}`);
      }
      console.log(`Saved -> runs/preflight.json (recommended Tirion mode: ${report.recommendedTirionPermissionMode})`);
    })
    .catch((err) => {
      console.error("Preflight crashed:", err instanceof Error ? err.message : String(err));
      process.exitCode = 1;
    });
}
