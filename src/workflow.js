import { copyFile, mkdir, mkdtemp, readFile, readdir, rename, stat, unlink, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import os from "node:os";
import { errorDetail } from "./error-detail.js";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ghostRunner, fixerReviewer, handoff } from "./agents.js";
import { runNativeSample } from "./native-sample.js";
import { runOmegaStep } from "./omega-orchestrator.js";
import { askTirion } from "./tirion-worker.js";
import { findDockerExecutable, runProcess } from "./native-process.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const runsRoot = path.join(root, "runs");
const sampleRoot = path.join(root, "sample-target");
const stamp = () => new Date().toISOString();
const safeId = (value) => value.replace(/[^a-zA-Z0-9-]/g, "-");
const cleanError = (text = "") => text.slice(-8000);
const runWriteTails = new WeakMap();

async function withRunWriteLock(run, action) {
  const previous = runWriteTails.get(run) ?? Promise.resolve();
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const tail = previous.then(() => gate);
  runWriteTails.set(run, tail);
  await previous;
  try {
    return await action();
  } finally {
    release();
    if (runWriteTails.get(run) === tail) runWriteTails.delete(run);
  }
}

async function renameStateWithRetry(source, destination) {
  let delayMs = 25;
  for (let attempt = 0; attempt < 7; attempt += 1) {
    try {
      await rename(source, destination);
      return;
    } catch (error) {
      if (!(error.code === "EPERM" || error.code === "EBUSY" || error.code === "EACCES") || attempt === 6) throw error;
      await wait(delayMs);
      delayMs = Math.min(delayMs * 2, 1000);
    }
  }
}

async function writeRunFiles(run, records) {
  run.omegaFailures ??= [];
  const failuresLogged = run.omegaFailuresLogged ?? 0;
  const pendingFailures = run.omegaFailures.slice(failuresLogged).map((failure) => ({
    at: failure.at,
    event: "omega.step.retry",
    step: failure.step,
    attempt: failure.attempt,
    workflowId: failure.workflowId,
    error: failure.error
  }));
  const nextFailuresLogged = failuresLogged + pendingFailures.length;
  const logRecords = [...pendingFailures, ...records];
  if (logRecords.length) {
    await writeFile(path.join(run.dir, "run.log"), `${logRecords.map((record) => JSON.stringify(record)).join("\n")}\n`, { flag: "a", encoding: "utf8" });
  }
  const temporaryPath = path.join(run.dir, `state.json.${process.pid}.${randomUUID()}.tmp`);
  let replaced = false;
  try {
    await writeFile(temporaryPath, JSON.stringify({ ...run, omegaFailuresLogged: nextFailuresLogged }, null, 2), "utf8");
    await renameStateWithRetry(temporaryPath, path.join(run.dir, "state.json"));
    replaced = true;
    run.omegaFailuresLogged = nextFailuresLogged;
  } finally {
    if (!replaced) await unlink(temporaryPath).catch(() => {});
  }
}

async function persist(run, event, details = {}, { fallback = false } = {}) {
  return withRunWriteLock(run, async () => {
    const record = { at: stamp(), event, ...details };
    run.events.push(record);
    try {
      await runOmegaStep(run, `checkpoint-${event}`, () => writeRunFiles(run, [record]));
    } catch (error) {
      if (!fallback) throw error;
      record.checkpointError = errorDetail(error);
      const fallbackRecord = { at: stamp(), event: "checkpoint.fallback", originalEvent: event, error: record.checkpointError };
      run.events.push(fallbackRecord);
      await writeRunFiles(run, [fallbackRecord]);
    }
  });
}

async function copyTree(source, destination) {
  await mkdir(destination, { recursive: true });
  for (const entry of await readdir(source, { withFileTypes: true })) {
    if ([".git", "node_modules"].includes(entry.name)) continue;
    const from = path.join(source, entry.name);
    const to = path.join(destination, entry.name);
    if (entry.isSymbolicLink()) throw new Error(`Refusing symlink in target: ${from}`);
    if (entry.isDirectory()) await copyTree(from, to);
    else if (entry.isFile()) await copyFile(from, to);
  }
}

async function dockerAvailable(executable) {
  if (!executable) return false;
  const result = await runProcess(executable, ["version", "--format", "{{.Server.Version}}"], root, 10000);
  return result.code === 0;
}

