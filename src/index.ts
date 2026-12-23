import path from "node:path";
import { loadConfig } from "./config.js";
import { NightShiftLogger } from "./logger.js";
import { runNightShiftWorkflow } from "./workflow.js";

function parseCliArgs(argv: readonly string[]): { readonly dryRun?: boolean } {
  const hasDryRun = argv.includes("--dry-run");
  return hasDryRun ? { dryRun: true } : {};
}

async function main(): Promise<void> {
  const cli = parseCliArgs(process.argv.slice(2));
  const config = loadConfig({
    ...(cli.dryRun !== undefined ? { dryRun: cli.dryRun } : {}),
  });
  const logger = new NightShiftLogger(config.runsDir);

  try {
    const output = await runNightShiftWorkflow({ config, logger });
    if (output.status !== "succeeded") {
      logger.error("main", `Workflow exited with non-succeeded status: ${output.status}`);
      process.exitCode = 1;
      return;
    }
    logger.info("main", "Shift handover complete. Review runs/morning-report.md in the morning.");
  } catch (err) {
    logger.error("main", `Unhandled Night Shift error: ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 1;
  }
}

const isDirectEntry = process.argv[1] && path.resolve(process.argv[1]).endsWith("index.ts");
if (isDirectEntry) {
  void main();
}
