# ADR-0004: Local Per-Fix Verification and End-of-Shift Draft PR

- **Status:** Accepted (Q4)
- **Context:** SonarQube Cloud Automatic Analysis analyzes only the default branch (`main`) and pull requests — it does **not** analyze non-PR branches like `night-shift`. Switching to CI-based branch analysis would require disabling Automatic Analysis and editing workflow files/secrets.
- **Decision:**
  1. Overnight per-fix verification is **local**: `npx tsc --noEmit`, CLI and dashboard smoke tests, protected-paths check, and Tirion's built-in SonarQube checks if they run headless (to be verified in the spike).
  2. At the start of the run, snapshot open `main` issues via the SonarQube Cloud API into `runs/issues.snapshot.json`. The API token comes from `.env` and is **never logged**.
  3. Pass Tirion the rule, file path, and message per issue, explicitly instructing it to re-read the file because line numbers go stale after earlier fixes.
  4. At the very end of the shift, push `night-shift` (never `main`) and open a **draft PR** with `gh`. If push or PR creation fails, log the error and do **not** fail the run.
  5. The Morning Report explicitly distinguishes **Sonar-confirmed** fixes from **locally verified only** fixes.
- **Consequences:** Zero changes to SonarQube Cloud settings or CI workflows are required. Authoritative SonarQube re-analysis happens on the draft PR / post-merge `main`.