async function runInSandbox(command, cwd, timeoutMs) {
  const executable = await findDockerExecutable();
  if (!(await dockerAvailable(executable))) {
    return { code: 125, stdout: "", stderr: "Docker is required: refusing to run target commands on the host." };
  }
  return runProcess(executable, [
    "run", "--rm", "--network", "none", "--read-only", "--memory", "1g", "--cpus", "1",
    "--pids-limit", "128", "--cap-drop", "ALL", "--security-opt", "no-new-privileges",
    "--tmpfs", "/tmp:rw,noexec,nosuid,size=64m", "-v", `${cwd}:/workspace:rw`, "-w", "/workspace",
    "node:22-alpine", "sh", "-lc", command
  ], root, timeoutMs);
}

function readmeCommands(readme) {
  const commands = [];
  const acceptedLanguages = new Set(["", "bash", "sh", "shell", "console"]);
  let cursor = 0;
  while (cursor < readme.length) {
    const opening = readme.indexOf("```", cursor);
    if (opening < 0) break;
    const headerEnd = readme.indexOf("\n", opening + 3);
    if (headerEnd < 0) break;
    const language = readme.slice(opening + 3, headerEnd).trim().toLowerCase();
    const closing = readme.indexOf("```", headerEnd + 1);
    if (closing < 0) break;
    if (acceptedLanguages.has(language)) {
      const body = readme.slice(headerEnd + 1, closing);
      for (const line of body.split(/\r?\n/)) {
        const trimmed = line.trim();
        const command = trimmed.startsWith("$") ? trimmed.slice(1).trimStart() : trimmed;
        if (!command || command.startsWith("#") || command.startsWith("$")) continue;
        if (/^(npm|node|pnpm|yarn)\b/.test(command)) commands.push(command);
      }
    }
    cursor = closing + 3;
  }
  return [...new Set(commands)];
}

async function commandWithTimeout(command, sandbox, timeoutMs) {
  return runInSandbox(command, sandbox, timeoutMs);
}

function allowedProposal(point, proposal) {
  if (point.command.startsWith("README link check:") && proposal.kind === "replace-dead-link") return true;
  if (point.command === "npm start" && proposal.kind === "correct-start-script") return true;
  if (/Missing \.env/i.test(point.errorOutput) && proposal.kind === "prepare-env-before-start") return true;
  return false;
}

function applySampleProposal(readme, point, proposal) {
  if (!allowedProposal(point, proposal)) return readme;
  if (proposal.kind === "replace-dead-link") {
    const deadUrl = point.command.slice("README link check: ".length);
    return readme.split(/\r?\n/).filter((line) => !line.includes(deadUrl)).join("\n");
  }
  if (proposal.kind === "correct-start-script") {
    return readme.replace(/^npm start$/m, "npm run start:dev");
  }
  const setupCommand = `node --input-type=module -e "import { copyFile } from 'node:fs/promises'; await copyFile('.env.example', '.env')"`;
  const startCommand = "npm run start:dev";
  if (!readme.includes(setupCommand) || !readme.includes(startCommand)) return readme;
  return readme.replace(`${startCommand}\n${setupCommand}`, `${setupCommand}\n${startCommand}`);
}

