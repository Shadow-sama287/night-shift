# ADR-0001 & ADR-0002: Target Repo, Chore, and Core Workflow

- **Status:** Accepted (baseline context from `docs/HANDOFF.md` and prior Q1–Q2 decisions)
- **Context:** Night Shift must run both **Tirion** (Sonar) and **Omega** (Future AGI) unattended for at least 6 hours on a real, non-employer codebase built during the hackathon window, with a passing Quality Gate on `main` and a pull-the-plug resume demo.
- **Decision:**
  - Use `goal-tracker-2027` (public TypeScript/Node 22+ repo) as the target codebase.
  - Use the **Code Janitor with an Attitude** concept: a 3-agent Omega workflow (Inspector → Fixer → Handover Bot) focused on SonarQube issue remediation.
  - Never weaken the SonarQube Cloud Quality Gate or touch CI/Sonar configuration files from the automated Fixer.
- **Note:** Detailed Q1–Q2 prompt wording preceded the current transcript; only decisions explicitly confirmed in `docs/HANDOFF.md` and later Q3–Q7 answers are recorded here.
