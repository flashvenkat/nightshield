# NightShield — Hackathon Demo Script (< 3 Minutes)

**Tagline:** You sleep. We secure.  
**Team:** NightChill (WeMakeDevs Night Shift Hackathon)  
**Target runtime:** ~2 minutes 45 seconds

---

## 0:00 – 0:25 | Hook & Problem
- **Visual:** Split screen — developer sleeping vs. SonarCloud reliability/security findings landing on `main`.
- **Narration:**
  "Code ships around the clock, and subtle bugs slip into `main` overnight. By morning, CI is red and engineers spend hours triaging. Meet **NightShield** — *You sleep. We secure.* A fail-closed, evidence-backed overnight remediation system built with Omega, Tirion, and SonarQube Cloud."

## 0:25 – 1:10 | Hybrid Omega + Tirion Architecture & Security Boundaries
- **Visual:** Architecture diagram in `README.md` + `src/agent-collaboration.ts` & `src/chatgpt-oauth-broker.ts`.
- **Narration:**
  "NightShield orchestrates four Omega agents with synchronous durable checkpoints:
  1. **Sentinel** uses local Ollama (`qwen2.5-coder:7b-instruct-q4_K_M`, `OLLAMA_NO_CLOUD=1`) to discover and prioritize Sonar issues.
  2. **Engineer** runs Tirion (`gpt-5.6-luna`) inside a `systemd-run` + Bubblewrap sandbox (`PrivateNetwork=yes`, `--clearenv`, `--tmpfs /home`) over a `0700` Unix domain socket—so OAuth credentials never enter the worker.
  3. **Verification** enforces `checkDiff` single-file bounds and runs isolated snapshot tests.
  4. **Reporter** builds a morning handover and static CSP-locked dashboard."

## 1:10 – 1:55 | Live Proof: 6-Hour Unattended Run, Crash Recovery & SonarCloud
- **Visual:** Terminal showing `test/agent-collaboration-crash.test.ts` (`SIGKILL` + resume without replay), `PUBLIC_SIX_HOUR_EVIDENCE.md` (`24/24` cycles, `6.0000h`, `4/40` OAuth requests), and `flashvenkat_nightshield` SonarCloud dashboard (`OK`, `46` -> `15` issues, `86.59%` Vitest coverage).
- **Narration:**
  "Overnight automation must survive crashes without repeating work. When we `SIGKILL` NightShield mid-workflow, Omega checkpoints resume from the last completed superstep without replaying discovery. In our genuine six-hour unattended run, NightShield completed all 24 cycles (`6h 0m 0s`), remediated `src/status.ts` in Cycle 1, monitored Cycles 2–24 without repeating completed work, and used only 4 of its 40-request OAuth budget. On SonarCloud, NightShield's `main` branch passes its Quality Gate with open issues reduced from 46 to 15 and 86.59% Vitest coverage."

## 1:55 – 2:30 | Morning Report & Static Dashboard
- **Visual:** Open `SIX_HOUR_DASHBOARD.html` and `SIX_HOUR_HANDOVER.md`.
- **Narration:**
  "In the morning, the engineer opens a single static, zero-script dashboard and Markdown handover. It clearly labels live vs. historical vs. simulated data, shows agent activity, candidate diffs, test results, runtime duration, provider usage, and pending human approvals—never auto-merging without review."

## 2:30 – 2:45 | Close
- **Visual:** NightShield title card (`You sleep. We secure.`) + GitHub repository URL.
- **Narration:**
  "NightShield: *You sleep. We secure.* Thank you."
