export const ghostRunner = {
  id: "ghost-runner",
  name: "Ghost Runner",
  instructions: "Use Omega tool steps to copy the target, execute only documented commands in the approved sandbox with timeouts, and checkpoint timestamped results."
};

export const fixerReviewer = {
  id: "fixer-reviewer",
  name: "Fixer/Reviewer",
  instructions: "Use the Tirion CLI headlessly for every remediation proposal and review. Apply only the deterministic sample allowlist; then ask Ghost Runner to retry from a clean copy."
};

export function handoff(from, to, payload) {
  return { from: from.id, to: to.id, at: new Date().toISOString(), payload };
}