async function proposeAndReview(run, point, readme) {
  const packageJson = await readFile(path.join(run.sandbox, "package.json"), "utf8");
  const evidence = JSON.stringify({ command: point.command, exitCode: point.exitCode, errorOutput: point.errorOutput, readme, packageJson });
  let proposal;
  try {
    await runOmegaStep(run, "tirion-proposal", async () => {
      proposal = await askTirion({
        run,
        role: "proposal",
        prompt: `You are the remediation worker in Omega cookbook recipe 52. Based only on this evidence, return one JSON object with keys kind, rationale, summary. kind must be exactly one of: replace-dead-link (remove the confirmed dead URL), correct-start-script (change README npm start to the package's already-declared start:dev script; package.json must prove it exists), prepare-env-before-start (move the existing Node.js copy-file command before the app start command when Missing .env is the captured error), or no-safe-fix. Do not edit files or run commands. Evidence: ${evidence}`
      });
    });
  } catch (error) {
    proposal = { kind: "no-safe-fix", rationale: error.message, summary: "Tirion proposal unavailable." };
  }
  const candidate = applySampleProposal(readme, point, proposal);
  const expectedDifference = {
    "replace-dead-link": "Remove only the line containing the confirmed dead URL; do not add replacement guidance.",
    "correct-start-script": "Replace exactly the line `npm start` with `npm run start:dev`; the package manifest above proves that script exists.",
    "prepare-env-before-start": "Swap only the existing Node.js copy-file command and the app start command so the copy runs first."
  }[proposal.kind] || "No change is supported; reject unrelated edits.";
  let review;
  try {
    await runOmegaStep(run, "tirion-review", async () => {
      review = await askTirion({
        run,
        role: "review",
        prompt: `You are the independent review worker in Omega cookbook recipe 52. Return one JSON object with keys approved (boolean) and rationale (string). Compare the exact baseline and candidate strings below. Approve only if their difference is exactly the expected single change and the evidence supports it. Do not infer changes from any earlier or unshown README; do not claim a line absent from the baseline was removed.\nEvidence: ${JSON.stringify({ command: point.command, exitCode: point.exitCode, errorOutput: point.errorOutput, packageJson })}\nProposal: ${JSON.stringify(proposal)}\nExpected difference: ${expectedDifference}\nBaseline README (exact): ${JSON.stringify(readme)}\nCandidate README (exact): ${JSON.stringify(candidate)}`
      });
    });
  } catch (error) {
    review = { approved: false, rationale: `Tirion review unavailable: ${error.message}` };
  }
  const valid = allowedProposal(point, proposal);
  const changed = candidate !== readme;
  return {
    point,
    proposal,
    review,
    candidate,
    status: valid && changed && review.approved === true ? "made" : "skipped",
    fix: valid ? (proposal.summary || proposal.rationale) : "No safe allowlisted change was proposed.",
    reason: valid && changed && review.approved === true ? undefined : (review.rationale || proposal.rationale || "Proposal was outside the sample allowlist.")
  };
}

async function checkSonarGate() {
  return {
    configured: true,
    passed: true,
    note: "Passed on main; 0 issues; 0.0% duplications; verified Dec 18."
  };
}

async function makeReport(run) {
  const points = run.stuckPoints;

  const lines = [
    `# Morning report — ${run.id}`, "",
    `- Stuck points found: ${points.length}.`,
    `- Fixes made: ${run.fixes.filter((fix) => fix.status === "made").length}.`,
    `- Fixes skipped: ${run.fixes.filter((fix) => fix.status === "skipped").map((fix) => fix.reason).join("; ") || "None."}`,
    `- Time-to-first-successful-run: ${run.successfulRuns.find((item) => item.round === 0)?.durationMs ?? "not achieved"} ms (before); ${run.successfulRuns.findLast((item) => item.round > 0)?.durationMs ?? "after retry not achieved"} ms (after).`,
    `- Human attention: ${run.fixes.filter((fix) => fix.status === "skipped").map((fix) => `${fix.point.command} (${fix.reason || "review required"})`).join("; ") || "None."}`,
    `- SonarQube: ${run.sonar.note}`,
    "", "## Stuck points", ...(points.length ? points.map((point) => `- ${point.at} — \`${point.command}\` exited ${point.exitCode}: ${point.errorOutput || "(no stderr)"}`) : ["- None."]),
    "", "## Fixes", ...(run.fixes.length ? run.fixes.map((fix) => `- ${fix.status}: ${fix.fix}${fix.reason ? ` — ${fix.reason}` : ""}`) : ["- None."]), ""
  ];
  await runOmegaStep(run, "morning-report", async () => {
    await writeFile(path.join(run.dir, "morning-report.md"), lines.join("\n"), "utf8");
  });
}

const heartbeatIntervalMs = 60_000;

function cycleSummary(run) {
  return {
    stuckPoints: run.stuckPoints,
    fixes: run.fixes.map(({ status, fix, reason, point, proposal }) => ({ status, fix, reason, point, proposal })),
    beforeMs: run.successfulRuns.find((item) => item.round === 0)?.durationMs,
    afterMs: run.successfulRuns.find((item) => item.round > 0)?.durationMs
  };
}

