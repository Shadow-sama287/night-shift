import fs from "node:fs";
import path from "node:path";
import { generateMorningReport } from "./agents/reporter.js";
import { loadConfig } from "./config.js";
import { GitManager } from "./git-manager.js";
import { NightShiftLogger } from "./logger.js";

function readFlagValue(argv: readonly string[], flag: string): string | undefined {
  const idx = argv.indexOf(flag);
  if (idx >= 0 && idx + 1 < argv.length) {
    return argv[idx + 1];
  }
  return undefined;
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const forceFallback = argv.includes("--fallback");
  const skipAudio = argv.includes("--no-audio");
  const runsDirArg = readFlagValue(argv, "--runs-dir");
  const cloneDirArg = readFlagValue(argv, "--clone-dir");

  const config = loadConfig({
    ...(runsDirArg ? { runsDir: runsDirArg } : {}),
    ...(cloneDirArg ? { fixerCloneDir: cloneDirArg } : {}),
  });

  let gitManager: GitManager | undefined;
  if (fs.existsSync(path.join(config.fixerCloneDir, ".git"))) {
    const silentLogger = new NightShiftLogger(config.runsDir, { silentStdout: true });
    gitManager = new GitManager(config.fixerCloneDir, config.targetRepoUrl, silentLogger);
  }

  const result = await generateMorningReport({
    config,
    gitManager,
    forceFallback,
    skipAudio,
  });

  console.log(`Generated Morning Report -> ${path.join(config.runsDir, "morning-report.md")}`);
  console.log(`Generated Facts Sidecar  -> ${path.join(config.runsDir, "morning-report.facts.json")}`);
  console.log(`Generated HTML Console   -> ${result.htmlViewerPath}`);
  if (result.audio.generated && result.audio.filePath) {
    const dur = result.audio.durationEstimateSec !== undefined ? ` (~${result.audio.durationEstimateSec}s)` : "";
    console.log(`Generated Audio Briefing -> ${result.audio.filePath} [${result.audio.provider}${dur}]`);
  } else {
    console.log(`Audio Briefing           -> ${result.audio.provider}${result.audio.error ? ` (${result.audio.error})` : ""}`);
  }
  console.log(`Shift status: ${result.facts.shiftStatus} | Mode: ${result.usedFallback ? `deterministic fallback (${result.fallbackReason ?? "n/a"})` : "verified grumpy sysadmin commentary"}`);
  console.log("--- REPORT PREVIEW ---");
  console.log(result.markdown);
}

main().catch((err) => {
  console.error("Report generation failed:", err instanceof Error ? err.message : String(err));
  process.exitCode = 1;
});
