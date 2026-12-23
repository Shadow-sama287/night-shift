# Night Shift — Code Janitor with an Attitude

Autonomous overnight SonarQube remediation powered by **Omega** (Future AGI), **Tirion** (Sonar), and **SonarQube Cloud**, built for the WeMakeDevs Night Shift Hackathon.

Night Shift cleans up open SonarQube issues in an isolated clone of [`goal-tracker-2027`](https://github.com/Shadow-sama287/goal-tracker-2027), survives abrupt `SIGKILL` crashes without repeating committed work, runs durable Cookbook 41 patrol audits for the full 6-hour shift window, opens a Draft PR on `night-shift` (never `main`), and writes a brutally honest, fact-locked Morning Report in the persona of an exhausted night-shift sysadmin.

## Architecture

```text
                       +-----------------------------+
                       |   SonarQube Cloud Web API   |
                       | (main open issues + QGate)  |
                       +--------------+--------------+
                                      | snapshot
                                      v
+-----------------------------------------------------------------------------+
|                    Omega Workflow (src/workflow.ts)                         |
|           Atomic checkpoints -> runs/workflow-checkpoint.json               |
|                                                                             |
|  [1. Snapshot] ---> [2. Agent 1: Grumpy Inspector] (google:gemini-2.5-flash)|
|                             | prioritizes mechanical fixes first,           |
|                             | flags src/cli.ts security fixes for review    |
|                             v                                               |
|                     [3. Agent 2: Reluctant Fixer]                           |
|                             | isolated clone: ../goal-tracker-2027-fixer    |
|                             | branch: night-shift (NEVER main)              |
|                             | invokes tirion.exe headless (scrubbed env)    |
|                             | verifies: protected-paths + tsc + CLI + HTTP  |
|                             | commits with Sonar-Issue & Sonar-Rule trailers|
|                             | ledger: runs/attempts.jsonl (2-strike skip)   |
|                             v                                               |
|                     [4. Cookbook 41 Scheduled Patrol]                       |
|                             | SqliteDurableRunStore (node:sqlite)           |
|                             | + DurableRunDueTaskScheduler (TICK_MINUTES)   |
|                             | read-only audits: Sonar poll, origin/main     |
|                             | drift, tsc/smoke/doctor, npm outdated/audit,  |
|                             | docs-drift, commit-trailer audit              |
|                             v                                               |
|                     [5. Agent 3: Passive-Aggressive Handover Bot]           |
|                             | computes runs/morning-report.facts.json       |
|                             | strict zero-digit {{token}} LLM verification  |
|                             | + first-class deterministic fallback          |
|                             v                                               |
|                     [6. Draft PR on night-shift] (gh pr create --draft)     |
+-----------------------------------------------------------------------------+
```

## How Omega, Tirion, and SonarQube Work Together

- **SonarQube Cloud** supplies the ground-truth open issue snapshot (`runs/issues.snapshot.json`) and Quality Gate status on `main`. Night Shift never weakens the Quality Gate or modifies `sonar-project.properties` or `.github/` workflows (enforced by the protected-paths guard).
- **Omega (`@future-agi/omega-core`)** orchestrates the 3-agent workflow (`createOmega`, `defineWorkflow`, atomic `onEvent` checkpoints, `resumeWorkflow`), drives durable Cookbook 41 patrol ticks (`SqliteDurableRunStore` on Node 24's built-in `node:sqlite` + `DurableRunDueTaskScheduler`), powers the Inspector & Handover Bot Gemini calls (`google:gemini-2.5-flash`), and scrubs credentials from child environments (`stripProviderCredentialEnv`).
- **Tirion (`tirion.exe`)** executes headless code edits inside the isolated Fixer clone (`--mode build --access workspace --shell-sandbox required --format result-json --timeout 180 --max-model-requests 15 --ephemeral`), after which the local verifier gates every commit.
- **Git commits on `night-shift`** carrying `Sonar-Issue:` and `Sonar-Rule:` trailers are the sole source of truth for "done", making crash recovery deterministic.

## Setup

Requires **Node.js >= 22.18** (tested on Windows 11 + Node 24.13), **Git**, **GitHub CLI (`gh`)**, and **Tirion**.

```powershell
npm install
Copy-Item .env.example .env
# Fill in GEMINI_API_KEY, SONAR_TOKEN, SONAR_ORG, SONAR_PROJECT_KEY in .env
# Configure a Tirion provider if not yet configured:
tirion auth
```

## Commands

| Command | Purpose |
| --- | --- |
| `npm run preflight` | Phase 0 environment & SQLite SIGKILL durability probe (`runs/preflight.json`). |
| `npm run shift:dry` | Fast local dry run (`TICK_MINUTES=2`, `SHIFT_HOURS=0.1`, no remote push/PR). |
| `npm run shift` | Full unattended overnight run (default 6 hours, 30-minute Cookbook 41 patrol ticks). |
| `npm run report` | Standalone Morning Report generator (`runs/morning-report.md`, `morning-report.wav` spoken briefing, `morning-report.html` console, and `morning-report.facts.json`; pass `--fallback` or `--no-audio` as needed). |
| `npm run pr:heal` | Post-PR SonarCloud Quality Gate inspector & self-heal loop (fetches remaining open PR issues, runs Inspector + Tirion Fixer, pushes follow-up commits to `night-shift`). |
| `npm run test:crash` | Automated Pull-the-Plug SIGKILL crash & resume verification test. |
| `npm run prepare-logs` | Copies `runs/` artifacts into `runs/submitted/` and fails if any secret or `.env` prefix is detected. |
| `npm run typecheck` | Runs `tsc --noEmit` in strict mode. |

## Observed 6-Hour Run & Honest Limitations

- **6-hour unattended run (`2026-12-23 04:10:11Z → 10:11:43Z`, `6h 01m 31s`):** Started from a 44-issue SonarQube Cloud snapshot on `goal-tracker-2027` `main` (`c607b0b`), landed **32 verified Tirion fix commits** (`7d89a51` .. `1c3f6c3`), completed **11 / 11** scheduled 30-minute Cookbook 41 patrol ticks with zero unplanned crashes, and opened Draft PR #1 (`goal-tracker-2027#1`).
- **Post-shift PR self-heal (manually triggered after the 6-hour window):** Draft PR #1 resolved 41 of 44 issues but initially failed SonarQube Cloud's Quality Gate on 3 `tssecurity:S8707` path-traversal issues (`src/cli.ts`, `src/safety.ts`). After the 6-hour run ended, `npm run pr:heal` was built and triggered manually, producing **10 additional Tirion commits** (`81acef7` .. `fa237ea`, for **42 Tirion commits total**).
- **Final `tssecurity:S8707` patch (`79eadea`):** Because Tirion's `pr:heal` attempts still wrapped errors in a custom `fail(...)` helper instead of SonarCloud's exact `fs.realpathSync(...)` + `throw new Error(...)` pattern, **1 final patch commit (`79eadea`)** was applied directly by the developer's coding agent (not Tirion). That turned PR #1's SonarQube Cloud Quality Gate green (`OK`, 0 open PR issues, all A ratings). Both `pr:heal` and the canonical `tssecurity:S8707` prompt guidance are now integrated into the repo for future runs.
- **Known limits:** SonarQube Cloud Automatic Analysis evaluates `main` and Pull Requests (not unpushed commits on `night-shift` overnight), so fixes are locally verified during the shift and Sonar-confirmed when the Draft PR is analyzed.

## Running the Pull-the-Plug Test

```powershell
npm run test:crash
```

The automated test creates an isolated fixture Git repo and clone in the OS temp folder, starts a real Omega workflow child process, sends `SIGKILL` mid-fix after Issue 1 commits and Issue 2 dirties the working tree, restarts the workflow, and asserts:

1. Dirty tracked & untracked files from the killed attempt are cleaned (`git reset --hard HEAD && git clean -fd`).
2. The mid-attempt crash is detected and recorded in `runs/attempts.jsonl`.
3. Already-committed work (Issue 1) is never repeated.
4. Remaining steps (Issue 2, Cookbook 41 patrol tick, and Morning Report) finish cleanly.

## Tools Used (Hackathon Disclosure)

Per Night Shift Hackathon rules:
- **Tirion** (by Sonar) — headless coding agent for automated remediation inside the Fixer clone.
- **Omega** (by Future AGI) — durable multi-agent workflow, SQLite scheduler, and credential scrubbing.
- **Antigravity CLI** — AI coding assistant used during development and verification of this repository.

## License

MIT — Copyright (c) 2026 Karan Chavan. See [LICENSE](LICENSE).
