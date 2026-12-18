import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { readmeCommands } from "../src/workflow.js";
import { createGhostOmega, runOmegaStep } from "../src/omega-orchestrator.js";

test("parses only cross-platform Node/npm commands and ignores shell-only commands", () => {
  const setup = `node --input-type=module -e \"import { copyFile } from 'node:fs/promises'; await copyFile('.env.example', '.env')\"`;
  assert.deepEqual(readmeCommands(`\`\`\`console\nnpm install\n${setup}\nnpm run start:dev\nnode app.js\ncp .env.example .env\ncurl bad.test\n\`\`\``), ["npm install", setup, "npm run start:dev", "node app.js"]);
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
