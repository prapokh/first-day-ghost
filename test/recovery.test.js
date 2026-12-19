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
    stdio: ["ignore", "pipe", "pipe"],
    shell: false
  });
  let stderr = "";
  child.stderr.on("data", (chunk) => { stderr = `${stderr}${chunk.toString("utf8")}`.slice(-8000); });
  const exited = once(child, "exit");
  return { child, exited, stderr: () => stderr };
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
  assert.equal(resumeCode, 0, `resumed sample workflow should complete successfully; stderr: ${resumed.stderr()}`);

  const completed = await readState(runId);
  assert.equal(completed.phase, "complete");
  assert.equal(completed.sonar.passed, true);
  assert.equal(completed.events.filter((event) => event.event === "run.resumed").length, 1);
  assert.equal(completed.events.filter((event) => event.event === "command.started" && event.command === pauseCommand && event.round === 0).length, 1, "the finished version step must not be repeated in its original round");
  assert.ok(completed.stuckPoints.some((point) => point.command === "npm start"), "the intentionally wrong start command should be captured");
  assert.equal(completed.fixes.length, 0, "pull-the-plug mode disables thinking so it proves checkpointing without invoking a model worker");
  assert.equal(completed.successfulRuns.length, 0, "the broken sample is expected to remain stuck with retries disabled");
  assert.equal(completed.attempts.filter((attempt) => attempt.round === 0 && attempt.command === pauseCommand).length, 1, "completed step must have only one attempt");
  const report = await readFile(path.join(runsRoot, runId, "morning-report.md"), "utf8");
  assert.match(report, /not achieved ms \(after\)/);
  assert.match(report, /SonarQube: Passed on main; 0 issues; 0.0% duplications; verified Dec 18/);
});

test("failed night cycle is recorded and the night continues to a morning report", async () => {
  const env = { ...process.env, GHOST_TEST_FAIL_NIGHT_CYCLE: "1", GHOST_TEST_FAIL_HEARTBEAT_ONCE: "1" };
  const run = launch(["night", "--duration", "5m", "--interval", "0ms", "--max-cycles", "2", "--no-retry"], env);
  let output = "";
  run.child.stdout.on("data", (chunk) => { output += chunk.toString("utf8"); });
  const [exitCode, signal] = await Promise.race([
    run.exited,
    new Promise((resolve) => setTimeout(() => {
      run.child.kill("SIGKILL");
      resolve([null, "timeout"]);
    }, 240000).unref())
  ]);
  assert.equal(signal, null, "night should finish within the test timeout");
  assert.equal(exitCode, 0, `night should complete after a failed cycle; stderr: ${run.stderr()}`);
  const match = output.match(/Night run ([^:]+): complete;/);
  assert.ok(match, `night completion output should identify the run; got: ${output}`);
  const completed = await readState(match[1]);
  assert.equal(completed.phase, "complete");
  assert.equal(completed.completedCycles, 1);
  assert.deepEqual(completed.cycles.map((cycle) => cycle.status), ["failed", "complete"]);
  assert.match(completed.cycles[0].error, /Injected test failure for cycle 1/);
  assert.ok(completed.events.some((event) => event.event === "night.cycle.failed" && /Injected test failure/.test(event.error)));
  assert.equal(completed.heartbeatErrors.length, 1, "a heartbeat error must be recorded without aborting the night");
  assert.match(completed.heartbeatErrors[0].error, /Injected test heartbeat write failure/);
  const logLines = (await readFile(path.join(runsRoot, match[1], "run.log"), "utf8")).trim().split(/\r?\n/).map((line) => JSON.parse(line));
  assert.ok(logLines.some((line) => line.event === "night.cycle.failed" && /Injected test failure/.test(line.error)));
  const report = await readFile(path.join(runsRoot, match[1], "morning-report.md"), "utf8");
  assert.match(report, /Human attention: .*cycle 1 failed: Error: Injected test failure/);
  assert.match(report, /heartbeat write failed: Error: Injected test heartbeat write failure/);
  assert.match(report, /Cycles completed: 1 \/ 2/);
});

test("night resume starts after the last completed cycle without repeating it", async () => {
  const initialEnv = { ...process.env, GHOST_TEST_PAUSE_AFTER_NIGHT_CYCLE: "1" };
  const initial = launch(["night", "--duration", "1m", "--interval", "0ms", "--max-cycles", "2", "--no-retry"], initialEnv);
  let output = "";
  const nightId = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => { initial.child.kill("SIGKILL"); reject(new Error("night process did not persist the completed first cycle")); }, 60000);
    initial.child.stdout.on("data", (chunk) => {
      output += chunk.toString("utf8");
      const match = output.match(/GHOST_NIGHT_CHECKPOINT_READY:([^:]+):1/);
      if (match) { clearTimeout(timer); resolve(match[1]); }
    });
    initial.child.once("exit", () => { clearTimeout(timer); reject(new Error("night process exited before the first-cycle checkpoint")); });
  });
  const checkpoint = await readState(nightId);
  assert.equal(checkpoint.mode, "night");
  assert.equal(checkpoint.completedCycles, 1);
  assert.equal(checkpoint.cycles[0].status, "complete");
  assert.equal(initial.child.kill("SIGKILL"), true, "test must terminate the night process abruptly");
  const [initialCode, initialSignal] = await initial.exited;
  assert.ok(initialCode !== 0 || initialSignal, "stopped night process must not finish normally");

  const resumed = launch(["resume", "--run-id", nightId, "--no-retry"]);
  const [resumeCode, resumeSignal] = await Promise.race([
    resumed.exited,
    new Promise((resolve) => setTimeout(() => {
      resumed.child.kill("SIGKILL");
      resolve([null, "timeout"]);
    }, 60000).unref())
  ]);
  assert.equal(resumeSignal, null, "resumed night should finish before timeout");
  assert.equal(resumeCode, 0, `resumed night should finish successfully; stderr: ${resumed.stderr()}`);

  const completed = await readState(nightId);
  assert.equal(completed.phase, "complete");
  assert.equal(completed.completedCycles, 2);
  assert.deepEqual(completed.cycles.map((cycle) => cycle.id), ["cycle-0001", "cycle-0002"]);
  const firstCycle = JSON.parse(await readFile(path.join(runsRoot, nightId, "cycles", "cycle-0001", "state.json"), "utf8"));
  assert.equal(firstCycle.events.filter((event) => event.event === "command.started" && event.command === pauseCommand && event.round === 0).length, 1, "the finished first-cycle command must not repeat after night resume");
  assert.equal(completed.events.filter((event) => event.event === "night.cycle.started" && event.cycleId === "cycle-0001").length, 1, "the completed first cycle must not restart");
  const logLines = (await readFile(path.join(runsRoot, nightId, "run.log"), "utf8")).trim().split(/\r?\n/).map((line) => JSON.parse(line));
  const heartbeats = logLines.filter((line) => line.event === "night.heartbeat" || line.event === "night.cycle.heartbeat");
  assert.ok(heartbeats.length >= 4, "timestamped start/completion heartbeats should be appended to the night log");
  assert.ok(heartbeats.every((line) => Number.isFinite(Date.parse(line.at))), "every heartbeat must carry a timestamp");
  const report = await readFile(path.join(runsRoot, nightId, "morning-report.md"), "utf8");
  assert.match(report, /Cycles completed: 2 \/ 2/);
  assert.match(report, /Stopped at max-cycles/);
});
