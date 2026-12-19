import {
  createOmega,
  defineWorkflow,
  FileOmegaDurableTaskJournalStore,
  ProviderRegistry,
  toolStep
} from "@future-agi/omega-core";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { errorDetail } from "./error-detail.js";

const slug = (value) => value.replace(/[^a-zA-Z0-9-]/g, "-").slice(0, 80);
const journalQueues = new Map();
const maxRetries = 5;
let toolSequence = 0;

async function withJournalLock(journalPath, action) {
  const previous = journalQueues.get(journalPath) ?? Promise.resolve();
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const tail = previous.then(() => gate);
  journalQueues.set(journalPath, tail);
  await previous;
  try {
    return await action();
  } finally {
    release();
    if (journalQueues.get(journalPath) === tail) journalQueues.delete(journalPath);
  }
}

function backoff(attempt) {
  return new Promise((resolve) => setTimeout(resolve, Math.min(50 * (2 ** (attempt - 1)), 1000)));
}

function recordFailure(run, failure) {
  run.omegaFailures ??= [];
  run.omegaFailures.push(failure);
}

export function createGhostOmega(journalPath, runId) {
  return createOmega({
    providers: new ProviderRegistry(),
    journal: {
      store: new FileOmegaDurableTaskJournalStore(journalPath),
      runId,
      epochId: "first-day-ghost"
    }
  });
}

export async function runOmegaStep(run, name, action) {
  const journalPath = path.resolve(run.dir, "omega-tool-journal.jsonl");
  return withJournalLock(journalPath, async () => {
    let lastError;
    for (let attempt = 1; attempt <= maxRetries + 1; attempt += 1) {
      const id = ++toolSequence;
      const workflowName = `first-day-ghost-${slug(run.id)}-${slug(name)}-${id}-${randomUUID()}`;
      const omega = createGhostOmega(journalPath, workflowName);
      let actionError;
      const tool = {
        name: `ghost_action_${id}`,
        description: `Run deterministic First-Day Ghost step: ${name}`,
        inputSchema: { type: "object", properties: {}, additionalProperties: false },
        execute: async () => {
          try {
            await action();
            return { completed: true };
          } catch (error) {
            actionError = error;
            throw error;
          }
        }
      };
      try {
        const workflow = defineWorkflow({
          name: workflowName,
          description: "A model-free deterministic step in the First-Day Ghost onboarding workflow.",
          steps: [toolStep("execute", tool, { arguments: {} })]
        });
        const result = await omega.runWorkflow(workflow, {}, { sessionId: workflowName });
        if (result.status !== "succeeded") {
          const detail = actionError ?? result.error ?? result.message;
          throw new Error(`Omega step ${name} ended with status ${result.status}${detail ? `: ${errorDetail(detail)}` : "."}`);
        }
        return result;
      } catch (error) {
        lastError = error;
        recordFailure(run, { at: new Date().toISOString(), step: name, attempt, workflowId: workflowName, error: errorDetail(error) });
        if (attempt > maxRetries) {
          throw new Error(`Omega step ${name} failed after ${attempt} attempts: ${errorDetail(lastError)}`, { cause: lastError });
        }
        await backoff(attempt);
      }
    }
    throw new Error(`Omega step ${name} failed: ${errorDetail(lastError)}`, { cause: lastError });
  });
}
