# NightShield — Hackathon Demo Script & Recording Guide (< 3 Minutes)

**Tagline:** You sleep. We secure.  
**Team:** NightChill (WeMakeDevs Night Shift Hackathon)  
**Target runtime:** ~2 minutes 45 seconds (1080p, 30 fps)

---

## Pre-Recording Setup

### 1. Browser Tabs (Open Before Recording)
1. **Tab 1:** GitHub Repository (`https://github.com/flashvenkat/nightshield`)
2. **Tab 2:** SonarCloud Dashboard (`https://sonarcloud.io/project/overview?id=flashvenkat_nightshield`)
3. **Tab 3:** Static Six-Hour Dashboard (`file:///.../SIX_HOUR_DASHBOARD.html`)

### 2. Terminal Window (`cd /home/mrush/projects/nightshield`)
Pre-stage a clean terminal with large readable font (`16pt+`) and run:
```bash
clear
```

---

## Shot-by-Shot Recording Sequence

### 0:00 – 0:25 | Hook & Architecture Overview
- **Screen:** **Tab 1** (`README.md` Mermaid architecture diagram on GitHub).
- **Narration:**
  "Code ships around the clock, and subtle bugs slip into `main` overnight. Meet **NightShield** — *You sleep. We secure.* NightShield is a fail-closed, evidence-backed overnight remediation platform built with **Omega**, **Tirion**, **Local Ollama**, **ChatGPT OAuth**, and **SonarQube Cloud**."

### 0:25 – 1:05 | Hybrid Isolation & Security Boundaries
- **Screen:** Switch to **Terminal** and show the key isolation & broker files:
```bash
sed -n '1,35p' src/chatgpt-oauth-broker.ts
```
- **Narration:**
  "NightShield orchestrates four Omega agents with synchronous durable checkpoints: **Sentinel** uses local Ollama (`qwen2.5-coder:7b-instruct-q4_K_M`, `OLLAMA_NO_CLOUD=1`) for lightweight triage; **Engineer** runs Tirion (`gpt-5.6-luna`) inside `systemd-run` + Bubblewrap (`PrivateNetwork=yes`, `--clearenv`, `--tmpfs /home`) communicating over a `0700` Unix domain socket so OAuth credentials never enter the worker; **Verification** enforces single-file `checkDiff` bounds and isolated snapshot tests; and **Reporter** builds a static, script-free morning handover."

### 1:05 – 1:50 | Crash Recovery & Six-Hour Unattended Proof
- **Screen:** Stay in **Terminal** and run the real-process `SIGKILL` crash-and-restart proof, then show the sanitized 6-hour summary:
```bash
npx vitest run test/agent-collaboration-crash.test.ts
head -n 25 PUBLIC_SIX_HOUR_EVIDENCE.md
```
- **Narration:**
  "Overnight automation must survive crashes without repeating work. Here we `SIGKILL` NightShield mid-workflow after Sentinel completes—when a fresh process resumes, Omega checkpoints continue straight to Engineer without repeating discovery. In our genuine six-hour unattended run, NightShield completed all 24 cycles (`6h 0m 0s`), remediated `src/status.ts` in Cycle 1, monitored Cycles 2 through 24 without repeating completed work, and used only 4 of its 40-request OAuth budget."

### 1:50 – 2:20 | SonarCloud Quality Gate & Vitest Coverage
- **Screen:** Switch to **Tab 2** (SonarCloud `flashvenkat_nightshield` overview) and optionally show Terminal `npm run test:coverage` summary (`86.93%`).
- **Narration:**
  "On SonarCloud, NightShield's `main` branch passes its CI-based Quality Gate with Triple-A ratings (`A` Reliability, `A` Security, `A` Maintainability)—0 bugs, 0 vulnerabilities, 0 code smells, 2.2% duplication, 86.4% LCOV coverage (91.5% on new code), and 801 passing tests."

### 2:20 – 2:45 | Morning Dashboard & Human Approval Close
- **Screen:** Switch to **Tab 3** (`SIX_HOUR_DASHBOARD.html`), scroll through the `LIVE` provenance badge, runtime duration, and `Pending human approvals: src/status.ts`, then end on **Tab 1** (GitHub repo).
- **Narration:**
  "In the morning, the engineer opens a CSP-locked, zero-script static dashboard and Markdown handover (`SIX_HOUR_HANDOVER.md`) showing live vs. historical provenance, runtime duration, and pending human approvals—never auto-merging without explicit review. NightShield: *You sleep. We secure.*"