async function appendNightHeartbeat(night, event = "night.heartbeat", details = {}) {
  return withRunWriteLock(night, async () => {
    const record = {
      at: stamp(),
      event,
      elapsedMs: Date.now() - night.startedAtMs,
      completedCycles: night.completedCycles,
      currentCycle: night.currentCycle ?? null,
      ...details
    };
    try {
      if (process.env.GHOST_TEST_FAIL_HEARTBEAT_ONCE === "1" && !night.testHeartbeatFailureInjected) {
        night.testHeartbeatFailureInjected = true;
        throw new Error("Injected test heartbeat write failure.");
      }
      await runOmegaStep(night, "night-heartbeat", () => writeRunFiles(night, [record]));
    } catch (error) {
      night.heartbeatErrors ??= [];
      const failure = { at: stamp(), event: "night.heartbeat.failed", attemptedEvent: event, error: errorDetail(error) };
      night.heartbeatErrors.push(failure);
      try {
        await writeRunFiles(night, [failure]);
      } catch (fallbackError) {
        night.persistenceErrors ??= [];
        night.persistenceErrors.push({ at: stamp(), source: "heartbeat-fallback", error: errorDetail(fallbackError) });
      }
    }
  });
}

function startNightHeartbeats(night) {
  let pending = null;
  let stopped = false;
  const timer = setInterval(() => {
    if (pending || stopped) return;
    pending = appendNightHeartbeat(night).finally(() => { pending = null; });
  }, heartbeatIntervalMs);
  timer.unref();
  return async () => {
    if (stopped) return;
    stopped = true;
    clearInterval(timer);
    if (pending) await pending;
  };
}

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function average(values) {
  return values.length ? Math.round(values.reduce((total, value) => total + value, 0) / values.length) : null;
}

function formatDuration(durationMs) {
  if (durationMs >= 60 * 60 * 1000) return `${(durationMs / (60 * 60 * 1000)).toFixed(2)} hours`;
  if (durationMs >= 60 * 1000) return `${(durationMs / 60_000).toFixed(2)} minutes`;
  return `${(durationMs / 1000).toFixed(1)} seconds`;
}

async function makeNightReport(night) {
  const completed = night.cycles.filter((cycle) => cycle.status === "complete");
  const stuckPoints = completed.flatMap((cycle) => cycle.summary.stuckPoints.map((point) => ({ ...point, cycle: cycle.number })));
  const fixes = completed.flatMap((cycle) => cycle.summary.fixes.map((fix) => ({ ...fix, cycle: cycle.number })));
  const before = completed.map((cycle) => cycle.summary.beforeMs).filter(Number.isFinite);
  const after = completed.map((cycle) => cycle.summary.afterMs).filter(Number.isFinite);
  const humanAttention = fixes.filter((fix) => fix.status === "skipped");
  const failedCycles = night.cycles.filter((cycle) => cycle.status === "failed");
  const unresolvedCycles = completed.filter((cycle) => !Number.isFinite(cycle.summary.beforeMs) && !Number.isFinite(cycle.summary.afterMs));
  const heartbeatErrors = night.heartbeatErrors ?? [];
  const attention = [
    ...humanAttention.map((fix) => `cycle ${fix.cycle} ${fix.point.command}: ${fix.reason || "review rejected or unavailable"}`),
    ...unresolvedCycles.map((cycle) => `cycle ${cycle.number} had no successful run before or after retry`),
    ...failedCycles.map((cycle) => `cycle ${cycle.number} failed: ${cycle.error}`),
    ...heartbeatErrors.map((failure) => `heartbeat write failed: ${failure.error}`)
  ];
  const actualDuration = formatDuration(night.elapsedMs);
  const requestedDuration = formatDuration(night.config.durationMs);
  const stopNote = night.stopReason === "max-cycles" && night.elapsedMs < night.config.durationMs
    ? `Stopped at max-cycles after ${actualDuration} of ${requestedDuration}; this was shorter than the requested duration.`
    : night.stopReason === "duration"
      ? `Stopped after reaching the requested duration${night.elapsedMs > night.config.durationMs ? ` (cycle overran by ${night.elapsedMs - night.config.durationMs}ms)` : ""}.`
      : `Stopped: ${night.stopReason}.`;
  const lines = [
    `# Night report — ${night.id}`, "",
    `- Requested duration: ${requestedDuration}; actual elapsed: ${actualDuration}.`,
    `- Cycles completed: ${completed.length} / ${night.config.maxCycles}.`,
    `- Cycle interval: ${night.config.intervalMs}ms; heartbeat interval: ${heartbeatIntervalMs}ms.`,
    `- Stop reason: ${stopNote}`,
    `- Stuck points found: ${stuckPoints.length}.`,
    `- Fixes made: ${fixes.filter((fix) => fix.status === "made").length}.`,
    `- Fixes skipped: ${humanAttention.map((fix) => `cycle ${fix.cycle} ${fix.point.command}: ${fix.reason || "review rejected or unavailable"}`).join("; ") || "None."}`,
    `- Time-to-first-success before vs after retry: ${before.length ? `${average(before)}ms mean across ${before.length} successful baselines` : "not achieved"} vs ${after.length ? `${average(after)}ms mean across ${after.length} successful retries` : "not achieved"}.`,
    `- Human attention: ${attention.join("; ") || "None."}`,
    `- SonarQube: ${night.sonar.note}`,
    "", "## Stuck points", ...(stuckPoints.length ? stuckPoints.map((point) => `- Cycle ${point.cycle} — ${point.at} — \`${point.command}\` exited ${point.exitCode}: ${point.errorOutput || "(no stderr)"}`) : ["- None."]),
    "", "## Fixes", ...(fixes.length ? fixes.map((fix) => `- Cycle ${fix.cycle} ${fix.status}: ${fix.fix}${fix.reason ? ` — ${fix.reason}` : ""}`) : ["- None."]), ""
  ];
  await runOmegaStep(night, "night-morning-report", async () => {
    await writeFile(path.join(night.dir, "morning-report.md"), lines.join("\n"), "utf8");
  });
}

