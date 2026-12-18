import { CommandSubagentRunner, createShellSubagentProfile, LocalSandbox } from "@future-agi/omega-core";
import { access, writeFile } from "node:fs/promises";
import path from "node:path";
import { safeChildEnv } from "./native-process.js";

const runner = new CommandSubagentRunner({ defaultTimeoutMs: 120000, previewChars: 4000 });

async function resolveTirionExecutable() {
  const configured = process.env.TIRION_CLI;
  if (configured) {
    if (!path.isAbsolute(configured)) throw new Error("TIRION_CLI must be an absolute executable path.");
    return configured;
  }
  const candidates = process.platform === "win32"
    ? [
        process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, "Programs", "tirion", "tirion.exe") : null,
        "C:\\Program Files\\Tirion\\tirion.exe"
      ].filter(Boolean)
    : ["/usr/local/bin/tirion", "/usr/bin/tirion", path.join(process.env.HOME || "", ".local", "bin", "tirion")];
  for (const candidate of candidates) {
    try {
      await access(candidate);
      return candidate;
    } catch {
      // Continue only through the known installation locations.
    }
  }
  throw new Error("Tirion CLI not found at a fixed installation path; set TIRION_CLI to its absolute path.");
}
let promptSequence = 0;

export async function askTirion({ run, role, prompt }) {
  const promptFile = path.join(run.dir, `tirion-${role}-${++promptSequence}.txt`);
  await writeFile(promptFile, prompt, "utf8");
  const executable = await resolveTirionExecutable();
  const profile = createShellSubagentProfile({
    id: `tirion-${role}`,
    name: `Tirion ${role}`,
    runtime: role === "review" ? "review-agent" : "code-agent",
    command: executable,
    args: ["--prompt", `@${promptFile}`, "--access", "manual", "--prompt-permission-mode", "fail-on-ask"],
    cwd: run.dir,
    env: safeChildEnv(),
    timeoutMs: 120000,
    description: "Headless Tirion worker, restricted to the supplied evidence; no direct edits or shell tool use."
  });
  const result = await runner.run({
    task: prompt,
    stdin: "",
    profile,
    sandbox: new LocalSandbox(run.dir),
    cwd: run.dir,
    env: safeChildEnv(),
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

