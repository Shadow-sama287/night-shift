# ADR-0006: Fact-Locked Morning Report with Placeholder Verification

- **Status:** Accepted (Q6)
- **Context:** The Morning Report must be accurate, brutally honest about failures, and entertaining (sarcastic night-shift sysadmin persona) without ever letting an LLM hallucinate counts, durations, or commit statuses.
- **Decision:**
  1. **Code computes all facts** from `runs/night-shift.log`, `runs/attempts.jsonl`, `runs/issues.snapshot.json`, and git history on `night-shift`, and writes them to `runs/morning-report.facts.json`.
  2. **Persona:** full grumpy, exhausted, slightly rude night-shift sysadmin — no profanity; roasts the code, the hour, and the situation, never the user personally; jokes may only reference events present in the facts JSON.
  3. **Outputs (all three):**
     - `runs/morning-report.md` ordered: TL;DR verdict → Needs your attention → Fixes (Sonar-confirmed vs locally verified) → Crashes & restarts → Patrol & read-only audits → Full timeline/stats
     - Same Markdown mirrored into the draft PR body (when `gh` succeeds)
     - `runs/morning-report.facts.json` audit sidecar
  4. **Strict placeholder verification:** the LLM may only emit `{{token}}` placeholders (zero raw digits anywhere in LLM output; durations and timestamps are tokens too). Unknown tokens fail validation. Retry once with the mismatch list; on second failure or LLM outage, emit the **deterministic plain-fact fallback template** with a note explaining why commentary was skipped.
  5. **Failure resilience:**
     - Provide standalone `npm run report` working purely from `runs/` and git history, opening with **`SHIFT ABORTED`** when the run died early.
     - Handle 0 fixes cleanly; mark fixes `locally verified only (Sonar API unreachable)` if Sonar API fails at handover.
     - Treat the deterministic fallback as a tested, first-class output.
