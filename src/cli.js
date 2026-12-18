import { startRun, resumeLatest } from "./workflow.js";

const args = process.argv.slice(2);
const command = args[0];
try {
  if (command === "run") {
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
    console.log("Usage: node src/cli.js run [--target <directory>] [--run-id <id>] | resume [--run-id <id>]");
  }
} catch (error) {
  console.error(`${error.name}: ${error.message}`);
  process.exitCode = 1;
}
