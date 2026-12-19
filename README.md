# First-Day Ghost

First-Day Ghost is a crash-resumable onboarding auditor for an Omega agent team. **Ghost Runner** prepares a fresh target copy, reads documented README commands, executes the hash-pinned bundled sample through its exact native Node allowlist (no Docker required), and runs other targets only inside a bounded Docker sandbox. **Fixer/Reviewer** sends every proposal and review to Tirion headlessly and never merges changes.

The workflow borrows the durable checkpoint-and-resume pattern from Omega cookbook 39, the idempotent scheduled-work bookkeeping idea from cookbook 41, and the delegated worker recovery model from recipe 52. Sources: [39](https://github.com/future-agi/omega/tree/main/examples/cookbook/39-crash-safe-workflow), [41](https://github.com/future-agi/omega/tree/main/examples/cookbook/41-nightly-scheduled-agent), [52 worker recipe](https://github.com/future-agi/omega/tree/v1.0.1/examples/cookbook/52-supervise-cli-subagents).

## Prerequisites

- Windows 10 with Node.js 22.24 or newer and npm. The project engine minimum remains Node.js 22.18.
- Docker is optional for the bundled demo and required for every other target. Only the hash-checked bundled fixture may use the native temporary-copy path and its exact command allowlist; this is not a general sandbox and must not be used for user-provided repositories. All other target commands run only in Docker containers with no network, a read-only root filesystem, dropped capabilities, resource limits, and only the per-run sandbox mounted writable. Docker images must already be available; this app does not pull them.
- Tirion CLI, configured for your account, for the headless proposal and review workers. First-Day Ghost stores no model API key; Tirion's own provider/account may incur usage charges.
- SonarQube Cloud quality gate passed on `main` with **0 issues** and **0.0% duplications**, verified Dec 18. This is the recorded status of that analysis; check SonarQube again after future analyses.

## Setup and run

```console
npm install
npm test
npm run demo
```

`npm run demo` deliberately detects and fixes README issues in the local `sample-target`, then records retries under `runs/<timestamp>-sample-target/`. It runs the hash-pinned fixture in a new temporary copy with only the exact fixture commands permitted. `npm run pull-the-plug` kills the runner after a persisted step, starts a fresh process, and asserts that the finished step is not repeated. A new run is always created from a clean copy. To audit a different **local** directory under this project, use `npm start -- run --target path/to/repo`. Remote cloning is deliberately not automatic: obtain the repository yourself and keep the source under the workspace. The runner only recognizes code fences containing `npm`, `node`, `pnpm`, or `yarn` commands; shell-only copy steps are not accepted. Steps are executed literally as listed, with a default 30-second timeout.

If stopped mid-run, restart with `npm run resume`. State is atomically saved to `state.json` after every workflow event/step, and each event is appended to `run.log`; completed runs are not replayed. Every run produces a `morning-report.md` summarizing stuck points, fixes made/skipped, measured first-success durations, and human attention. Times are actual local wall-clock measurements; no before/after value is fabricated if a successful baseline or retry was not obtained.

## Unattended night run

Run the default six-hour schedule with:

```console
npm run night
```

The defaults are a six-hour wall-clock duration, a 15-minute start-to-start cycle interval, and at most 25 cycles. Override them explicitly, for example `npm run night -- --duration 2m --interval 5s --max-cycles 2`. Each cycle starts from a fresh target copy and uses the same literal README, timeout, stuck-point, Tirion proposal/review, clean retry, and timing flow as `npm run demo`. A timestamped heartbeat is appended every 60 seconds and at cycle boundaries. The parent state is checkpointed after each cycle; `npm run resume` resumes an interrupted child cycle or starts the next cycle without replaying completed cycles. If `--max-cycles` is reached before the duration, the run stops rather than waiting artificially and the report states that it ended early.

**Windows unattended-run warning:** plug the laptop into power, keep the lid open, and turn sleep off for the run. The process cannot keep running through Windows sleep or shutdown.

## Agent roles and safety boundaries

- **Ghost Runner** -> hands timestamped command/error evidence to **Fixer/Reviewer**.
- **Fixer/Reviewer** -> calls Tirion headlessly with `tirion --prompt` for each fix proposal and independent review. Omega orchestrates those workers and the deterministic steps; only reviewed, allowlisted README edits to the bundled sample can be applied automatically.
- No automatic commit, push, or merge occurs. Review changes and accept them explicitly.
- For any target other than the hash-pinned bundled sample, Docker unavailable means target execution is refused with exit 125; there is no native fallback. The sample-only mode implements an exact command allowlist and direct `node index.js` launch after verifying the manifest and entrypoint hashes. Shell commands are parsed from README code blocks; inspect the target and its setup instructions before running.

## SonarQube PR policy

SonarQube Cloud quality gate passed on `main` with **0 issues** and **0.0% duplications**, verified Dec 18. Recheck the dashboard after each future analysis; do not infer that a later analysis passed from this historical result. No automatic merge or ready-for-review action is implemented.

## AI/tool disclosure

Tirion was the main build tool used to create and review this project. Gus and Muse helped with planning, prompt design, and guidance. Omega Core, Omega SDK, and Omega Memory provide the agent platform. Human review is required for proposed target changes.