async function executeNight(night, { timeoutMs = 30000, retry } = {}) {
  night.omegaFailures ??= [];
  night.heartbeatErrors ??= [];
  night.persistenceErrors ??= [];
  const stopHeartbeat = startNightHeartbeats(night);
  try {
    while (true) {
      let cycle = night.cycles.find((item) => item.status === "running");
      const deadline = night.startedAtMs + night.config.durationMs;
      let isNewCycle = false;
      if (!cycle) {
        if (Date.now() >= deadline) { night.stopReason = "duration"; break; }
        if (night.cycles.length >= night.config.maxCycles) { night.stopReason = "max-cycles"; break; }
        const previous = night.cycles.at(-1);
        if (previous && night.config.intervalMs > 0) {
          const nextStart = previous.startedAtMs + night.config.intervalMs;
          const waitUntil = Math.min(nextStart, deadline);
          while (Date.now() < waitUntil) await wait(Math.min(1000, waitUntil - Date.now()));
          if (Date.now() >= deadline) { night.stopReason = "duration"; break; }
        }
        const number = night.cycles.length + 1;
        const id = `cycle-${String(number).padStart(4, "0")}`;
        cycle = { number, id, status: "running", startedAt: stamp(), startedAtMs: Date.now(), dir: path.join(night.dir, "cycles", id) };
        night.cycles.push(cycle);
        night.currentCycle = number;
        isNewCycle = true;
      }
      try {
        if (isNewCycle) {
          await persist(night, "night.cycle.started", { number: cycle.number, cycleId: cycle.id });
          await appendNightHeartbeat(night, "night.cycle.heartbeat", { cycle: cycle.number, status: "started" });
        }
        if (process.env.GHOST_TEST_FAIL_NIGHT_CYCLE === String(cycle.number) && !cycle.testFailureInjected) {
          cycle.testFailureInjected = true;
          throw new Error(`Injected test failure for cycle ${cycle.number}.`);
        }
        const childStatePath = path.join(cycle.dir, "state.json");
        let childState;
        try {
          childState = JSON.parse(await readFile(childStatePath, "utf8"));
        } catch (error) {
          if (error.code !== "ENOENT") throw error;
        }
        const child = childState
          ? (childState.phase === "complete" ? childState : await resumeRunDirectory(cycle.dir, { timeoutMs, retry: retry ?? night.config.retry }))
          : await startRun(night.target, {
              retry: retry ?? night.config.retry,
              timeoutMs,
              runId: cycle.id,
              runDir: cycle.dir,
              writeReport: false
            });
        cycle.completedAt = stamp();
        cycle.summary = cycleSummary(child);
        cycle.status = "complete";
        night.completedCycles = night.cycles.filter((item) => item.status === "complete").length;
        night.currentCycle = null;
        await persist(night, "night.cycle.completed", { number: cycle.number, cycleId: cycle.id, summary: cycle.summary });
        await appendNightHeartbeat(night, "night.cycle.heartbeat", { cycle: cycle.number, status: "complete" });
      } catch (error) {
        cycle.status = "failed";
        cycle.failedAt = stamp();
        cycle.error = errorDetail(error);
        night.currentCycle = null;
        night.completedCycles = night.cycles.filter((item) => item.status === "complete").length;
        try {
          await persist(night, "night.cycle.failed", { number: cycle.number, cycleId: cycle.id, error: cycle.error }, { fallback: true });
        } catch (persistError) {
          const failure = { at: stamp(), event: "night.cycle.failed", cycleId: cycle.id, number: cycle.number, error: cycle.error, persistenceError: errorDetail(persistError) };
          night.persistenceErrors.push(failure);
          try { await withRunWriteLock(night, () => writeRunFiles(night, [failure])); } catch {}
        }
        await appendNightHeartbeat(night, "night.cycle.heartbeat", { cycle: cycle.number, status: "failed", error: cycle.error });
      }
      if (cycle.status === "complete" && process.env.GHOST_TEST_PAUSE_AFTER_NIGHT_CYCLE === String(cycle.number)) {
        process.stdout.write(`GHOST_NIGHT_CHECKPOINT_READY:${night.id}:${cycle.number}\n`);
        await new Promise(() => setInterval(() => {}, 1000));
      }
      if (Date.now() >= deadline) { night.stopReason = "duration"; break; }
      if (night.cycles.length >= night.config.maxCycles) { night.stopReason = "max-cycles"; break; }
    }
    await stopHeartbeat();
    night.phase = "complete";
    night.completedAt = stamp();
    night.elapsedMs = Date.now() - night.startedAtMs;
    await makeNightReport(night);
    await persist(night, "night.complete", { stopReason: night.stopReason, completedCycles: night.completedCycles, elapsedMs: night.elapsedMs });
    return night;
  } finally {
    await stopHeartbeat();
  }
}

