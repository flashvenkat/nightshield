# NightShield — Hackathon Submission Package

## Project Name & Tagline
**NightShield** — *You sleep. We secure.*  
**Team:** NightChill (WeMakeDevs Night Shift Hackathon)  
**Public GitHub Repository:** https://github.com/flashvenkat/nightshield  
**SonarCloud Project:** https://sonarcloud.io/project/overview?id=flashvenkat_nightshield  
- **SonarCloud `main` Quality Gate:** **Passing (`OK`)** — Analysis `3eff441e-22b0-4904-ae46-2a9e00f7ce9e` (`e31f3ad3c3f35161801339ecc54825fa58122e68`)  
- **Remaining Vulnerability Review (`4` x `Web:S7039`):** All 4 remaining `VULNERABILITY` items are `style-src 'unsafe-inline'` in the 4 static, script-free HTML evidence dashboards (`HISTORICAL_CANDIDATE_DASHBOARD.html`, `SANDBOX_AUDIT_DASHBOARD.html`, `SCHEDULE_AUDIT_DASHBOARD.html`, `SIX_HOUR_DASHBOARD.html`). Each enforces `default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'` with zero `<script>` tags, zero `script-src`, and zero external network requests; preserved unchanged as original evidence.
- **Credential & OAuth Audit:** `git ls-files` contains zero `.env`, `.omega`, `.tirion`, `.pem`, `.key`, or `.sqlite` files (only `.env.example`), zero hardcoded tokens in `src/`/`test/`/`*.md`, and `ChatGPTOAuthBroker` keeps user-authenticated `openai_codex` OAuth credentials strictly on the host (`0600` + `uid` + expiry check, `0700` UDS, model allowlist, immediate halt on 429/401/403).
**GitHub Actions CI (`test` passing on `main`):** https://github.com/flashvenkat/nightshield/actions/runs/50403024860

---

## Submission Description

NightShield is a fail-closed, evidence-backed overnight code-security and quality remediation platform. While developers sleep, NightShield continuously monitors authorized repositories for SonarQube Cloud issues, dispatches a four-agent **Omega** workflow (**Sentinel → Engineer → Verification → Reporter**), runs **Tirion** inside a network- and credential-isolated `systemd-run` + Bubblewrap sandbox, independently verifies candidate patches in isolated Git worktrees, and produces a static CSP-locked morning dashboard and Markdown handover for human review—never auto-merging without explicit approval.

---

## Feature Summary

1. **Four-Agent Omega Orchestration (`src/agent-collaboration.ts`):** Synchronous durable checkpoints (`@future-agi/omega-core`) with permanent handoff claims and crash-safe resume (`SIGKILL`-tested without replaying completed discovery).
2. **Hybrid Zero-Additional-Spend Runtime:**
   - **Sentinel:** Local Ollama (`qwen2.5-coder:7b-instruct-q4_K_M`, `OLLAMA_NO_CLOUD=1`) for lightweight issue triage.
   - **Engineer:** Authenticated ChatGPT `openai_codex` OAuth (`gpt-5.6-luna`) via host-side `ChatGPTOAuthBroker` over a `0700` Unix domain socket.
   - **Optional FreeLLMAPI:** Preserved as an optional adapter, disabled by default.
3. **Strict Worker Containment:** `systemd-run --user` (`PrivateNetwork=yes`, `PrivateUsers=yes`, `KillMode=control-group`, `SendSIGKILL=yes`) + Bubblewrap (`--unshare-all`, `--disable-userns`, `--clearenv`, `--tmpfs /home`, read-only `/usr`) + `checkDiff` single-file enforcement.
4. **Six-Hour Unattended Execution:** Verified `6.0000h` run (`24 / 24` cycles, `148` timestamped JSONL events, `4 / 40` OAuth requests, `0` failures, `resolved-files.json` preventing duplicate repairs).
5. **Morning Handover & Static Dashboard:** Script-free, CSP-locked HTML dashboard and Markdown report distinguishing `live`, `historical`, and `simulated` data.

---

## Technology Stack

- **Language & Runtime:** TypeScript 5.9, Node.js 22.24.0, Vitest 3.2.4
- **Agent Orchestration:** `@future-agi/omega-core` 1.4.1, `@future-agi/omega-sdk` 1.4.1, `@future-agi/omega-memory` 1.4.1
- **Coding Agent:** Tirion `0.5.0.983`
- **Models & Providers:** Local Ollama `0.40.24` (`qwen2.5-coder:7b-instruct-q4_K_M`), ChatGPT `openai_codex` OAuth (`gpt-5.6-luna`)
- **Isolation & OS Controls:** Linux `systemd-run --user`, `cgroups v2`, Bubblewrap (`bwrap`), `flock`, Git worktrees
- **Quality & Static Analysis:** SonarQube Cloud (`flashvenkat_nightshield-sandbox` / `flashvenkat_nightshield`)

---

## Submission & Feedback-Form Checklist

- [x] Genuine Omega + Tirion integration verified
- [x] Genuine 6-hour unattended execution completed (`24/24` cycles, `6.0000h`)
- [x] Crash-and-restart proof (`test/agent-collaboration-crash.test.ts`)
- [x] Morning handover & static dashboard (`SIX_HOUR_HANDOVER.md`, `SIX_HOUR_DASHBOARD.html`)
- [x] Sanitized public evidence package (`PUBLIC_SIX_HOUR_EVIDENCE.md`, `SIX_HOUR_TIMELINE.jsonl`)
- [x] `.env.example`, `README.md`, `sonar-project.properties`, `DEMO_SCRIPT.md`
- [x] Offline regression suite + Vitest LCOV coverage passing (`793` passed, `14` opt-in skipped, `0` failures; `86.59%` statements/lines)
- [x] Create public GitHub repository & push (`https://github.com/flashvenkat/nightshield`)
- [x] SonarCloud `flashvenkat_nightshield` Quality Gate `OK` (`46` -> `15` issues, `3.6%` -> `3.0%` duplication, `e31f3ad`)
- [ ] Optional: add `SONAR_TOKEN` secret to GitHub Actions to switch from Automatic Analysis to CI-uploaded LCOV coverage
- [ ] Record < 3-minute demo video using `DEMO_SCRIPT.md`
- [ ] Submit hackathon form & feedback before December 23, 2026, 11:59 PM IST
