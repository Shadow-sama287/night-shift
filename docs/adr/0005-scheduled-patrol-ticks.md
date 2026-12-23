# ADR-0005: Cookbook 41 Scheduled Patrol Ticks for the 6-Hour Window

- **Status:** Accepted (Q5)
- **Context:** With roughly 20–30 Sonar issues, the fix queue may drain in 1–2 hours. Fake `sleep()` loops or invented refactors undermine honesty and the Morning Report bonus.
- **Decision:**
  1. Use Omega's Cookbook 41 scheduled-agent pattern (`SqliteDurableRunStore` + `DurableRunDueTaskScheduler`) to drive durable, once-per-window patrol ticks across the 6-hour window.
  2. Configure tick cadence via `TICK_MINUTES` (`30` for the real 6-hour run, `2` for dry runs).
  3. After the fix queue empties, run only **read-only** secondary audits on ticks:
     - Re-poll SonarQube Cloud API snapshot & `git fetch origin main`
     - Re-run `npx tsc --noEmit`, CLI/dashboard smoke tests, and `doctor`
     - Docs-drift audit (`USAGE` / routes vs `README.md`)
     - Read-only `npm outdated` and `npm audit`
     - Skipped-issue postmortems from `runs/attempts.jsonl`
     - Commit trailer audit (`Sonar-Issue` / `Sonar-Rule` vs `runs/issues.snapshot.json`)
  4. **No Option C** (no second target repo, no unsolicited refactors or code churn).
- **Consequences:** `SqliteDurableRunStore` uses Node's built-in `node:sqlite` (`@future-agi/omega-core@1.5.0`, zero native npm modules). Windows/Node 24 read/write/restart behavior will be confirmed in the spike.
