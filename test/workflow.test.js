import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { readmeCommands } from "../src/workflow.js";
import { createGhostOmega, runOmegaStep } from "../src/omega-orchestrator.js";
import { fixedPath, runProcess, safeChildEnv } from "../src/native-process.js";
import { parseDuration, parseMaxCycles } from "../src/cli-options.js";

test("parses night duration and cycle options with explicit bounds", () => {
  assert.equal(parseDuration("6h"), 21_600_000);
  assert.equal(parseDuration("2m"), 120_000);
  assert.equal(parseDuration("0ms", { allowZero: true, option: "interval" }), 0);
  assert.throws(() => parseDuration("yesterday"), /Invalid --duration/);
  assert.throws(() => parseDuration("0s"), /must be positive/);
  assert.throws(() => parseMaxCycles("0"), /positive integer/);
  assert.equal(parseMaxCycles("25"), 25);
});

test("parses only cross-platform Node/npm commands and ignores shell-only commands", () => {
  const setup = `node --input-type=module -e \"import { copyFile } from 'node:fs/promises'; await copyFile('.env.example', '.env')\"`;
  assert.deepEqual(readmeCommands(`\`\`\`console\nnpm install\n${setup}\nnpm run start:dev\nnode app.js\ncp .env.example .env\ncurl bad.test\n\`\`\``), ["npm install", setup, "npm run start:dev", "node app.js"]);
});

test("fence parser handles multiple, unsupported, malformed, and long inputs", () => {
  const source = [
    "```bash\nnpm install\n```",
    "```powershell\nnode ignored.js\n```",
    "```console\nnode app.js\n```",
    "```sh\nnpm test\n"
  ].join("\n");
  assert.deepEqual(readmeCommands(source), ["npm install", "node app.js"]);
  assert.deepEqual(readmeCommands("plain text without fences"), []);
  assert.deepEqual(readmeCommands(`\`\`\`text\n${"x".repeat(200000)}\n\`\`\``), []);
});

test("child process helper uses fixed PATH and absolute executables", async () => {
  const originalPath = process.env.PATH;
  try {
    process.env.PATH = "C:\\untrusted\\bin";
    const env = safeChildEnv();
    assert.equal(env.PATH, fixedPath());
    assert.equal(env.PATH.includes("untrusted"), false);
    const result = await runProcess(process.execPath, ["--version"], process.cwd(), 10000);
    assert.equal(result.code, 0);
    assert.match(result.stdout, /^v22\./);
    const refused = await runProcess("node", ["--version"], process.cwd(), 10000);
    assert.equal(refused.code, 125);
    assert.match(refused.stderr, /non-absolute executable path/);
  } finally {
    if (originalPath === undefined) delete process.env.PATH;
    else process.env.PATH = originalPath;
  }
});

test("Omega deterministic runner uses an empty provider registry", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "fdg-omega-test-"));
  try {
    const omega = createGhostOmega(path.join(dir, "journal.jsonl"), "empty-provider-test");
    assert.deepEqual(omega.providers.list(), []);
    let actionRan = false;
    await runOmegaStep({ id: "empty-provider-test", dir }, "checkpoint-smoke", async () => {
      actionRan = true;
    });
    assert.equal(actionRan, true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
