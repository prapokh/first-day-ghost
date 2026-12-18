import { CommandSubagentRunner, createShellSubagentProfile, LocalSandbox } from "@future-agi/omega-core";
import { writeFile } from "node:fs/promises";
import path from "node:path";

const safeEnv = () => Object.fromEntries(
  ["PATH", "SystemRoot", "WINDIR", "TEMP", "TMP", "USERPROFILE", "APPDATA", "LOCALAPPDATA"]
    .filter((key) => process.env[key] !== undefined)
    .map((key) => [key, process.env[key]])
);
const runner = new CommandSubagentRunner({ defaultTimeoutMs: 120000, previewChars: 4000 });
let promptSequence = 0;

export async function askTirion({ run, role, prompt }) {
  const promptFile = path.join(run.dir, `tirion-${role}-${++promptSequence}.txt`);
  await writeFile(promptFile, prompt, "utf8");
  const executable = process.env.TIRION_CLI || (process.platform === "win32" ? "tirion.exe" : "tirion");
  const profile = createShellSubagentProfile({
    id: `tirion-${role}`,
    name: `Tirion ${role}`,
    runtime: role === "review" ? "review-agent" : "code-agent",
    command: executable,
    args: ["--prompt", `@${promptFile}`, "--access", "manual", "--prompt-permission-mode", "fail-on-ask"],
    cwd: run.dir,
    env: safeEnv(),
    timeoutMs: 120000,
    description: "Headless Tirion worker, restricted to the supplied evidence; no direct edits or shell tool use."
  });
  const result = await runner.run({
    task: prompt,
    stdin: "",
    profile,
    sandbox: new LocalSandbox(run.dir),
    cwd: run.dir,
    env: safeEnv(),
    timeoutMs: 120000,
    previewChars: 4000,
    traceValueFree: true
  });
  if (result.status !== "succeeded" || result.exitCode !== 0) {
    throw new Error(`Tirion ${role} worker ${result.status} (exit ${result.exitCode}): ${result.stderr.slice(-1200)}`);
  }
  const output = result.stdout.trim();
  const start = output.indexOf("{");
  const end = output.lastIndexOf("}");
  if (start < 0 || end < start) throw new Error(`Tirion ${role} did not return a JSON object.`);
  const response = JSON.parse(output.slice(start, end + 1));
  await writeFile(path.join(run.dir, `tirion-${role}-${promptSequence}.json`), JSON.stringify({ status: result.status, durationMs: result.durationMs, response }, null, 2), "utf8");
  return response;
}

