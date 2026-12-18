# NightShield — Hackathon Submission Package

## Project Name & Tagline
**NightShield** — *You sleep. We secure.*  
**Team:** NightChill (WeMakeDevs Night Shift Hackathon)  
**Public GitHub Repository:** https://github.com/flashvenkat/nightshield  
**SonarCloud Project:** https://sonarcloud.io/project/overview?id=flashvenkat_nightshield  
- **SonarCloud `main` Quality Gate:** **Passing (`OK`)** — CI-based Analysis `4cb1dfde-c375-4a5f-a99c-724354ae024b` (`015d08394990f4cbbe953e7370e4d28431c82666`): **Triple-A (`A` Reliability, `A` Security, `A` Maintainability)** with **`0` bugs** (all 7 `typescript:S1143` throw-in-finally patterns refactored cleanly without weakening fence/cleanup semantics), **`0` vulnerabilities**, **`0` code smells**, **`0` security hotspots**, **`86.4%` overall LCOV coverage** (`91.5%` on new code), and **`2.2%` overall duplication** (`0.8%` on new code).
- **Historical Automatic-Analysis Vulnerability Review (`4` x `Web:S7039`):** Under CI-based analysis (`sonar.sources=src`, `sonar.tests=test`), `vulnerabilities` is **`0`**. Earlier Automatic Analysis flagged `4` `Web:S7039` (`style-src 'unsafe-inline'`) items in the 4 static, script-free HTML evidence dashboards (`HISTORICAL_CANDIDATE_DASHBOARD.html`, `SANDBOX_AUDIT_DASHBOARD.html`, `SCHEDULE_AUDIT_DASHBOARD.html`, `SIX_HOUR_DASHBOARD.html`). Each enforces `default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'` with zero `<script>` tags, zero `script-src`, and zero external network requests; preserved unchanged as original evidence (alongside the original `nightshield-6h-1797609692780` six-hour run prior to subsequent reliability refactors).
- **Credential & OAuth Audit:** `git ls-files` contains zero `.env`, `.omega`, `.tirion`, `.pem`, `.key`, or `.sqlite` files (only `.env.example`), zero hardcoded tokens in `src/`/`test/`/`*.md`, and `ChatGPTOAuthBroker` keeps user-authenticated `openai_codex` OAuth credentials strictly on the host (`0600` + `uid` + expiry check, `0700` UDS, model allowlist, immediate halt on 429/401/403).
**GitHub Actions CI (`test` + `sonar` passing on `main`):** https://github.com/flashvenkat/nightshield/actions/runs/50407047253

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
- [x] Offline regression suite + Vitest LCOV coverage passing (`801` passed, `14` opt-in skipped, `0` failures; `86.93%` statements/lines)
- [x] Create public GitHub repository & push (`https://github.com/flashvenkat/nightshield`)
- [x] `SONAR_TOKEN` configured & CI-based `NightShield CI` (`test` + `sonar`) passing on `main` (`A` Reliability / `A` Security / `A` Maintainability, `0` bugs, `0` vulnerabilities, `0` code smells, `86.4%` coverage, `2.2%` duplication)
- [ ] Record < 3-minute demo video using `DEMO_SCRIPT.md`
- [ ] Submit hackathon form & feedback before December 23, 2026, 11:59 PM IST
