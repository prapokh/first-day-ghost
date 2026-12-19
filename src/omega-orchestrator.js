import {
  createOmega,
  defineWorkflow,
  FileOmegaDurableTaskJournalStore,
  ProviderRegistry,
  toolStep
} from "@future-agi/omega-core";
import path from "node:path";

const slug = (value) => value.replace(/[^a-zA-Z0-9-]/g, "-").slice(0, 80);
let toolSequence = 0;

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
  const id = ++toolSequence;
  const workflowName = `first-day-ghost-${slug(run.id)}-${slug(name)}-${id}`;
  const journalPath = path.join(run.dir, "omega-tool-journal.jsonl");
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
  const workflow = defineWorkflow({
    name: workflowName,
    description: "A model-free deterministic step in the First-Day Ghost onboarding workflow.",
    steps: [toolStep("execute", tool, { arguments: {} })]
  });
  const result = await omega.runWorkflow(workflow, {}, { sessionId: workflowName });
  if (result.status !== "succeeded") {
    const detail = actionError instanceof Error ? `: ${actionError.message}` : "";
    throw new Error(`Omega step ${name} ended with status ${result.status}${detail}.`);
  }
  return result;
}