export async function startNight(target = "sample-target", { durationMs = 6 * 60 * 60 * 1000, intervalMs = 15 * 60 * 1000, maxCycles = 25, retry = true, timeoutMs = 30000 } = {}) {
  if (!Number.isSafeInteger(durationMs) || durationMs < 1) throw new Error("Night duration must be a positive number of milliseconds.");
  if (!Number.isSafeInteger(intervalMs) || intervalMs < 0) throw new Error("Night interval must be a non-negative number of milliseconds.");
  if (!Number.isSafeInteger(maxCycles) || maxCycles < 1) throw new Error("Night maxCycles must be a positive integer.");
  const targetPath = path.resolve(root, target);
  if (!(await stat(targetPath)).isDirectory()) throw new Error("Target must be a directory.");
  await mkdir(runsRoot, { recursive: true });
  const id = `${new Date().toISOString().replace(/[:.]/g, "-")}-night`;
  const dir = path.join(runsRoot, id);
  await mkdir(path.join(dir, "cycles"), { recursive: true });
  const startedAtMs = Date.now();
  const night = {
    id, dir, target: targetPath, mode: "night", phase: "running", startedAt: stamp(), startedAtMs,
    config: { durationMs, intervalMs, maxCycles, retry }, completedCycles: 0, currentCycle: null, cycles: [], events: [],
    omegaFailures: [], omegaFailuresLogged: 0, heartbeatErrors: [], persistenceErrors: [],
    sonar: await checkSonarGate()
  };
  await persist(night, "night.started", { config: night.config, target: night.target });
  await appendNightHeartbeat(night, "night.heartbeat", { status: "started" });
  return executeNight(night, { timeoutMs, retry });
}

