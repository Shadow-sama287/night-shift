# ADR-0003: Git Commits as Source of Truth, Isolated Clone, and Two-Strike Retries

- **Status:** Accepted (Q3)
- **Context:** A 6-hour unattended run with a pull-the-plug restart test must never lose progress, double-fix completed issues, destroy uncommitted developer work, or delete its own logs on cleanup.
- **Decision:**
  1. **Git commits on `night-shift` are the sole source of truth for "done".** Omega's checkpoint stores only the workflow cursor and summary stats.
  2. Every fix commit includes trailers:
     - `Sonar-Issue: <key>`
     - `Sonar-Rule: <rule>` (fallback if issue keys shift after line changes)
  3. The Fixer operates in its **own separate clone** of `goal-tracker-2027`, never the developer's working copy.
  4. All logs, attempts, snapshots, and state live in Night Shift's `runs/` folder **outside** the Fixer clone.
  5. Cleanup uses `git clean -fd` (never `-x`) so ignored files like `.env` are preserved.
  6. Maintain an append-only `runs/attempts.jsonl` with `started`/`finished` entries per issue. An orphaned `started` entry counts as a crashed attempt. After **2** crashed or failed attempts, skip the issue, log it honestly, and surface it in the Morning Report as `"gave up on this one"`.
  7. Path-traversal issues in `src/cli.ts` are fixed (required for Security A) and flagged **`needs human review`** in the Morning Report.
- **Consequences:** Crash recovery is deterministic by reconciling git commit trailers with `runs/attempts.jsonl`. Uncommitted developer work is completely isolated from automated resets.
