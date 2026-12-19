# Timed demo script (under 3 minutes)

This is a presenter run-of-show, not a claim that every command finishes live inside three minutes. Prepare the evidence by running the commands below first; show their real output and files without editing timestamps or omitting failures. If a live run overruns, say so and use the genuine saved run artifacts.

## Prepare real evidence

On Windows PowerShell with Node 22.24 and the configured Tirion CLI:

```powershell
npm.cmd run demo
npm.cmd run pull-the-plug
npm.cmd run night -- --duration 2m --interval 0ms --max-cycles 2
```

Keep each printed run ID. The demo writes proposal/review prompts, run events, and `morning-report.md` under `runs/<demo-id>/`; the night run writes its aggregate report under `runs/<night-id>/`. The pull-the-plug test prints its TAP result and leaves checkpoint logs under `runs/`. Do not claim the timed night run lasted two minutes if it stopped early at its cycle cap; read its report's actual elapsed time and stop reason.

## 2:55 presenter sequence

- **0:00–0:15 — Setup and guardrails:** show `node -v` (`v22.24.0`), the main commit, and that the project stores no paid model API key. State that Omega executes deterministic steps and Tirion supplies proposal/review reasoning.
- **0:15–0:40 — Tirion builds the bounded fix:** open the saved proposal/review prompt files and the `fixer.reviewed` events. Show that Tirion proposed only the evidence-backed README change and the review approved it; no automatic merge occurs.
- **0:40–1:10 — Ghost gets stuck:** show actual `runner.stuck` lines from the demo `run.log` (dead setup link, missing start script, and missing `.env`).
- **1:10–1:40 — Fresh retry succeeds:** show `retry.clean-sandbox.created`, the successful retry command, and the measured before/after line from that demo's morning report. If the baseline did not succeed, read “not achieved” as recorded.
- **1:40–2:05 — Pull-the-plug recovery:** show the `npm.cmd run pull-the-plug` TAP pass and the resumed-run log proving the persisted completed step/cycle was not repeated.
- **2:05–2:35 — Night report:** open the real short-run night `morning-report.md`; point out requested vs actual duration, cycle count, heartbeat log, stuck points, fixes, before/after timing, and any human attention. Explain an early max-cycle stop exactly as the report does.
- **2:35–2:55 — SonarQube:** refresh the `main` quality-gate page and show **Passed**, **0 issues**, **0.0% duplications**, verified Dec 18. If the dashboard no longer shows that result, report its current state instead of reusing the historical claim.

## Display commands

Use the actual IDs printed by the commands above:

```powershell
Get-Content "runs/<demo-id>/run.log"
Get-Content "runs/<demo-id>/morning-report.md"
Get-Content "runs/<night-id>/run.log"
Get-Content "runs/<night-id>/morning-report.md"
```

The 2:55 is the planned narration time. Running the preparation commands, especially Tirion workers and the timed night run, is separate and must not be represented as taking 2:55 unless measured wall-clock time confirms that.