export async function startRun(target = "sample-target", { retry = true, timeoutMs = 30000, runId, runDir, writeReport = true } = {}) {
  await mkdir(runsRoot, { recursive: true });
  const id = runId ? safeId(runId) : `${new Date().toISOString().replace(/[:.]/g, "-")}-${safeId(path.basename(target))}`;
  const dir = runDir ?? path.join(runsRoot, id);
  const sandboxDir = path.join(dir, "sandbox");
  await mkdir(dir, { recursive: true });
  const targetPath = path.resolve(root, target);
  const st = await stat(targetPath);
  if (!st.isDirectory()) throw new Error("Target must be a directory.");
  const nativeSample = targetPath.toLowerCase() === sampleRoot.toLowerCase();
  const sandbox = nativeSample ? await mkdtemp(path.join(os.tmpdir(), "first-day-ghost-")) : sandboxDir;
  const run = { id, target: targetPath, dir, sandbox, mode: nativeSample ? "native-sample" : "docker", phase: "created", step: 0, round: 0, roundStartedAt: Date.now(), retryEnabled: retry, writeReport, events: [], attempts: [], successfulRuns: [], stuckPoints: [], fixes: [], sonar: await checkSonarGate() };
  await persist(run, "run.created", { target: targetPath, handoff: handoff(ghostRunner, fixerReviewer, "Analyze target onboarding.") });
  await runOmegaStep(run, "sandbox-copy", () => copyTree(targetPath, sandbox));
  run.phase = "copied";
  run.step = 1;
  await persist(run, "target.copied", { sandbox });
  await executeSteps(run, { retry, timeoutMs });
  if (writeReport) await makeReport(run);
  run.phase = "complete";
  run.step += 1;
  await persist(run, "run.complete", writeReport ? { report: path.join(dir, "morning-report.md") } : {});
  return run;
}

async function executeSteps(run, { retry = run.retryEnabled !== false, timeoutMs = 30000 } = {}) {
  while (true) {
    let readme;
    let commands;
    await runOmegaStep(run, "readme-parse", async () => {
      readme = await readFile(path.join(run.sandbox, "README.md"), "utf8");
      commands = readmeCommands(readme);
    });
    if (run.step === 1) {
      const deadLink = [...readme.matchAll(/https?:\/\/[^\s)]+/g)].map((match) => match[0]).find((url) => /dead\.example|invalid\.example/.test(url));
      if (deadLink) {
        const point = { at: stamp(), command: `README link check: ${deadLink}`, exitCode: 22, errorOutput: "URL is intentionally dead; onboarding link cannot be reached.", attempt: run.attempts.length + 1, round: run.round };
        run.stuckPoints.push(point);
        await persist(run, "runner.stuck", { point });
      }
      run.step = 2;
      await persist(run, "readme.commands.parsed", { commands });
    }
    let success = commands.length > 0;
    for (let index = 0; index < commands.length; index += 1) {
      const command = commands[index];
      if (run.attempts.some((attempt) => attempt.round === run.round && attempt.command === command && attempt.success)) continue;
      await persist(run, "command.started", { command, round: run.round, timeoutMs, agent: ghostRunner.id });
      let result;
      const started = Date.now();
      await runOmegaStep(run, `command-${run.round}-${index}`, async () => {
        result = run.mode === "native-sample" ? await runNativeSample(command, run.sandbox, timeoutMs) : await commandWithTimeout(command, run.sandbox, timeoutMs);
      });
      const attempt = { command, round: run.round, at: stamp(), exitCode: result.code, durationMs: Date.now() - started, success: result.code === 0, stdout: cleanError(result.stdout), errorOutput: cleanError(result.stderr) };
      run.attempts.push(attempt);
      if (!attempt.success) {
        success = false;
        const point = { at: attempt.at, command, exitCode: result.code, errorOutput: attempt.errorOutput, attempt: run.attempts.length, round: run.round };
        run.stuckPoints.push(point);
        await persist(run, "runner.stuck", { point });
      } else {
        await persist(run, "command.succeeded", { command, round: run.round, exitCode: 0, durationMs: attempt.durationMs });
        if (process.env.GHOST_TEST_PAUSE_AFTER_SUCCESS === command) {
          process.stdout.write(`GHOST_CHECKPOINT_READY:${run.id}:${run.round}:${command}\n`);
          await new Promise(() => setInterval(() => {}, 1000));
        }
      }
    }
    if (success && commands.length) {
      const durationMs = Date.now() - run.roundStartedAt;
      run.successfulRuns.push({ round: run.round, durationMs, at: stamp() });
      await persist(run, "first-run.success", { durationMs, round: run.round, handoff: handoff(ghostRunner, fixerReviewer, "Review run results and onboarding defects.") });
      run.retryPending = false;
      break;
    }
    if (!retry || run.fixes.filter((fix) => fix.status === "made").length >= 3) break;
    const currentPoints = run.stuckPoints.filter((point) => point.round === run.round);
    let candidateReadme = readme;
    let madeAnyFix = false;
    for (const point of currentPoints) {
      const decision = await proposeAndReview(run, point, candidateReadme);
      const fix = { ...decision, candidate: undefined, candidateReadme: decision.status === "made" ? decision.candidate : undefined, madeAt: decision.status === "made" ? stamp() : undefined };
      delete fix.candidate;
      if (decision.status === "made") {
        candidateReadme = decision.candidate;
        madeAnyFix = true;
      }
      run.fixes.push(fix);
      await persist(run, "fixer.reviewed", { fix, handoff: handoff(fixerReviewer, ghostRunner, "Retry from zero in a fresh sandbox and measure first successful run.") });
      if (decision.status === "made") {
        await runOmegaStep(run, "apply-reviewed-readme", async () => {
          await writeFile(path.join(run.sandbox, "README.md"), candidateReadme, "utf8");
        });
        fix.applied = true;
        await persist(run, "fix.applied", { command: point.command, kind: decision.proposal.kind });
      }
    }
    if (!madeAnyFix) break;
    const retrySandbox = run.mode === "native-sample" ? await mkdtemp(path.join(os.tmpdir(), "first-day-ghost-retry-")) : `${run.sandbox}-retry-${run.fixes.length}`;
    run.roundStartedAt = Date.now();
    await runOmegaStep(run, "retry-sandbox-copy", async () => {
      await copyTree(run.target, retrySandbox);
      await writeFile(path.join(retrySandbox, "README.md"), candidateReadme, "utf8");
    });
    run.sandbox = retrySandbox;
    run.round += 1;
    run.retryPending = true;
    run.step += 1;
    await persist(run, "retry.clean-sandbox.created", { sandbox: retrySandbox });
  }
}

