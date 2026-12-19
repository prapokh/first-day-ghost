import { startNight, startRun, resumeLatest } from "./workflow.js";
import { optionValue, parseDuration, parseMaxCycles } from "./cli-options.js";

const args = process.argv.slice(2);
const command = args[0];
try {
  if (command === "night") {
    const target = optionValue(args, "--target", "sample-target");
    const durationMs = parseDuration(optionValue(args, "--duration", "6h"));
    const intervalMs = parseDuration(optionValue(args, "--interval", "15m"), { allowZero: true, option: "interval" });
    const maxCycles = parseMaxCycles(optionValue(args, "--max-cycles", "25"));
    const run = await startNight(target, { durationMs, intervalMs, maxCycles, retry: !args.includes("--no-retry") });
    console.log(`Night run ${run.id}: ${run.phase}; ${run.completedCycles} cycles; report: ${run.dir}/morning-report.md`);
  } else if (command === "run") {
    const index = args.indexOf("--target");
    const target = index >= 0 ? args[index + 1] : "sample-target";
    const idIndex = args.indexOf("--run-id");
    const run = await startRun(target, { ...(idIndex >= 0 ? { runId: args[idIndex + 1] } : {}), retry: !args.includes("--no-retry") });
    console.log(`Run ${run.id}: ${run.phase}; report: ${run.dir}/morning-report.md`);
    process.exitCode = run.stuckPoints.length && !run.attempts.some((item) => item.success) ? 1 : 0;
  } else if (command === "resume") {
    const idIndex = args.indexOf("--run-id");
    const run = await resumeLatest({ ...(idIndex >= 0 ? { runId: args[idIndex + 1] } : {}), retry: args.includes("--no-retry") ? false : undefined });
    console.log(`Resumed ${run.id}: ${run.phase}; report: ${run.dir}/morning-report.md`);
  } else {
    console.log("Usage: node src/cli.js run [--target <directory>] [--run-id <id>] | night [--target <directory>] [--duration <6h>] [--interval <15m>] [--max-cycles <25>] | resume [--run-id <id>]");
  }
} catch (error) {
  console.error(`${error.name}: ${error.message}`);
  process.exitCode = 1;
}
