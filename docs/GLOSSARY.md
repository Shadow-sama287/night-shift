# Glossary — Night Shift

Canonical terms used across the Night Shift autonomous SonarQube remediation pipeline.

- **Target repo (`goal-tracker-2027`)**: The public TypeScript/Node 22+ repository analyzed by SonarQube Cloud that Night Shift cleans up overnight.
- **Fixer clone**: A dedicated, separate `git clone` of `goal-tracker-2027` owned exclusively by Night Shift. All `git reset --hard` and `git clean -fd` operations run only inside this clone, never in the developer's working copy.
- **`night-shift` branch**: The working branch inside the Fixer clone where all automated fix commits land. Night Shift never pushes directly to `main`.
- **Source of truth ("done")**: Git commits on the `night-shift` branch carrying `Sonar-Issue: <key>` and `Sonar-Rule: <rule>` trailers. Omega's checkpoint holds only the workflow cursor and summary stats.
- **`runs/` directory**: State, logs, snapshots, and reports stored inside the Night Shift project folder, *outside* the Fixer clone so `git clean -fd` can never wipe them.
- **`runs/issues.snapshot.json`**: Point-in-time snapshot of open SonarQube issues on `main` fetched via the Sonar API at the start of a run.
- **`runs/attempts.jsonl`**: Append-only ledger recording `started` and `finished` events per issue key. A `started` entry without a matching `finished` entry counts as a **crashed attempt**.
- **Two-strike skip ("gave up on this one")**: After 2 crashed or failed attempts for an issue, the Fixer stops retrying it, logs the failure honestly, and carries it into the Morning Report under the "needs your attention" section.
- **`runs/night-shift.log`**: Timestamped structured run log capturing workflow ticks, fix attempts, crashes, restarts, patrol audits, and handover status across the 6-hour unattended run.
- **Inspector (Agent 1)**: Classifies open SonarQube issues from `runs/issues.snapshot.json` into safe automated fixes vs. skipped/human-only items.
- **Fixer (Agent 2)**: Iterates safe issues in the Fixer clone, invokes `tirion --prompt`, runs local verification (`tsc --noEmit`, smoke tests, protected-paths check, and headless Tirion checks if supported), and commits passing fixes with trailers.
- **Handover Bot (Agent 3)**: Reads computed facts from `runs/` and `git log`, generates the sarcastic/honest Morning Report using strict placeholder tokens, and falls back to the deterministic template if verification fails.
- **Cookbook 41 patrol tick**: A durable, once-per-window scheduled task (`TICK_MINUTES`, 30 for real runs / 2 for dry runs) powered by Omega's `SqliteDurableRunStore` (`node:sqlite`) and `DurableRunDueTaskScheduler`. Performs real read-only checks after the fix queue empties instead of fake sleeping.
- **Sonar-confirmed vs. locally verified**:
  - *Sonar-confirmed*: Verified resolved by a SonarQube Cloud analysis (e.g., on the draft PR or after merge to `main`).
  - *Locally verified*: Passed local `tsc --noEmit`, CLI/dashboard smoke tests, and protected-paths checks overnight without an overnight SonarQube re-scan on `night-shift`.
- **Protected-paths check**: Guardrail ensuring the Fixer never modifies forbidden paths (such as CI workflows, `sonar-project.properties`, `.env`, or files outside the Fixer clone).
- **Needs human review**: Flag placed on sensitive fixes (such as path-traversal fixes in `src/cli.ts`) in the Morning Report so the developer inspects them carefully before merging.
- **Placeholder token verification**: Morning Report guard where the LLM may only emit `{{token}}` placeholders (zero raw digits). Code substitutes exact computed facts and falls back to a deterministic Markdown template if the LLM fails twice or is unavailable.
- **Facts sidecar (`runs/morning-report.facts.json`)**: Machine-readable JSON file containing every computed fact used to render and audit `runs/morning-report.md`.
- **Deterministic fallback**: A first-class, tested plain-fact Markdown Morning Report emitted whenever the LLM fails, is unreachable, or violates placeholder verification.
- **`SHIFT ABORTED`**: Opening banner emitted by standalone `npm run report` when logs indicate the shift died before completing its handover step.
