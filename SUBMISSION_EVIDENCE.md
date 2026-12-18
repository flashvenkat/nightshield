# NightShield — submission evidence and status

**Status: prototype; not an unattended autonomous repair demonstration.** NightShield explores evidence-backed overnight repository maintenance using Omega orchestration, Tirion, sandboxed workers, functional verification and SonarQube Cloud. The genuine local-model worker and six-hour run have not been demonstrated.

## Demonstrated result

A narrowly scoped **deterministic**, not AI-generated, candidate addressed a genuine Sonar finding in the authorized sandbox. After separate review and approval it was committed, submitted and merged as [sandbox PR #1](https://github.com/flashvenkat/nightshield-sandbox/pull/1). The post-merge [main CI run](https://github.com/flashvenkat/nightshield-sandbox/actions/runs/50124575496) passed the test and Sonar jobs at revision `b18404e90319f579c76bfff74a158b462218623b`. The recorded Sonar main analysis ID is `3f2e3661-5880-4163-8150-c652f87da589`; its revision was independently observed in the public analysis history, and the analysis-scoped quality gate was observed as `OK`. These are historical observations, not claims about the current branch or future runs.

See [DAY_1_REPORT.md](DAY_1_REPORT.md) for the detailed scope, approval sequence, independent checks and limitations. No test or rule weakening was part of the documented candidate.

## Local artifacts

- [Six-hour unattended handover](SIX_HOUR_HANDOVER.md) and [six-hour static dashboard](SIX_HOUR_DASHBOARD.html) are sanitized public snapshots from the completed `6h 0m 0s` (`24/24` cycles, `4/40` OAuth requests) run `nightshield-6h-1797609692780`.
- [Historical candidate handover](HISTORICAL_CANDIDATE_HANDOVER.md) and [static evidence dashboard](HISTORICAL_CANDIDATE_DASHBOARD.html) are generated from the retained candidate-run event log. They are snapshots, not live monitors or evidence of an overnight run.
- [Day 2 report](DAY_2_REPORT.md) and [master progress](MASTER_PROGRESS.md) document the synthetic Ollama wire probe, host isolation experiments, recovery work and verification boundaries.
- Private retained source evidence is under `.omega/sandbox-candidate-4a3ed905-3ef9-4bda-a155-70bbe4733ff6/`. It is Git-ignored and may not be available to a reviewer or included in a Git backup. Do not publish it without reviewing its contents and obtaining any necessary authorization.

The local default test suite and Vitest coverage run (`npm run test:coverage`) most recently passed **801 tests** across **72 files**, with **14 opt-in tests skipped** (11 skipped files) and **0 failures** (exit code `0`), achieving **86.93% statements/lines, 85.52% branches, and 93.60% functions** (`coverage/lcov.info`); `npm run typecheck` passed. On `flashvenkat_nightshield` (`main`), CI-based SonarCloud Analysis `4cb1dfde-c375-4a5f-a99c-724354ae024b` (revision `015d08394990f4cbbe953e7370e4d28431c82666`) holds a **Passing (`OK`)** Quality Gate with **Triple-A ratings (`A` Reliability, `A` Security, `A` Maintainability)**: **0** bugs (after safely refactoring all 7 `typescript:S1143` throw-in-finally patterns with Tirion + targeted tests in `test/docker-s1143-cleanup.test.ts`), **0** vulnerabilities, **0** code smells, **0** security hotspots, **86.4%** overall LCOV coverage (**91.5%** on new code), and **2.2%** overall duplication (**0.8%** on new code). Note that the preserved six-hour run (`nightshield-6h-1797609692780`) ran prior to these subsequent SonarCloud reliability and deduplication refactors. Additionally, the bounded hybrid live collaboration test (`test/agent-collaboration-live.integration.test.ts`, `NIGHTSHIELD_LIVE_HYBRID=1`) **passed in 19.6s** using local Ollama `qwen2.5-coder:7b-instruct-q4_K_M` for Omega Sentinel and isolated Tirion + ChatGPT OAuth `gpt-5.6-luna` via `ChatGPTOAuthBroker` for genuine code remediation, and `test/agent-collaboration-crash.test.ts` proved real-process `SIGKILL` crash-and-restart without replaying completed discovery.

## Newly prepared offline & hybrid runtime components

- `src/nightshield-six-hour-cli.ts` (`test/nightshield-six-hour-cli.test.ts`, 2 tests): fail-closed six-hour unattended hybrid launcher (requires `--authorize-six-hour` + `NIGHTSHIELD_AUTHORIZE_SIX_HOUR=1`, run-wide 40 OAuth / 80 Ollama budgets). Genuine six-hour unattended run `nightshield-6h-1797609692780` **completed with exit code `0`** (`2026-12-18T16:01:32.807Z` → `2026-12-18T22:01:32.819Z`, `24/24` cycles, `4/40` OAuth requests, `148` JSONL events, final handover & dashboard generated in `.omega/nightshield-6h/`).

- `src/chatgpt-oauth-broker.ts` (`test/chatgpt-oauth-broker.test.ts`, 2 tests): host-side UDS broker keeping ChatGPT `openai_codex` OAuth credentials outside the isolated worker.
- `src/local-ollama-relay.ts`, `src/local-ollama-broker.ts` (`test/local-ollama-broker.test.ts`, 3 tests), & `src/ollama-tool-adapter.ts` (`test/ollama-tool-adapter.test.ts`, 3 tests): local-only Ollama UDS broker and strict tool-call schema adapter.
- `src/freellmapi-adapter.ts` (`test/freellmapi-adapter.test.ts`, 5 tests) & `src/freellmapi-broker.ts` (`test/freellmapi-broker.test.ts`, 2 tests): preserved optional FreeLLMAPI adapter and UDS broker.
- `src/isolated-tirion-launcher.ts` & `test/isolated-tirion-launcher.test.ts` (4 tests): `systemd-run --user` (`PrivateNetwork=yes`, `PrivateUsers=yes`, `KillMode=control-group`) + Bubblewrap (`--clearenv`, `--unshare-all`) Tirion launcher defaulting to `LocalOllamaRelay`, fail-closed without `authorizedForLiveInference: true`.
- `src/agent-collaboration.ts` & `test/agent-collaboration.test.ts` (3 tests) + `test/agent-collaboration-live.integration.test.ts` (opt-in): 4-agent Omega workflow (`Sentinel -> Engineer -> Verification -> Reporter`) with durable checkpoints, crash-resume without replay, and fail-closed `launchTirionSecurely` default.
- `src/evidence-dashboard.ts` & `src/morning-handover.ts`: enhanced with `simulated`/`historical`/`live` provenance badges, runtime duration, agent activity, SonarQube quality status, provider usage, pending human approvals, and execution timeline.
- `.env.example`, `sonar-project.properties` (excluding `.omega/**`, `.tirion/**`, model binaries, and `.env*`), and `DEMO_SCRIPT.md` (<3 minute hackathon demo script).

## Explicitly not yet demonstrated

- An authoritative host-managed cgroup/Bubblewrap worker boundary, secure descendant termination and crash recovery. The real worker launcher remains fail-closed.
- A genuine Omega → Tirion → Ollama Qwen2.5-Coder 7B repair or verified local-only inference. The successful Ollama wire exchange used a synthetic server and response.
- A durable six-hour unattended run or a morning report from such a run. The current handover and dashboard are generated from the earlier deterministic candidate events.
- Production readiness, automatic application of repairs, or authorization to push, merge, invoke genuine inference or run unattended. Those actions require their own prerequisites and approvals.

The earlier Sonar analysis/revision evidence applies to the historical sandbox merge only. Current project state and any future candidate require fresh provenance and verification; recorded event counts are not independently verified repair outcomes.
