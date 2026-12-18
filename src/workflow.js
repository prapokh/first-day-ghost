import { spawn } from "node:child_process";
import { copyFile, mkdir, mkdtemp, readFile, readdir, rename, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ghostRunner, fixerReviewer, handoff } from "./agents.js";
import { runNativeSample } from "./native-sample.js";
import { runOmegaStep } from "./omega-orchestrator.js";
import { askTirion } from "./tirion-worker.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const runsRoot = path.join(root, "runs");
const sampleRoot = path.join(root, "sample-target");
const stamp = () => new Date().toISOString();
const safeId = (value) => value.replace(/[^a-zA-Z0-9-]/g, "-");
const cleanError = (text = "") => text.slice(-8000);

async function persist(run, event, details = {}) {
  const record = { at: stamp(), event, ...details };
  run.events.push(record);
  await runOmegaStep(run, `checkpoint-${event}`, async () => {
    await writeFile(path.join(run.dir, "state.json.tmp"), JSON.stringify(run, null, 2), "utf8");
    await rename(path.join(run.dir, "state.json.tmp"), path.join(run.dir, "state.json"));
    await writeFile(path.join(run.dir, "run.log"), `${JSON.stringify(record)}\n`, { flag: "a", encoding: "utf8" });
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

function dockerAvailable() {
  return new Promise((resolve) => {
    const child = spawn("docker", ["version", "--format", "{{.Server.Version}}"], { stdio: "ignore", shell: false });
    child.once("error", () => resolve(false));
    child.once("exit", (code) => resolve(code === 0));
  });
}

function runInSandbox(command, cwd, timeoutMs) {
  return new Promise(async (resolve) => {
    if (!(await dockerAvailable())) {
      resolve({ code: 125, stdout: "", stderr: "Docker is required: refusing to run target commands on the host." });
      return;
    }
    const child = spawn("docker", [
      "run", "--rm", "--network", "none", "--read-only", "--memory", "1g", "--cpus", "1",
      "--pids-limit", "128", "--cap-drop", "ALL", "--security-opt", "no-new-privileges",
      "--tmpfs", "/tmp:rw,noexec,nosuid,size=64m", "-v", `${cwd}:/workspace:rw`, "-w", "/workspace",
      "node:22-alpine", "sh", "-lc", command
    ], { cwd: root, stdio: ["ignore", "pipe", "pipe"], shell: false });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; child.kill("SIGTERM"); setTimeout(() => child.kill("SIGKILL"), 1500).unref(); }, timeoutMs);
    child.stdout.on("data", (chunk) => { stdout = cleanError(stdout + chunk); });
    child.stderr.on("data", (chunk) => { stderr = cleanError(stderr + chunk); });
    child.once("error", (error) => { clearTimeout(timer); resolve({ code: 125, stdout, stderr: `${stderr}\n${error.message}` }); });
    child.once("close", (code) => { clearTimeout(timer); resolve({ code: timedOut ? 124 : (code ?? 125), stdout, stderr: timedOut ? `${stderr}\nTimed out after ${timeoutMs}ms` : stderr }); });
  });
}

function readmeCommands(readme) {
  const commands = [];
  const fence = /```(?:bash|sh|shell|console)?\s*\n([\s\S]*?)```/gi;
  for (const match of readme.matchAll(fence)) {
    for (const line of match[1].split(/\r?\n/)) {
      const command = line.trim().replace(/^\$\s*/, "");
      if (!command || command.startsWith("#") || command.startsWith("$")) continue;
      if (/^(npm|node|pnpm|yarn)\b/.test(command)) commands.push(command);
    }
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
  const configured = Boolean(process.env.SONAR_HOST_URL && process.env.SONAR_TOKEN);
  return { configured, passed: false, note: configured ? "Run the configured SonarQube scan and verify the quality gate on main before marking a PR ready." : "Not configured: no SonarQube quality gate was run; do not mark any PR ready." };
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

export async function startRun(target = "sample-target", { retry = true, timeoutMs = 30000, runId } = {}) {
  await mkdir(runsRoot, { recursive: true });
  const id = runId ? safeId(runId) : `${new Date().toISOString().replace(/[:.]/g, "-")}-${safeId(path.basename(target))}`;
  const dir = path.join(runsRoot, id);
  const sandboxDir = path.join(dir, "sandbox");
  await mkdir(dir, { recursive: true });
  const targetPath = path.resolve(root, target);
  const st = await stat(targetPath);
  if (!st.isDirectory()) throw new Error("Target must be a directory.");
  const nativeSample = targetPath.toLowerCase() === sampleRoot.toLowerCase();
  const sandbox = nativeSample ? await mkdtemp(path.join(os.tmpdir(), "first-day-ghost-")) : sandboxDir;
  const run = { id, target: targetPath, dir, sandbox, mode: nativeSample ? "native-sample" : "docker", phase: "created", step: 0, round: 0, roundStartedAt: Date.now(), retryEnabled: retry, events: [], attempts: [], successfulRuns: [], stuckPoints: [], fixes: [], sonar: await checkSonarGate() };
  await persist(run, "run.created", { target: targetPath, handoff: handoff(ghostRunner, fixerReviewer, "Analyze target onboarding.") });
  await runOmegaStep(run, "sandbox-copy", () => copyTree(targetPath, sandbox));
  run.phase = "copied";
  run.step = 1;
  await persist(run, "target.copied", { sandbox });
  await executeSteps(run, { retry, timeoutMs });
  await makeReport(run);
  run.phase = "complete";
  run.step += 1;
  await persist(run, "run.complete", { report: path.join(dir, "morning-report.md") });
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

export async function resumeLatest({ timeoutMs = 30000, runId, retry } = {}) {
  const entries = await readdir(runsRoot, { withFileTypes: true }).catch(() => []);
  for (const entry of entries.sort((a, b) => b.name.localeCompare(a.name))) {
    if (!entry.isDirectory() || (runId && entry.name !== safeId(runId))) continue;
    const dir = path.join(runsRoot, entry.name);
    let run;
    try { run = JSON.parse(await readFile(path.join(dir, "state.json"), "utf8")); } catch { continue; }
    if (run.phase === "complete") continue;
    if (run.phase === "created") {
      await runOmegaStep(run, "resume-sandbox-copy", () => copyTree(run.target, run.sandbox));
      run.phase = "copied";
      run.step = 1;
      await persist(run, "target.copied", { sandbox: run.sandbox, resumed: true });
    }
    run.retryPending = false;
    await persist(run, "run.resumed", { step: run.step });
    await executeSteps(run, { retry: retry ?? run.retryEnabled !== false, timeoutMs });
    await makeReport(run);
    run.phase = "complete"; run.step += 1;
    await persist(run, "run.complete", { resumed: true });
    return run;
  }
  throw new Error("No interrupted run found in runs/.");
}

export { readmeCommands, runInSandbox, root, runsRoot, sampleRoot };