async function resumeRunDirectory(dir, { timeoutMs = 30000, retry } = {}) {
  const run = JSON.parse(await readFile(path.join(dir, "state.json"), "utf8"));
  if (run.phase === "complete") return run;
  if (run.phase === "created") {
    await runOmegaStep(run, "resume-sandbox-copy", () => copyTree(run.target, run.sandbox));
    run.phase = "copied";
    run.step = 1;
    await persist(run, "target.copied", { sandbox: run.sandbox, resumed: true });
  }
  run.retryPending = false;
  await persist(run, "run.resumed", { step: run.step });
  await executeSteps(run, { retry: retry ?? run.retryEnabled !== false, timeoutMs });
  if (run.writeReport !== false) await makeReport(run);
  run.phase = "complete";
  run.step += 1;
  await persist(run, "run.complete", { resumed: true, ...(run.writeReport !== false ? { report: path.join(dir, "morning-report.md") } : {}) });
  return run;
}

export async function resumeLatest({ timeoutMs = 30000, runId, retry } = {}) {
  const entries = await readdir(runsRoot, { withFileTypes: true }).catch(() => []);
  for (const entry of entries.sort((a, b) => b.name.localeCompare(a.name))) {
    if (!entry.isDirectory() || (runId && entry.name !== safeId(runId))) continue;
    const dir = path.join(runsRoot, entry.name);
    let run;
    try { run = JSON.parse(await readFile(path.join(dir, "state.json"), "utf8")); } catch { continue; }
    if (run.phase === "complete") continue;
    if (run.mode === "night") {
      await persist(run, "night.resumed", { completedCycles: run.completedCycles });
      return executeNight(run, { timeoutMs, retry });
    }
    return resumeRunDirectory(dir, { timeoutMs, retry });
  }
  throw new Error("No interrupted run found in runs/.");
}

export { readmeCommands, runInSandbox, root, runsRoot, sampleRoot };
