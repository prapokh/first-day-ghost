import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { root, runsRoot } from "../src/workflow.js";

const cli = path.join(root, "src", "cli.js");
const pauseCommand = "node --version";

async function readState(runId) {
  return JSON.parse(await readFile(path.join(runsRoot, runId, "state.json"), "utf8"));
}

function launch(args, env = process.env) {
  const child = spawn(process.execPath, [cli, ...args], {
    cwd: root,
    env,
    stdio: ["ignore", "pipe", "ignore"],
    shell: false
  });
  const exited = once(child, "exit");
  return { child, exited };
}

test("pull-the-plug resumes from the durable sample checkpoint without replaying a finished step", async () => {
  const runId = `pullplug-${Date.now()}-${process.pid}`;
  const initialEnv = { ...process.env, GHOST_TEST_PAUSE_AFTER_SUCCESS: pauseCommand };
  const initial = launch(["run", "--target", "sample-target", "--run-id", runId, "--no-retry"], initialEnv);
  await new Promise((resolve, reject) => { let output = ""; const timer = setTimeout(() => { initial.child.kill("SIGKILL"); reject(new Error("sample process did not persist the version checkpoint")); }, 30000); initial.child.stdout.on("data", (chunk) => { output += chunk; if (output.includes("GHOST_CHECKPOINT_READY:")) { clearTimeout(timer); resolve(); } }); initial.child.once("exit", () => { clearTimeout(timer); reject(new Error("sample process exited before the version checkpoint")); }); });
  // The stream checkpoint marker is emitted only after the state file is durably replaced.
  const checkpoint = await readState(runId);

  assert.ok(checkpoint?.events.some((event) => event.event === "command.succeeded" && event.command === pauseCommand && event.round === 0), "completed version checkpoint was not persisted");
  assert.equal(checkpoint.mode, "native-sample");
  assert.equal(initial.child.kill("SIGKILL"), true, "test must terminate the process abruptly");
  const [exitCode, signal] = await initial.exited;
  assert.ok(exitCode !== 0 || signal, "the stopped process must not finish normally");

  const resumeEnv = { ...process.env };
  delete resumeEnv.GHOST_TEST_PAUSE_AFTER_SUCCESS;
  const resumed = launch(["resume", "--run-id", runId, "--no-retry"], resumeEnv);
  const [resumeCode, resumeSignal] = await Promise.race([
    resumed.exited,
    new Promise((resolve) => setTimeout(() => {
      resumed.child.kill("SIGKILL");
      resolve([null, "timeout"]);
    }, 60000).unref())
  ]);
  assert.equal(resumeSignal, null, "resumed process must finish before timeout");
  assert.equal(resumeCode, 0, "resumed sample workflow should complete successfully");

  const completed = await readState(runId);
  assert.equal(completed.phase, "complete");
  assert.equal(completed.events.filter((event) => event.event === "run.resumed").length, 1);
  assert.equal(completed.events.filter((event) => event.event === "command.started" && event.command === pauseCommand && event.round === 0).length, 1, "the finished version step must not be repeated in its original round");
  assert.ok(completed.stuckPoints.some((point) => point.command === "npm start"), "the intentionally wrong start command should be captured");
  assert.equal(completed.fixes.length, 0, "pull-the-plug mode disables thinking so it proves checkpointing without invoking a model worker");
  assert.equal(completed.successfulRuns.length, 0, "the broken sample is expected to remain stuck with retries disabled");
  assert.equal(completed.attempts.filter((attempt) => attempt.round === 0 && attempt.command === pauseCommand).length, 1, "completed step must have only one attempt");
  const report = await readFile(path.join(runsRoot, runId, "morning-report.md"), "utf8");
  assert.match(report, /not achieved ms \(after\)/);
  assert.match(report, /SonarQube: Connected; first analysis complete; new-code definition is Previous version/);
  assert.match(report, /No passing status has been shown yet/);
});
