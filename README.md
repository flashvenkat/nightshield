# NightShield

[![NightShield CI](https://github.com/flashvenkat/nightshield/actions/workflows/ci.yml/badge.svg)](https://github.com/flashvenkat/nightshield/actions/workflows/ci.yml)
[![Quality Gate Status](https://sonarcloud.io/api/project_badges/measure?project=flashvenkat_nightshield&metric=alert_status)](https://sonarcloud.io/project/overview?id=flashvenkat_nightshield)

> **You sleep. We secure.** — Team NightChill (WeMakeDevs Night Shift Hackathon)

NightShield is a fail-closed, evidence-backed overnight code-security and quality remediation system built with **Omega** (`@future-agi/omega-core`), **Tirion**, **Local Ollama**, **ChatGPT `openai_codex` OAuth**, and **SonarQube Cloud**.

Instead of trusting an autonomous agent with host credentials or direct `main`-branch pushes, NightShield runs each remediation inside an isolated `systemd-run` + Bubblewrap sandbox, enforces durable run-wide request budgets, verifies every candidate in an isolated Git worktree, and delivers a static CSP-locked morning dashboard and Markdown handover for human approval.

---

## Architecture

```mermaid
flowchart LR
    S["Sentinel Agent<br/>(Omega + Local Ollama Qwen 2.5 Coder 7B)"] --> E["Engineer Agent<br/>(Isolated Tirion in systemd + bwrap)"]
    H["Host UDS Brokers<br/>(ChatGPT OAuth + DurableRequestBudget)"] <-->|"0700 Unix Socket<br/>(No host creds in worker)"| E
    E --> V["Verification Agent<br/>(checkDiff + Isolated Snapshot Tests)"]
    V --> R["Reporter Agent<br/>(Morning Handover + Static HTML Dashboard)"]
```

### Key Modules

- **Four-Agent Omega Collaboration ([src/agent-collaboration.ts](src/agent-collaboration.ts)):** Orchestrates **Sentinel → Engineer → Verification → Reporter** via `@future-agi/omega-core` (`AgentWorkflowRunner`, `durability: 'sync'`) with durable checkpoints and permanent handoff claims.
- **Hybrid Runtime & Host-Side Credential Isolation:**
  - **Local Ollama ([src/local-ollama-relay.ts](src/local-ollama-relay.ts), [src/local-ollama-broker.ts](src/local-ollama-broker.ts), [src/ollama-tool-adapter.ts](src/ollama-tool-adapter.ts)):** Powers lightweight Omega Sentinel triage (`qwen2.5-coder:7b-instruct-q4_K_M`, `OLLAMA_NO_CLOUD=1`, `keep_alive: 0`).
  - **ChatGPT `openai_codex` OAuth ([src/chatgpt-oauth-broker.ts](src/chatgpt-oauth-broker.ts)):** Keeps OAuth credentials strictly on the host (`0600` check, expiry check, immediate halt on 429/401/403) and serves isolated Tirion workers (`gpt-5.6-luna`) over a `0700` Unix domain socket.
  - **FreeLLMAPI (Optional, Disabled by Default) ([src/freellmapi-adapter.ts](src/freellmapi-adapter.ts), [src/freellmapi-broker.ts](src/freellmapi-broker.ts)):** Preserved as an optional adapter with loopback-only enforcement, HTTP 413/429 cooldowns, and paid-fallback blocking.
- **Worker Isolation & Fail-Closed Controls ([src/isolated-tirion-launcher.ts](src/isolated-tirion-launcher.ts), [src/engineer.ts](src/engineer.ts)):** Runs Tirion inside `systemd-run --user` (`PrivateNetwork=yes`, `PrivateUsers=yes`, `Delegate=yes`, `KillMode=control-group`, `SendSIGKILL=yes`) and Bubblewrap (`--unshare-all`, `--disable-userns`, `--clearenv`, `--tmpfs /home`, read-only `/usr`), restricting edits to `task.path` via `checkDiff`. `launchTirionSecurely()` remains fail-closed.
- **Six-Hour Unattended Launcher ([src/nightshield-six-hour-cli.ts](src/nightshield-six-hour-cli.ts)):** Requires explicit `--authorize-six-hour` + `NIGHTSHIELD_AUTHORIZE_SIX_HOUR=1` + OS `flock`; enforces run-wide budgets (`40` OAuth / `80` Ollama requests) and never auto-merges.
- **Static Dashboard & Morning Handover ([src/evidence-dashboard.ts](src/evidence-dashboard.ts), [src/morning-handover.ts](src/morning-handover.ts)):** CSP-locked (`default-src 'none'`), script-free HTML and Markdown reports distinguishing `simulated`, `historical`, and `live` data.

---

## Setup & Offline Verification

```bash
npm ci
cp .env.example .env   # Optional; never commit .env or credentials
npm run typecheck
npm test
```

- **Default test suite & coverage:** Runs offline fixtures and real-process crash/recovery tests (`793` passed, `14` opt-in integration tests skipped). Run `npm run test:coverage` for Vitest V8 LCOV reporting (`86.59%` statements/lines, `85.27%` branches, `93.54%` functions; `coverage/lcov.info`).
- **Real-process crash-and-restart proof:** `npx vitest run test/agent-collaboration-crash.test.ts` (sends `SIGKILL` after Sentinel completes, resumes in a fresh process, and verifies discovery is not repeated).

---

## Verified Evidence & SonarCloud Scope

- **Six-Hour Unattended Run (`nightshield-6h-1797609692780`):** Completed `6.0000` hours (`2026-12-18T16:01:32.807Z` → `2026-12-18T22:01:32.819Z`, `24 / 24` cycles, `4 / 40` OAuth requests, `0` failures) on an isolated synthetic workload. See [PUBLIC_SIX_HOUR_EVIDENCE.md](PUBLIC_SIX_HOUR_EVIDENCE.md), [SIX_HOUR_TIMELINE.jsonl](SIX_HOUR_TIMELINE.jsonl), [SIX_HOUR_HANDOVER.md](SIX_HOUR_HANDOVER.md), and [SIX_HOUR_DASHBOARD.html](SIX_HOUR_DASHBOARD.html).
- **SonarCloud Quality Gate (`flashvenkat_nightshield` on `main`):** Analysis `3eff441e-22b0-4904-ae46-2a9e00f7ce9e` (`e31f3ad`, Automatic Analysis) is **Passing (`OK`)** with `15` open issues (down from `46`: `9` bugs, `4` vulnerabilities, `2` code smells, `0` security hotspots) and `3.0%` overall duplication (`2.3%` on new code). [sonar-project.properties](sonar-project.properties) configures `flashvenkat_nightshield` with `coverage/lcov.info` while excluding `.omega/**`, `.tirion/**`, model binaries, `.env*`, and static HTML evidence dashboards without weakening quality rules. Historical `OK` quality gate evidence on `flashvenkat_nightshield-sandbox` ([DAY_1_REPORT.md](DAY_1_REPORT.md)) applies to that sandbox repository only.

---

## Security Boundaries

- Never commit `.env`, `.omega/`, `.tirion/`, or credentials.
- No automatic pushing or merging to `main`; all verified candidates are retained in isolated worktrees for human approval.
- Do not modify NEXUS or weaken SonarCloud quality rules.

Licensed under Apache-2.0.
