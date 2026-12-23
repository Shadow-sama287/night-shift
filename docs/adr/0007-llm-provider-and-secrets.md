# ADR-0007: LLM Provider and Secret Handling for Omega Agents

- **Status:** Accepted (Q7)
- **Context:** Night Shift runs two different AI layers: **Tirion** (for code editing, using its own provider configuration) and **Omega** agents (Inspector classification and Handover Bot Morning Report commentary).
- **Decision:**
  1. Use Omega's built-in `google:` / `gemini:` provider (backed by Google Gemini API via `GEMINI_API_KEY` or `GOOGLE_API_KEY`, defaulting in `omega-core` to `google:gemini-3-flash` or explicitly pinned to `google:gemini-2.5-flash` / `google:gemini-2.5-flash-lite` for lowest cost).
  2. Note that **Google AI Pro** is a consumer subscription, *not* an API key; use a Google AI Studio API key (`GEMINI_API_KEY`).
  3. Keep Tirion's own provider configuration separate.
  4. Load `GEMINI_API_KEY` and `SONAR_TOKEN` from `.env` (git-ignored) at process start; never print or log secret values; rely on Omega's built-in `child-env-scrub` (which strips `GEMINI_API_KEY`, `GOOGLE_API_KEY`, `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `AZURE_OPENAI_API_KEY` from child environments) when spawning workers.
  5. Even if `GEMINI_API_KEY` hits a rate limit or fails, the Handover Bot falls back cleanly to the deterministic Morning Report template and the Inspector can use deterministic rule-based classification as a backup.
- **Consequences:** Very low token cost across a 6-hour run (Inspector runs once per snapshot/new issue; Handover Bot runs once at handover, ~a few thousand tokens total).
