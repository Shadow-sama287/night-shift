# Project Handoff: Night Shift Hackathon (WeMakeDevs × Sonar × Future AGI)

## 1. Objective & Timeline

- **Event:** Night Shift Hackathon (online, WeMakeDevs)
- **Window:** Dec 17, 2026 (12:01 AM IST) – **Dec 23, 2026 (11:59 PM IST)**
- **Developer:** Karan Chavan (Kevin) — GitHub: `Shadow-sama287`
- **Target Categories:**
  1. **Best Morning Report Bonus** (AirPods 5 per team member): Must be clear, useful, **honest about what went wrong**, and **fun to read** (going for a **sarcastic, slightly rude, exhausted night-shift sysadmin** persona).
  2. **Best Social Media Post Bonus** (Keychron mechanical keyboard): Will post on **X** and **LinkedIn** before deadline tagging:
     - X: `@SonarSource`, `@FutureAGI_`, `@WeMakeDevs`
     - LinkedIn: Sonar, Future AGI, WeMakeDevs
  3. **Core 100-Point Rubric:** Strong integration where **Omega** invokes **Tirion** (`tirion --prompt`) and respects **SonarQube** checks.

---

## 2. Mandatory Stack & Requirements

To qualify for any prize, the project must use **both** tools on a real, non-employer codebase created during the hackathon:

- **Tirion (by Sonar):** Free coding agent (desktop + terminal apps) with built-in SonarQube checks (`/config vortex`), sandboxing, and secret masking. Supports non-interactive execution via `tirion --prompt`.
- **Omega (by Future AGI):** Open-source framework (Apache-2.0, Node.js ≥ 22.18 / TypeScript or Python) for long-running, crash-resilient multi-agent workflows.
  - Install CLI: `npm i -g @future-agi/omega`
  - Install SDKs: `npm install @future-agi/omega-core @future-agi/omega-sdk @future-agi/omega-memory` _(never install anything from the `@omega` scope)_
  - Reference cookbook examples in `github.com/future-agi/omega`: `39-crash-safe-workflow`, `41-nightly-scheduled-agent`, `52` (running a coding agent as a worker).
- **SonarQube Cloud:** Public GitHub repo connected to SonarQube Cloud with a **passing Quality Gate** on `main` (do not weaken the gate).
- **Hard Verification Gates:**
  1. **6-hour unattended run:** Agents run autonomously for at least 6 consecutive hours during the hackathon with timestamped logs saved in `runs/`.
  2. **Pull-the-plug test:** Stop the process mid-job and restart it; agents must resume from the last saved step on disk without repeating completed work.
  3. **Deliverables:** Public GitHub repo (with `README.md`, license, no secrets), SonarQube Cloud project link, 6-hour run log, demo video (≤ 3 minutes showing Tirion + SonarQube, agents working, and pull-the-plug test), feedback form, and X + LinkedIn post links.

---

## 3. Recommended Project Concept (Ready to Lock In or Pivot)

**Concept:** _Code Janitor with an Attitude_ (Tech Debt & SonarQube Night Crew — or alternatively Dependency Night Watch / Docs Drift Fixer).

**3-Agent Omega Workflow:**

1. **The Grumpy Inspector (Agent 1):** Scans the target repo for open SonarQube issues / tech debt (or outdated packages / doc drift), classifies them into safe automated fixes vs. "not touching this at 3 AM."
2. **The Reluctant Fixer (Agent 2):** Iterates through safe items, calls `tirion --prompt` to apply fixes, re-runs tests/SonarQube checks, and commits only when checks pass. **Persists step-level state to disk after every item** for crash recovery and writes timestamped entries to `runs/night-shift.log`.
3. **The Passive-Aggressive Handover Bot (Agent 3):** Reads `runs/night-shift.log` (including crashes, restarts, failed checks, and files fixed twice) and generates the **Morning Report**—funny, sarcastic, slightly rude, brutally honest about failures, and genuinely useful for the morning review.

---

## 4. What Needs to Happen Next (For Claude to Help With)

1. **Finalize the chore** (Tech Debt/SonarQube Cleanup vs. Dependency Night Watch vs. Docs Drift Fixer) and pick the target repo.
2. **Scaffold the project** in Node.js/TypeScript (Windows 11 dev environment; Node.js, Git, VS Code available) using `@future-agi/omega-core`, `@future-agi/omega-sdk`, and `@future-agi/omega-memory`.
3. **Design crash-safe state persistence** (`state.json` or Omega memory) + structured timestamped logging in `runs/`.
4. **Integrate `tirion --prompt`** and SonarQube API/checks cleanly inside Agent 2.
5. **Craft the Morning Report template & prompt** so it nails the sarcastic, honest, genuinely useful tone (Markdown + optional Discord/Slack webhook or 1-page dashboard).
6. **Plan the 3-minute demo video script** (showing Tirion + SonarQube, agents running, pull-the-plug test, and the Morning Report) and **draft the X + LinkedIn posts** to win the Keychron keyboard.

---

## 5. Relevant Resources

- **Tirion Docs:** https://www.tirioncode.com/docs/
- **Hackathon Page:** https://www.wemakedevs.org/hackathons/nightshift
- **Omega Repo:** https://github.com/future-agi/omega
