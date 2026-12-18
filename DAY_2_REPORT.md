# Day 2 report — audit and recovery hardening

## Six-Hour Unattended Execution — Launched & Cycle 1 Verified

Disabled Windows AC sleep (`STANDBYIDLE=0x0`, AC plugged in at `100%`), verified OAuth token expiry (`200.0h`), and started private Ollama on `127.0.0.1:11435` (`OLLAMA_NO_CLOUD=1`). Updated `src/nightshield-six-hour-cli.ts` to enforce run-wide budgets (`40` OAuth / `80` Ollama requests) and persist `resolved-files.json`.

Completed the final six-hour execution audit: verified `21,600,012 ms` (`6.0000h`, `2026-12-18T16:01:32.807Z` → `2026-12-18T22:01:32.819Z`), `148` JSONL events, `24/24` cycles, `168` checkpoint files, `4/40` OAuth budget, `resolvedFiles: ["src/status.ts"]`, and `0` active Ollama/6h processes. Published sanitized `SIX_HOUR_HANDOVER.md` and `SIX_HOUR_DASHBOARD.html`. Complete `npm run typecheck` and `npm test` exited `0` (**793 passed, 14 opt-in skipped, 0 failed**).

Completed the genuine six-hour unattended execution `nightshield-6h-1797609692780` (`2026-12-18T16:01:32.807Z` → `2026-12-18T22:01:32.819Z`, **`6h 0m 0s`**, exit code `0`, `148` JSONL events, **`24 / 24` cycles claimed and completed**). Cycle 1 discovered `1` issue, remediated `src/status.ts` via isolated Tirion + `ChatGPTOAuthBroker` (`gpt-5.6-luna`, **`4 / 40` OAuth budget used**), and verified the candidate. Cycles 2–24 monitored cleanly at 15-minute intervals (`issueCount: 0`) without repeating completed repairs. Generated final `.omega/nightshield-6h/MORNING_HANDOVER.md` and `.omega/nightshield-6h/NIGHTSHIELD_DASHBOARD.html`, and stopped the temporary Ollama daemon cleanly.

## Phase 3 — Final validation, crash-restart proof, SonarCloud & 6-hour launcher

Fixed the parallel-load startup race in `test/sandbox-audit-child.test.ts` (`800` x `25ms` poll) without weakening assertions. Added a real-process `SIGKILL` crash-and-restart regression (`test/agent-collaboration-crash.test.ts`, 6.2s) proving `sentinel_discover` executes once across crash and resume, and implemented the fail-closed six-hour launcher (`src/nightshield-six-hour-cli.ts`, `test/nightshield-six-hour-cli.test.ts`). Complete `npm run typecheck` and `npm test` exited `0` with **793 passed, 14 opt-in skipped, 0 failed** across 70 passed / 11 skipped files.

Verified `bwrap` filesystem/network containment (`RO_USR_BLOCKED`, `HOME_TIRION_BLOCKED`, `WORK_WRITABLE`, `EXT_NET_BLOCKED`), validated SonarCloud `flashvenkat_nightshield-sandbox` (`analysisId: 3f2e3661-5880-4163-8150-c652f87da589`, `revision: b18404e90319f579c76bfff74a158b462218623b`, quality gate `OK`, `0` open issues), and audited laptop readiness (`929G` disk free, `5,727 MiB` RAM free, AC `100%`). Identified one pre-6h blocker: Windows `STANDBYIDLE` on AC is 5 hours (`18,000s`) and must be set to `0` before an unattended 6-hour run.

## Hybrid runtime validation — Ollama Sentinel + ChatGPT OAuth Tirion Engineer PASSED

Implemented `startChatGPTOAuthBroker` (`src/chatgpt-oauth-broker.ts`, 2 tests in `test/chatgpt-oauth-broker.test.ts`) to keep ChatGPT `openai_codex` OAuth credentials strictly on the host while exposing `/v1/responses` over a `0700` UDS socket to `systemd-run` + Bubblewrap isolated Tirion (`PrivateNetwork=yes`, `--clearenv`, `--tmpfs /home`, `/etc/passwd`, `allow = ["Read(*)", "Search(*)", "Graph(*)", "Edit(*)"]`).

A 1-request OAuth probe to `gpt-5.6-luna` returned `200` with `HAS_FUNCTION_CALL: true`. The bounded hybrid live collaboration test (`test/agent-collaboration-live.integration.test.ts`, `NIGHTSHIELD_LIVE_HYBRID=1`) **passed in 19.6s**: local Ollama `qwen2.5-coder:7b-instruct-q4_K_M` (`127.0.0.1:11435`, `OLLAMA_NO_CLOUD=1`) ran Omega Sentinel triage, isolated Tirion + `gpt-5.6-luna` (`3` model steps, `2` tool calls, `2` successes, `0` errors) repaired `src/status.ts` in the isolated worktree, `checkDiff` and Verification passed, and Reporter produced the morning report and dashboard. `npm run typecheck` passed; `npm test` passed **789 tests** across 67 files (14 opt-in skipped; `test/sandbox-audit-child.test.ts` hit 1 parallel-load race and passed standalone).

## Local Ollama tool-adapter & live collaboration attempt — exact blocker

Tested Ollama 0.40.24's `/v1/chat/completions` endpoint on `127.0.0.1:11435` (`OLLAMA_NO_CLOUD=1`): it also returned raw JSON in `message.content` instead of structured `tool_calls`. Implemented `adaptOllamaToolResponse` (`src/ollama-tool-adapter.ts`, 3 tests) and wired it into `LocalOllamaBroker` (`src/local-ollama-broker.ts`, 3 tests) with strict tool-name and schema validation, `GET /api/ps` support, and `num_ctx` clamping (`16,384`).

Executed the bounded live collaboration test (`NIGHTSHIELD_RUN_LIVE_COLLAB=1 NIGHTSHIELD_OLLAMA_PORT=11435`): Omega Sentinel (`1.83s`, `200 OK`) and isolated Tirion (`27.65s`, `200 OK`, `8,864` prompt tokens) both reached `qwen2.5-coder:7b-instruct-q4_K_M` over the UDS broker, but the 7B model emitted `149` tokens of plain text without calling Tirion's file-editing tool (`changedPaths: []`), failing closed at `checkDiff` (`Unauthorized changed files`). Stopped without switching providers and terminated the temporary Ollama daemon.

## Local Ollama runtime validation — inference passed, tool calling blocked

Port `11434` was occupied by Windows Ollama, so `.omega/native-ollama-v0.40.24/bin/ollama` was started on `127.0.0.1:11435` with `OLLAMA_NO_CLOUD=1` and read-only symlinks to `.omega/native-qwen-models/`. `qwen2.5-coder:7b-instruct-q4_K_M` loaded onto the RTX 4050 Laptop GPU (`4,107 MiB / 6,141 MiB` VRAM, `54%` GPU util, `6,079 MiB` RAM available) and completed minimal inference (`HTTP 200`, `9,881 ms`, `27.51 tok/s`).

However, three `/api/chat` tool-calling compatibility tests returned `tool_calls: null` with raw JSON inside `message.content` (`{"name": "read_file", "arguments": {"path": "src/status.ts"}}`) instead of structured `tool_calls`. Execution stopped before the bounded live collaboration test per owner conditions, and the temporary Ollama daemon on `127.0.0.1:11435` was stopped.

## Revised provider strategy — Local Ollama primary, FreeLLMAPI optional

Inspected Tirion `ollama` (`qwen2.5-coder:7b-instruct-q4_K_M`, context `32768`, no API key required) and `chatgpt` (`openai_codex` OAuth, preserved untouched). Removed FreeLLMAPI as a mandatory default requirement while preserving `src/freellmapi-adapter.ts`, `src/freellmapi-broker.ts`, and their tests as optional functionality.

Added `startLocalOllamaBroker` (`src/local-ollama-broker.ts`, 2 tests in `test/local-ollama-broker.test.ts`) to expose `LocalOllamaRelay` over a `0700` Unix domain socket, and updated `createIsolatedTirionLauncher` (`src/isolated-tirion-launcher.ts`, 4 tests), `runAgentCollaboration` (`src/agent-collaboration.ts`, 3 tests), and `test/agent-collaboration-live.integration.test.ts` to default to Local Ollama (`qwen2.5-coder:7b-instruct-q4_K_M`). Updated `.env.example`, `README.md`, and `DEMO_SCRIPT.md`. Fresh `npm run typecheck` passed and `npm test` passed **784 tests with 14 opt-in tests skipped** (66 passed / 11 skipped test files).

## Phase 2 — preliminary isolation & broker probes passed; live inference blocked on Precondition 1

Verified harmless `systemd-run --user` + Bubblewrap worker isolation: `ENV_COUNT=1`, `lo`-only network (`curl http://127.0.0.1:31415/v1/models` blocked), host `$HOME` inaccessible, nested `unshare --user` blocked, and `systemctl --user stop` cleanly terminated a background `sleep 60` descendant with an empty `ControlGroup`. Verified isolated Tirion inside the sandbox connects to `FreeLLMAPIBroker` over UDS (`brokerHit: true`, `receivedModel: "auto:nightshield"`, `authInjectedByHost: true`) after adding `--pipe`, `user-settings.toml`, and `/v1/responses` support. Wired Sentinel triage in `src/agent-collaboration.ts` to share the 8-request `DurableRequestBudget` and stop on HTTP 429.

Stopped before executing live inference because Precondition 1 failed: `http://127.0.0.1:31415/v1/models` returned `401 Invalid API key` (no `FREELLMAPI_API_KEY` / `NIGHTSHIELD_FREELLMAPI_API_KEY` exported in WSL) and free-only upstream routing for `auto:nightshield` inside the Windows FreeLLMAPI app cannot be independently verified from WSL.

## Phase 2 — runtime broker, isolated Tirion launcher, WSL & billing audit

Added `startFreeLLMAPIBroker` (`src/freellmapi-broker.ts`, 2 tests) and `createIsolatedTirionLauncher` (`src/isolated-tirion-launcher.ts`, 3 tests) to connect `FreeLLMAPIAdapter` to an isolated Tirion worker over a `0700` Unix domain socket inside `systemd-run --user` (`PrivateNetwork=yes`, `PrivateUsers=yes`, `Delegate=yes`, `KillMode=control-group`, `SendSIGKILL=yes`) and Bubblewrap (`--unshare-all`, `--unshare-user`, `--disable-userns`, `--die-with-parent`, `--clearenv`). Real credentials never enter the worker; `launchTirionSecurely()` in `src/engineer.ts` remains fail-closed, and `createIsolatedTirionLauncher` fails closed unless `authorizedForLiveInference === true`.

Verified WSL mirrored networking behavior: host WSL exposes `eth0`, `loopback0`, and `10.255.255.254/32`, whereas `systemd-run --user -p PrivateNetwork=yes` drops all non-loopback interfaces (`lo` only). Confirmed that client-side loopback routing and `auto:nightshield` do not independently guarantee zero-cost upstream routing without FreeLLMAPI router-side enforcement. Added a checkpoint-resume test in `test/agent-collaboration.test.ts` (3 tests total) and an opt-in bounded live test in `test/agent-collaboration-live.integration.test.ts` (`NIGHTSHIELD_RUN_LIVE_COLLAB=1`). Verified `.omega/backup/nightshield-dev-backup-20261219042649.tar.gz` (`gzip -t`, 262 entries) and clean `git ls-files`. Fresh `npm run typecheck` passed and `npm test` passed **781 tests with 14 opt-in tests skipped** (65 passed / 11 skipped test files).

## Continuation — FreeLLMAPI adapter, 4-agent Omega collaboration, dashboard & submission prep

Completed `FreeLLMAPIAdapter` (`src/freellmapi-adapter.ts`, 5 tests in `test/freellmapi-adapter.test.ts`) with environment-based credentials, loopback-only `baseUrl` and `auto:nightshield` model enforcement to block paid fallback, HTTP 413 handling, HTTP 429 `Retry-After` cooldowns that preserve durable budget, bounded payloads, timeouts, cancellation, and `DurableProviderStop` + `DurableRequestBudget` integration. Fixed double `/v1` URL construction.

Implemented `runAgentCollaboration` (`src/agent-collaboration.ts`, 2 tests in `test/agent-collaboration.test.ts`) wiring `Sentinel -> Engineer -> Verification -> Reporter` through `@future-agi/omega-core` with durable checkpoints, permanent handoff claims, isolated worktrees, and the fail-closed `launchTirionSecurely` default. Enhanced `src/evidence-dashboard.ts` and `src/morning-handover.ts` to clearly distinguish `simulated`, `historical`, and `live` data and display runtime duration, agent activity, SonarQube quality status, provider usage, pending human approvals, and execution timeline.

Prepared `.env.example`, `sonar-project.properties` (explicitly excluding `.omega/**`, `.tirion/**`, model binaries, and `.env*` without weakening quality rules), and `DEMO_SCRIPT.md` (<3 minutes). Fresh `npm run typecheck` passed and `npm test` passed **775 tests with 13 opt-in tests skipped** (63 passed / 10 skipped test files). Live inference, live SonarCloud scans, the 6-hour unattended run, and GitHub push/merge remain gated on separate owner approval.

## Continuation — bounded local transport groundwork

Added `LocalOllamaRelay`, an unintegrated HTTP transport to a caller-selected loopback port. It sends only requests normalized by the existing Qwen request policy, does not follow redirects, bounds response bytes and request duration, permits one in-flight request, and applies an in-memory lifetime request count. Typecheck and seven focused tests passed against synthetic loopback servers. No model, inference or six-hour run was used.

This primitive does not authenticate the listener or establish that it is an isolated no-cloud Ollama server; the trusted caller must establish those facts independently. Its request budget resets on restart. It is not a Tirion-compatible listener, worker boundary, durable supervisor or finished inference path, and the advanced launcher remains fail-closed.

## Continuation — copied Qwen metadata verified

A transient private-network user service running native Ollama 0.40.24 listed the verified copied `qwen2.5-coder:7b-instruct-q4_K_M` model. The probe verified loopback-only networking and zero effective/permitted capabilities, disabled Ollama cloud features, omitted GPU and host home, and mounted the copied manifests and blobs read-only. A disposable writable model-store root was necessary for Ollama's `manifests-v2` directory. Service `nightshield-qwen-metadata-20260717-03.service` succeeded and was inactive/dead with an empty control group; Ollama exited 0. This was metadata-only: no model load, inference or download. It establishes neither GPU fit nor a complete inference boundary.

Two prior attempts, services `nightshield-qwen-metadata-20260717-01.service` and `-02.service`, failed and were retained. The second exposed Ollama's attempt to create `/models/manifests-v2` in the entirely read-only store. The existing smoke fixture now also supports the successful disposable-root/read-only-data arrangement.

Git ignore checks reconfirmed `.omega/` for the private binary and model blob and the existing `.env` rules; other credential names are not comprehensively covered. No tracked NightShield scanner/CI configuration was identified; effective Sonar exclusions remain unverified, including server-side and externally supplied settings. No scan was run.

The existing local request policy, checkpoints, execution reporting, recovery, scheduler and morning handover passed 23 focused offline tests in six files. They do not establish a running local-only inference relay, genuine Omega–Tirion collaboration, authoritative termination of coding-worker descendants, real-worker crash recovery or an operational six-hour workflow. The advanced launcher remains fail-closed. Live inference and a six-hour run each require separate owner approval; neither was requested or performed in this continuation.

## Session handoff — copied-model metadata test deferred

The owner deferred the metadata-only test of the copied Qwen model to the next session and requested an immediate handoff. No additional server, inference, six-hour run, push or merge was started. Preserve all uncommitted implementation, checkpoints and private evidence; the advanced coding launcher remains fail-closed. The last inspected checkout was `main` at `56b3c7f`; the uncommitted work and Git-ignored `.omega/` artifacts are not backed up by a Git commit.

The owner-approved native Ollama installation is `.omega/native-ollama-v0.40.24/`; its client version check reported `0.40.24`. The source archive's local SHA-256 matched `0c19ca9dd31b1c942442ddbe2eb901a9961ee55d127e3d0828f34cb4beef2245`. An isolated empty-store metadata smoke returned version `0.40.24` and zero models, without inference or GPU testing. The owner-approved private Qwen copy is `.omega/native-qwen-models/`. Its manifest and six referenced blobs were copied from the Windows store read-only; each source stream matched its declared size and SHA-256 and each destination blob was independently re-read and matched. The model blob is 4,683,074,048 bytes with SHA-256 `60e05f2100071479f596b964f89f510f057ce397ea22f2833a0cfe029bfc2463`; the 858-byte manifest layer has SHA-256 `dae161e27b0e90dd1856c8bb3209201fd6736d8eb66298e75ed87571486f4364`. No model was downloaded or loaded.

Git ignore checks confirmed `.omega/` excludes the specific private binary and model blob, and `.env`/`.env.local` are ignored. That does not confirm every possible credential filename is ignored. No root `sonar-project.properties` or authoritative current NightShield scanner exclusion configuration was found in the checked files; Sonar exclusion of binaries, weights and credentials is therefore **not confirmed**. Before any scan, inspect the actual scanner and CI settings and explicitly exclude private artifacts and credential locations without weakening security rules.

Next session: preserve the current worktree and evidence; recheck surviving processes, units and locks; obtain fresh approval before the deferred isolated metadata-only server test with the private model store mounted read-only and no model load or inference; establish native model compatibility, local-only egress and safe worker cancellation; complete genuine Omega Sentinel–Engineer/Tirion integration and seek separate inference approval; then resolve the recent live Sonar provenance failures and verify the scheduler before seeking separate approval for an actual six-hour run. The latest default suite passed 762 tests with 13 opt-in tests skipped; the later Python smoke fixture had an AST syntax check, not a live-worker verification.

## Owner-approved private Qwen model copy

Copied the existing Windows Qwen manifest and its six referenced blobs into the new private `.omega/native-qwen-models/` workspace store after the owner chose private reuse. Each source stream matched the pinned manifest size and SHA-256, and each copied blob was independently re-read and matched; the manifest was copied last and checked byte-for-byte. The Windows store was only read. No model download or loading occurred. The copied store is Git-ignored and not backed up by Git.

These checks establish content integrity relative to the selected manifest, not native runtime compatibility, GPU fit, model safety or no-cloud enforcement. No server, inference or six-hour run was started, and the production coding launcher remains fail-closed.

## Isolated native Ollama metadata smoke passed

With the owner's metadata-only approval, a new transient user service used `PrivateUsers=yes` and `PrivateNetwork=yes`; Bubblewrap retained that private network namespace. The fixture checked that loopback was the only interface, that it was up, and that effective and permitted capabilities were zero. It used an empty temporary model store, `OLLAMA_NO_CLOUD=1`, no host home or GPU device, and made metadata GETs only. Native Ollama returned version `0.40.24` and an empty model list, and exited with code 0. Unit `nightshield-ollama-private-47632665-ecd7-49c5-be5a-514f652b5016.service` reported inactive/dead, `Result=success` and an empty control group.

This is a successful disposable metadata smoke test, not model reuse, inference, GPU fit, production isolation or a general descendant-termination proof. The distinct `PrivateNetwork` approach passed on its first attempt after the two prior network-setup attempts failed. The fixture passed a Python AST syntax check. Evidence is in the session command output and transient-unit observation, not an independently saved execution artifact. No model was loaded or downloaded, inference requested or six-hour run launched; the coding launcher remains fail-closed.

## Approved isolated native server smoke — not passed

After separate owner approval, ran two bounded metadata-only attempts in distinct transient systemd user services using Bubblewrap namespaces, a temporary empty model store, `OLLAMA_NO_CLOUD=1` and no host credentials. The first stopped before Ollama because an unconditional `ip link set lo up` command exited 2. On the single retry, loopback was already up, but the privilege-drop/server subprocess exited before metadata readiness. Its stderr was discarded, so the underlying error and whether Ollama itself started are unknown. Both units reported failed with an empty control group. The probe fixture passed a Python AST syntax check; neither attempt is a successful smoke test.

The unit names were `nightshield-ollama-metadata-301824dc-70a7-4d32-bda2-ccfff892d649.service` and `nightshield-ollama-metadata-dffac49a-7f26-41ea-b9d8-672ff4d8af95.service`; they were not reset. No model was loaded, model download or inference requested, or six-hour run started. A possible alternative is a separately reviewed transient-service `PrivateNetwork` setup with bounded sanitized startup diagnostics, if the user manager supports it; do not presume success or weaken isolation. The production launcher remains fail-closed.

## Owner-approved private Ollama installation

After separate owner approval, the archive was re-hashed against the release digest and extracted with Python's `data` filter into the newly created private `.omega/native-ollama-v0.40.24/` directory. Nothing was installed under `/usr`; no system service or existing Windows model store was changed. The extracted files and archive are Git-ignored and not backed up by Git.

A client-only version command with an empty environment and deliberately unused loopback endpoint exited 0 and reported `0.40.24`, with the expected no-server warning. Static ELF inspection reports x86-64 and system dynamic-library dependencies. This does not establish that the server or CUDA libraries work, GPU memory is sufficient, the existing model is reusable, or cloud fallback is prevented. No service was started, model downloaded or loaded, inference requested or six-hour run launched. The coding launcher remains fail-closed.

## Approved archive inspection

After the owner's inspection-only approval, downloaded the pinned v0.40.24 Linux amd64 software archive to `.omega/ollama-review-v0.40.24/`. Its local SHA-256 matches the release-published `0c19ca9dd31b1c942442ddbe2eb901a9961ee55d127e3d0828f34cb4beef2245`. The archive and complete member inventory remain in that private Git-ignored directory. No model was downloaded and no archive member was extracted or executed.

A streamed Python Zstandard tar inspection found 80 entries: 49 regular files, three directories and 28 symlinks, with 2,717,641,012 declared regular-file bytes. The archive includes `bin/ollama` and CUDA v12/v13 libraries. Bounded checks found no duplicate names, absolute or `..` member paths, special/set-id entries, escaping link targets, members beneath symlink parents, or symlink targets missing from the inventory. These checks are not a complete vulnerability or safe-extraction audit, and the digest is release metadata rather than an independently verified signature.

A possible later separately approved installation would extract to a new private `.omega/native-ollama-v0.40.24/` prefix, without `/usr` changes, service setup, model download or modification of the Windows model store. User-local runtime behavior, GPU fit, model reuse, no-cloud enforcement and worker isolation are still unverified. No installation, inference or six-hour run was performed.

## Contained Ollama archive review

The owner chose review of a contained archive installation, not installation. The official [Linux instructions](https://docs.ollama.com/linux) describe an installer and manual extraction into `/usr`, not a verified user-local setup. The [v0.40.24 release](https://github.com/ollama/ollama/releases/tag/v0.40.24) lists the 1.61 GB Linux amd64 archive and SHA-256 `0c19ca9dd31b1c942442ddbe2eb901a9961ee55d127e3d0828f34cb4beef2245`. This is release-published metadata, not an independently verified local file or signature.

Proposed next review, if the large transfer is agreed: download the pinned software archive into a fresh private Git-ignored workspace directory, verify its digest, then list and inspect members without executing or extracting them. A later separately approved installation could use a new workspace-private prefix after validating paths, links and runtime/library behavior; this has not been shown to be officially supported. The `zstd` CLI is absent, but Node exposes a Zstandard decompression API; that approach is not yet tested. No archive, model or software was downloaded or installed, no existing model store changed, and native reuse/GPU fit/no-cloud enforcement remain unverified.

## Boot-bound read-only deadline

The six-hour read-only profile now records Linux boot ID and kernel uptime, caps the window by the earlier of uptime and wall-clock deadlines, and refuses automatic resume after a changed boot ID or from an older unbound manifest. The short profile and historical version-1 evidence remain supported. Synthetic expired-window tests covered uptime expiry, changed-boot refusal, legacy-manifest refusal and report compatibility; typecheck and nine targeted scheduler/lock/child tests passed. An initial full run exposed a lock-test observation race under load; evidence remains at `.omega/sandbox-short-7CY1WM/`. The test now waits for the worker's lock-held waiting notification, and the single retry passed the full suite: 762 tests with 13 opt-in tests skipped.

This conservatively requires manual reconciliation after a reboot; it does not authenticate the clock or filesystem, address an untrusted kernel, or prove hard cancellation of uninterruptible work. No six-hour run, inference, software installation or model download occurred. The genuine coding worker remains fail-closed.

## Fixed six-hour read-only schedule profile

Added an explicit `--six-hour` profile to the locked sandbox audit entry point: a persisted six-hour window, 15-minute interval, at most 25 read-only Sentinel/Sonar cycles, and separate `sandbox-long-*` evidence directories. Resumption requires the matching profile. It uses the existing checkpoints, fences, inherited lock and direct audit-child termination; it does not launch a coding worker, model or repair.

The profile was tested only against an already-expired synthetic window: it returned `deadline` without starting an audit and refused a mismatched short profile. Typecheck and eight targeted scheduler/child/lock tests passed. An initial full-suite test hit its lock-observation startup limit under parallel load; evidence remains in `.omega/sandbox-short-jF7H3d/`. After extending the observation window, the one full-suite retry passed: 761 tests, 13 opt-in skipped. **No six-hour run was launched; separate owner approval is required before one.** A real six-hour run, cross-reboot clock behavior, uninterruptible tasks, stalled filesystem operations and production coding isolation remain unverified; the advanced launcher stays fail-closed.

## Bounded read-only audit child

The locked short-run scheduler now executes each fixed read-only audit in a separate Node child and passes its inherited OS lock descriptor to that child. Cancellation or the shorter of the remaining schedule window and 25 seconds sends TERM, then KILL after one second; the controller waits for direct-child exit. A trusted local TypeScript loader avoids a compiler subprocess in the audit child. Failed or interrupted cycles retain their fences for reconciliation. This is limited to the fixed trusted read-only audit: it does not isolate or authorize Tirion, prove all possible descendants stopped, bound uninterruptible kernel waits, or authenticate a lock held by a hostile same-UID caller.

Real-process tests using a synthetic stalled fetch verified stopping the audit child and releasing the lock, and separately verified that a stopped audit child retained the lock after its scheduler controller was killed until the child was killed. No children were observed under the audit child in those cases. The initial test selected an esbuild helper and failed; its processes subsequently exited and evidence remains in `.omega/sandbox-short-Ni8SAl/`, `.omega/sandbox-short-GBC8yI/` and `.omega/sandbox-short-PsLLmu/`; the local file `3` from an earlier failed descriptor-form attempt is also preserved. The corrected targeted tests passed. The scheduler rechecks cancellation and deadline after writing a recovery observation and before launching another cycle; a synthetic-clock regression covers this gate. Signal-delivery errors are not treated as child exit. Typecheck passed and the final full suite passed 760 tests with 13 opt-in tests skipped. No live Sonar, coding worker, inference or six-hour run was invoked; the production launcher remains fail-closed.

## Read-only Sentinel issue discovery

Integrated the existing Sentinel into the read-only Omega audit using a new fixed, unauthenticated sandbox-main Sonar issue reader. Analysis-history reads bracket issue discovery; Sentinel validates project scope and complete pagination. Sanitized issue identity is ordered by reported legacy severity, with absent or unrecognized severity marked `UNKNOWN`; issue messages are not included in the Omega handoff. The audit records an issue count separately from grouped repair tasks, and scheduler/report readers accept both historical four-event cycles and new five-event cycles. This is read-only Sentinel discovery, not a genuine Engineer agent or repair.

A separate direct public query of the documented [SonarCloud issue-search API](https://api-docs.sonarsource.com/content/cloud/v1/openapi/apiissues/api_issues_search) returned HTTP 200 and zero OPEN/CONFIRMED issues for the authorized sandbox main branch. That observation is not a test of the newly integrated full bracket, a new analysis or a claim about other branches. Synthetic integration tests and typecheck passed; the full default suite passed 757 tests with 13 opt-in tests skipped. The previously failed live provenance approach was not retried again. No inference or six-hour run occurred.

## Read-only audit cancellation propagation

The scheduler's stop signal now reaches the fixed Omega audit's Sonar reader, which aborts the fetch signal, cancels an active response reader and rejects pre-aborted reads. An interrupted claimed cycle records reconciliation and remains fenced rather than being treated as complete or retried. Focused synthetic tests cover pre-abort, in-flight fetch, stalled body and the scheduler-to-audit path; typecheck and 16 targeted tests passed. The full default suite passed 755 tests with 13 opt-in tests skipped.

This is cooperative cancellation of read-only HTTP work. It does not prove a remote server undid a received request, hard-stop stalled filesystem work, or terminate a coding worker. No live Sonar probe, inference or six-hour run was performed; the advanced launcher remains fail-closed.

## OS-locked short read-only scheduler

Added a 30-second, at-most-two-cycle read-only audit entry point, `src/sandbox-audit-short-cli.ts`, which creates or resumes a private `.omega/sandbox-short-*` directory and runs the scheduler under a nonblocking `flock -F` OS lock. A competing wrapper exits 75. Signals request cancellation and the wrapper waits for the scheduler worker. The same-UID operator and evidence directory remain trusted; direct library or internal-worker use bypasses this wrapper. No six-hour mode, coding operation or inference is enabled.

A real-process local regression verified lock contention, SIGTERM during an inter-cycle wait, no subsequent audit event and lock release. It does **not** prove cancellation of an in-flight Sonar request or coding worker. Typecheck and three targeted scheduler/lock tests passed without live network. An initial full-suite attempt exposed a test timing race; a longer short-run interval and an explicit waiting notification fixed it on the permitted retry. The regression now waits for the actual wait notification before signalling; the initial failure's own temporary evidence remains at `.omega/sandbox-short-k5GOsE/`. The final full suite passed 751 tests with 13 opt-in tests skipped. The persistent scheduler's clock, filesystem and in-flight cancellation limitations remain.

## Independent read-only scheduler and WSL Ollama evaluation

Added a restricted scheduler for the existing read-only Omega/Sonar audit, independent of the unavailable coding worker. A durable window, stable per-cycle IDs, existing checkpoints/fences and timestamped events allow restart after fully recorded cycles while refusing ambiguous claims. It records recovery observations and has an audit-specific handover and static dashboard. It requires an externally held exclusive OS lock and trusted private durable storage; cancellation stops waits and new cycles but does not force-stop an in-flight audit, and cross-session clock rollback and filesystem stalls are not fully bounded. It is not yet a verified six-hour scheduler or a coding launcher.

A short real read-only Sonar test killed its own controller between cycles and successfully restarted it without replaying the completed cycle; the evidence remains at `.omega/sandbox-schedule-proof-0l4YyH/`. This run predates recovery-event logging, so [SCHEDULE_AUDIT_HANDOVER.md](SCHEDULE_AUDIT_HANDOVER.md) and [SCHEDULE_AUDIT_DASHBOARD.html](SCHEDULE_AUDIT_DASHBOARD.html) correctly report zero recovery observations in its log, although the test observed a restart. Following the event change, two fresh live attempts failed before their first cycle completed; their sanitized checkpoints report a Sonar provenance failure, with transport versus baseline cause undetermined. Their evidence is retained at `.omega/sandbox-schedule-proof-0rDPez/` and `.omega/sandbox-schedule-proof-tb8jbP/`, without clearing claims. The synthetic process-crash recovery test with the new event passed. Fresh typecheck passed and the full default suite passed 750 tests with 13 opt-in tests skipped. No six-hour run, worker or inference occurred.

WSL is x86_64 with 938 GiB free on its filesystem and 101 GiB on the Windows model volume. Native Ollama was not on PATH. The sandbox initially blocked NVML; a narrowly escalated read-only check showed RTX 4050 Laptop GPU, 6,141 MiB and driver 561.00, plus `/dev/dxg`. This is not a model-fit or inference test. The existing Windows model is accessible from WSL, but native Linux reuse and concurrent store safety remain unverified. Ollama's [Linux install documentation](https://docs.ollama.com/linux) describes script and manual archive installation; its [FAQ](https://docs.ollama.com/faq) documents `OLLAMA_MODELS` and directory permissions. No installation, download, store modification or model load was performed.

## Windows-loopback alternative

A separate read-only Windows `curl.exe` request via WSL interop successfully reached `127.0.0.1:11434/api/tags` and returned the installed Qwen model and digest `dae161e27b0e90dd1856c8bb3209201fd6736d8eb66298e75ed87571486f4364`. This is a host-side metadata path only: it does not provide an isolated worker relay, prove no-cloud enforcement or cancellation, or demonstrate inference. No service or configuration was changed.

## WSL-to-Ollama loopback check

A single read-only request from WSL to `127.0.0.1:11434/api/tags` received connection refused, although the separate Windows CLI listed the Qwen model. This rules out that WSL loopback route in the observed state, not all possible host routes. A restricted bridge or separately managed local server needs design and verification; no service, listener, firewall or configuration was changed and no inference was requested.

## Local Ollama request policy

Added an unintegrated policy that accepts only bounded native `/api/show` and `/api/chat` POST bodies for the installed Qwen model, rejects unknown top-level fields and excessive specified context/prediction limits, normalizes JSON, applies a 4,096-token prediction default and forces `keep_alive` to zero. A relay must forward the normalized output rather than the original bytes. Typecheck and two targeted tests passed.

The policy starts no relay, worker or model, and does not authenticate an endpoint, prevent cloud fallback, establish isolation or authorize inference. Actual Tirion/server compatibility remains unverified. The launcher remains fail-closed and no inference was performed.

## Local Qwen metadata

Read-only Windows `ollama.exe show` reports Qwen2, 7.6B parameters, Q4_K_M and a 32,768-token context length, with completion, tools and insert listed as capabilities. These are installed-model metadata, not verified inference, GPU fit, tool behavior or no-cloud enforcement. The earlier 131,072-token mock metadata was synthetic. No model was loaded or inference requested.

## Windows Ollama restart check

The installed Windows Ollama CLI's read-only model list reports `qwen2.5-coder:7b-instruct-q4_K_M`, ID `dae161e27b0e`, 4.7 GB. The sandbox blocked the first WSL interop socket attempt; the narrowly escalated repeat succeeded. This verifies a listed model, not inference, actual GPU fit, cloud-fallback prevention or secure routing from a Bubblewrap worker. No model was loaded.

## Restricted read-only Omega/Sonar demonstration

Implemented a separate one-cycle audit using actual Omega workflow/tool execution, the fixed unauthenticated public sandbox-main analysis reader, provenance bracket, synchronous Omega checkpoints and the existing durable event/fence/report components. It cannot invoke a worker or model, mutate a repository or Sonar, search issues, or run for six hours. It accepts only the historical expected baseline and stops on a different latest revision; it is not a genuine AI collaboration or a repair.

A real read-only run completed at 2026-12-18T09:18:35.471Z. Its bracketed public history reads matched revision `b18404e90319f579c76bfff74a158b462218623b`; the event report records one completed audit cycle and zero tasks. The private Git-ignored evidence is retained in `.omega/sandbox-readonly-audit-R70ZXA/`; `SANDBOX_AUDIT_HANDOVER.md` and `SANDBOX_AUDIT_DASHBOARD.html` were generated from its actual event log. This did not perform a new Sonar analysis, query a quality gate or verify a candidate. The adapter depends on TLS/DNS, rejects histories over one page, and cannot detect rollback/ABA; checkpoint and log directories require private durable trusted storage.

The first synthetic integration test failed because the Omega tool schema rejected forwarded input; the existing compatible schema resolved it on the sole retry. Typecheck and targeted tests passed; the full suite passed 746 tests with 12 opt-in tests skipped. For this bounded read-only audit, fixed endpoint/project/branch, no credentials or mutation, bounded reads, baseline validation and retained evidence are essential. For a real coding demonstration, separate worker containment, credential/egress isolation, authoritative termination and candidate handling remain essential, not optional production polish. The advanced launcher remains fail-closed; no inference or six-hour run occurred.

## Evidence index

Added `SUBMISSION_EVIDENCE.md` as a concise index of the historical deterministic sandbox repair, recorded CI/Sonar provenance, local artifacts and explicit missing demonstrations. It does not claim a genuine AI repair or overnight run, and notes the private Git-ignored evidence's portability limits. No code or test inputs changed; the latest full suite remains 745 passed and 12 skipped.

## Worker integration contract review

The existing in-worker frame protocol assumes its trusted runtime resolves execution only after all children stop; it then reads the candidate and emits a frame. Its fixed provider settings are for a Google mock bridge rather than Ollama, and the native runtime still refuses execution. Simply mapping a direct-child exit to success would violate this contract. A host cgroup supervisor that kills the entire worker before the output frame is emitted also needs separately trusted retained-workspace and collector coordination; this is not currently integrated. Prior same-UID migration and inherited-control-descriptor escape evidence mean `populated 0` alone is not a sufficient termination barrier. No worker was started or security gate changed in this review.

## Prototype dashboard integration

The logged-overnight prototype returns a static HTML dashboard alongside the structured report and Markdown handover from the same validated event snapshot. It does not publish files, monitor workers, bound the trusted callback or authorize replay. Typecheck and 13 targeted workflow/dashboard/handover tests passed. The production worker and durable unattended workflow remain incomplete and fail-closed.

## Historical evidence dashboard snapshot

Generated and inspected `HISTORICAL_CANDIDATE_DASHBOARD.html` using the retained deterministic candidate log and the existing read-only CLI. This is a static historical observation, not an unattended run, live monitor, AI repair or independent Sonar verification. No worker, provider or workflow was invoked. No code changed; the previous full suite result remains 745 tests passed and 12 skipped.

## Historical candidate handover

Added a read-only stdout CLI and generated `HISTORICAL_CANDIDATE_HANDOVER.md` from the retained deterministic candidate event log without overwriting an existing report. This is a historical candidate-run snapshot, not evidence of an overnight run, AI-generated repair or current Sonar state. The handover explicitly cautions that its events do not establish an overnight run or independently verify a repair. Typecheck and 11 targeted handover/logged-workflow tests passed. No worker, inference or live workflow was started; the production path remains fail-closed.

## Static evidence dashboard

Added a script-free, read-only HTML dashboard renderer and stdout CLI over validated execution logs. It shows recorded status, task and cycle observations and unresolved claims with explicit caveats; it has no process monitoring, network, worker launch or replay controls. Its output is a snapshot, not independent verification. The caller must protect the output and serialize access to the log. The CLI ran successfully against the retained deterministic candidate log with output discarded; it did not write or modify evidence. Typecheck and nine targeted dashboard/recovery/report tests passed.

Run `node node_modules/vite-node/vite-node.mjs src/evidence-dashboard-cli.ts <operation-id> <log-path>` and, if saving, redirect stdout only to a protected file distinct from the input log. This dashboard does not complete or authorize the real six-hour workflow; the live launcher remains fail-closed.

## Interrupted-log inspection

Added a read-only recovery observation that identifies claims lacking a later completion and flags duplicate or out-of-order cycle records in a validated event snapshot. It never authorizes replay or modifies fences, and cannot authenticate logs, detect unlogged effects or establish worker termination. A killed-child regression verifies the unresolved claim is visible after restart and replay remains refused. `npm run typecheck` and the targeted recovery, logged-overnight and execution-report tests passed (16 tests). This is not automatic recovery or a completed durable workflow; manual reconciliation and the fail-closed launcher remain necessary.

## Handover integration

The logged-overnight prototype now returns a Markdown handover and structured report from the same validated event snapshot. This adds no file publication, worker launch or automatic crash recovery; interrupted and ambiguous runs still require manual reconciliation. `npm run typecheck` and the targeted handover, execution-report and logged-overnight tests passed (16 tests). The genuine worker, durable six-hour workflow and dashboard remain incomplete and fail-closed.

## Offline morning handover renderer

Added `renderMorningHandover` to produce a readable Markdown handover from the existing validated execution log without starting a workflow or writing a report file. It reports recorded status, task and cycle counts and a recorded candidate digest, distinguishes claims from callback completions, and warns that events do not establish independent verification, isolation, authorization or a repair. Missing or malformed logs fail rather than producing invented results. The caller remains responsible for serialized access and protecting output.

`npm run typecheck` and the targeted handover, execution-report and logged-overnight tests passed (16 tests). This component does not complete the six-hour workflow, dashboard or production worker; the live launcher stays fail-closed.

## Restart recovery audit

The existing `main` worktree remains at `56b3c7f` with extensive uncommitted implementation and reports preserved. The private candidate evidence, five checkpoint files and existing handoff lock remain present; the target Docker fence directory is empty. No lock or retained evidence was removed. Six event records and the findings and report JSON parsed; five checkpoint envelope digests matched their payloads, without establishing authenticity. Node 22.24.0, npm 10.9.9, the systemd user manager, Bubblewrap, Tirion and cgroup v2 are present. No NightShield user unit or Ollama process was observed; no WSL-native Ollama executable was found in the checked paths. The Windows model store still contains the Qwen 7B manifest and the previously recorded 4.4 GiB blob by filename and size; neither was rehashed, and Windows Ollama runtime availability remains unverified.

Fresh local `npm run typecheck` passed and `npm test` passed **739 tests, with 12 opt-in tests skipped**. These checks do not establish real worker isolation, genuine inference or unattended-run readiness. Prior mock protocol failures involved a host-path wrapper, temporary-home trust, an invalid deny rule and synthetic context overflow; the later synthetic 131,072-token mock succeeded, not as real inference. Prior probes showed a surviving worker after a synthetic supervisor died in a scope, while the particular transient service tested cleaned up after its main process died. Neither CLI timeout nor completion proves authoritative termination. The production worker remains fail-closed.

## Isolated mock Ollama wire probe

Added an opt-in synthetic Ollama-native protocol fixture. A separately approved transient systemd user service ran installed Tirion inside a Bubblewrap network namespace with only loopback, isolated temporary home/workspace and no host credentials or model. The final run reported success against the synthetic server: it observed `POST /api/show` with top-level `model`, and `POST /api/chat` with top-level `messages`, `model`, `options` and `stream`; the returned marker was synthetic. Tools were denied. This was not genuine inference or an AI-generated repair.

Earlier attempts did not pass: a host-path wrapper could not execute inside the namespace; temporary-home trust and an invalid deny rule were corrected; and a mock advertising 4,096 context returned `incomplete` / `context_overflow`. The successful mock advertised **131,072 tokens as synthetic metadata**, not a measured real-model capability. The result does not establish real Qwen context/GPU fit, tool calls, streaming fidelity, local Ollama availability, cloud-fallback prevention or production worker containment. No real provider, model, credential, repair or six-hour workflow was used. `npm run typecheck` passed and the full default suite passed **729 tests, with 12 opt-in tests skipped**; the successful host probe was run directly inside the isolated service, not as the skipped Vitest wrapper.

## Scoped live analysis-history adapter

Added `SandboxAnalysisReader`, a read-only unauthenticated adapter pinned to the authorized sandbox project and `main` branch. It uses the fixed public Sonar history endpoint, refuses redirects and URL changes, bounds streamed response size and request duration, and sanitizes failures. Construction has no network effect; injected fetch is a trusted test seam. The adapter relies on platform TLS/DNS and does not authorize a repair or prevent source rollback.

A synthetic integration composes the adapter, provenance bracket and existing sandbox demo. A separately approved opt-in live test made two unauthenticated public history reads around a no-op observation and passed against the known post-merge revision. It did not search issues, invoke a worker, access credentials or perform a repair. The bracket deliberately rejects histories exceeding one page, cannot detect ABA/rollback or bind later actions, and the legacy demo is not automatically protected by it. `npm run typecheck` passed; the full default suite passed **729 tests, with 11 opt-in tests skipped**. The separately enabled live history test passed one test.

## Fixed-service controller crash test

Added an opt-in host regression around the fixed harmless Bubblewrap/sleep service. It waits for the uniquely named service to become active, SIGKILLs only its own local Node controller, then starts a fresh controller with the same operation ID. The second process returned `ambiguous` without replaying the fixture, and the unit was subsequently observed inactive or failed. The separately approved targeted real-host test passed. Its temporary test evidence is retained on ambiguity and removed only after success.

This covers a fixed sleep service and the local replay fence, not an actual NightShield engineering supervisor, authoritative cgroup quiescence, malicious-worker containment or candidate recovery. No model, provider or repair was invoked. `npm run typecheck` passed and the full default suite passed **720 tests, with 10 opt-in tests skipped**.

## Bubblewrap service fixture

Extended the existing fixed-sleep test fixture with an explicit Bubblewrap mode. It can construct only a fixed Bubblewrap namespace/mount configuration and `/usr/bin/sleep` for a bounded duration; arbitrary programs and environment input remain rejected. It retains the same durable operation-ID fence and is not wired to Tirion or real repairs.

A separately approved host smoke test ran both direct and Bubblewrap-wrapped one-second sleep services and checked the replay fence for each: both passed. This observes CLI completion in those controlled cases; it does not establish cgroup identity, `cgroup.kill`, `populated 0`, hostile escape prevention or crash recovery. The real launcher remains fail-closed. `npm run typecheck` passed and the default full suite passed **720 tests, with 9 opt-in tests skipped**.

## Fixed-worker host supervisor fixture

Added a real systemd user-service **test fixture** that accepts only a fixed `/usr/bin/sleep` command with a 1–5 second duration. It permanently claims a domain-separated operation ID in the existing checkpoint store before invoking fixed `systemd-run` arguments with delegation, `KillMode=control-group`, `ExitType=main`, and bounded service properties. It uses no shell or inherited CLI environment and returns only `observed-completion` or `ambiguous`. It cannot establish worker isolation, cgroup quiescence, absence of escape, daemon continuity or authorization; killing or timing out the CLI is not proof the unit stopped. The fixture does not clear a fence, run Tirion or connect to production workflows.

A separately approved opt-in real-host smoke test ran the one-second fixed sleep service once and observed a second attempt rejected by the temporary replay fence. It passed; its own temporary directory was removed on success and would have been retained on ambiguity. This does not test adversarial containment, supervisor crash recovery, actual `cgroup.kill`, or a real engineering worker. `npm run typecheck` passed and the ordinary full suite passed **719 tests with 8 opt-in tests skipped**; the separately enabled host smoke test passed one test. The real launcher remains fail-closed.

## Bracketed sandbox discovery integration

Added `runBracketedSandboxDemo` alongside the preserved legacy deterministic demo. It requires a trusted analysis reader and brackets actual Sentinel discovery using the independently authorized sandbox-main baseline before presenting the approval plan or invoking the candidate runner. A missing reader is refused at runtime; synthetic tests also verify an initial revision mismatch and an analysis change during discovery stop before approval or execution. The older `runApprovedSandboxDemo` remains unchanged as a caller-provenance path and is not automatically protected by the new bracket.

The reader and issue source must still be independently bound to the same project, branch and endpoint. The bracket does not prevent ABA or rollback, independently enforce read-only callbacks, or bind later execution to the observed analysis. It does not authorize repair. No live adapter or repair was run. `npm run typecheck` passed and the full suite passed **714 tests, with 7 opt-in tests skipped**.

## Analysis provenance bracket

Added an unintegrated `bracketSonarObservation` primitive. Given a trusted injected analysis-history reader and independently authorized project, branch and revision, it validates a complete bounded first page, checks newest-first unique records, and returns a caller observation only if the latest analysis ID, revision and timestamp match before and after it. Synthetic tests cover malformed and truncated responses, baseline mismatches, changes during observation, timestamp ambiguities and sanitized failures. Histories larger than one page of 100 are deliberately rejected.

This does not authenticate the reader, enforce the callback's read-only behavior, detect an ABA change or rollback, authorize a repair, or bind later actions to the observation. No live adapter or worker uses it; the caller must independently bind the source and protect the full workflow. `npm run typecheck` passed and the full suite passed **710 tests, with 7 opt-in tests skipped**.

## Main analysis provenance evidence

The owner retrieved authenticated SonarQube Cloud main-branch analysis history and reported project `flashvenkat_nightshield-sandbox`, analysis ID `3f2e3661-5880-4163-8150-c652f87da589`, revision `b18404e90319f579c76bfff74a158b462218623b`, analysis date `2026-12-17T18:20:00+0000`, the event `Green (was Red)`, and four historical analyses. This was owner-retrieved evidence, not an automated-worker observation.

Separately, an unauthenticated read-only fetch of the [owner-provided API URL](https://sonarcloud.io/api/project_analyses/search?project=flashvenkat_nightshield-sandbox&branch=main&ps=5) returned HTTP 200 and independently reproduced those values. The revision matches the independently queried post-merge main CI run [50124575496](https://github.com/flashvenkat/nightshield-sandbox/actions/runs/50124575496) head SHA; an MCP quality-gate query by the exact analysis ID returned `OK`. This establishes the observed historical main analysis/revision link, not an automated, race-free provenance or authorization mechanism for future repairs. The gate's coverage condition reports `OK`, actual `0.0`, threshold `80`; no 80% coverage claim follows.

## Additional Bubblewrap probes

A separately approved temporary scope established a positive control that the host could create an unprivileged user namespace; inside Bubblewrap with `--unshare-user --disable-userns`, the nested-user-namespace attempt was denied. A separate test held an open parent-cgroup directory descriptor in a Node parent, then used `spawnSync` with only standard streams to start an isolated child; that child did not expose that particular descriptor. The tests used harmless local processes and fresh scopes. They do not establish that every descriptor, IPC route, kernel interface or launch configuration is safe, and no real supervisor or worker was enabled.

## Analysis-provenance API research

SonarSource's [official API reference](https://api-docs.sonarsource.com/content/cloud/v1/openapi/apiproject_analyses/api_project_analyses_search) documents read-only `GET /api/project_analyses/search` with project and branch filters. A separate [example for a Server development snapshot](https://api-docs.sonarsource.com/content/home/usage-examples/inspect-project-analyses) illustrates `key` and optional `revision` fields; it is not a verified Cloud response contract. The session's currently exposed Sonar MCP tools do not provide that endpoint, and this research did not query the project's analysis-history response, prove unauthenticated access, or establish the current binding. No authentication or configuration was changed.

## Transient-service timeout probes

Two separately approved host tests used unique temporary systemd user services with `Delegate=yes`, `KillMode=control-group`, `ExitType=main` and `RuntimeMaxSec=2s`; each started a harmless sleep worker in a child cgroup. In the first, systemd reported `Result=timeout`, the original worker PID/start-time entry disappeared, and the cgroup was removed. In the second, the worker ignored TERM and the service additionally specified `TimeoutStopSec=2s` and `SendSIGKILL=yes`; it also reported `timeout`, the original worker entry disappeared and the cgroup was removed, with reported service runtime 4.312 seconds. The final signal was not independently observed, and this does not establish a universal deadline for uninterruptible tasks. Each probe stopped/reset only its own transient unit.

These tests demonstrate the observed host behavior for controlled workers, not a NightShield supervisor, adversarial isolation, durable recovery, or production readiness. No model inference, repair, global permission change or unrelated process termination occurred.

## Local IPC isolation probe

Two separately approved temporary Bubblewrap tests used host-local mock abstract and filesystem Unix sockets, without contacting an inference provider. In the strengthened test, a host positive control connected to both sockets, while the isolated child observed only `lo` in `/proc/net/dev` and could connect to neither. The mock server and temporary scope were cleaned up. This supports only those tested socket paths and that namespace/mount configuration; inherited descriptors, other IPC routes, real model routing, cloud fallback and production worker isolation remain unverified.

## Durable termination coordination

Added an unintegrated coordinator around the existing termination primitive using `LocalCheckpointStore.claimHandoff`. It validates options first, then creates a domain-separated permanent fence before any synthetic kill. A pre-existing, partial or failed claim returns ambiguous without invoking the transport; the fence is never cleared automatically. Tests cover concurrent callers, later process attempts and a real child SIGKILL after a synthetic kill begins, followed by a new process that does not repeat it.

This is not a real cgroup supervisor. The caller must independently bind a stable operation ID to one never-reused authorized cgroup and ensure every attempt uses the same trusted private durable store. Other actors or different IDs can still target that cgroup; a successful result is not replayed, and ambiguity requires manual reconciliation. The worker and live cgroup transport remain unimplemented and disabled. The full suite passed **678 tests with 7 opt-in tests skipped** after `npm run typecheck` passed. No real cgroup was targeted by the coordinator tests.

## Transient service crash probe

A separately approved real-host probe used a unique temporary systemd **user service** with `Delegate=yes`, `KillMode=control-group`, and `ExitType=main`. Its disposable main process started a harmless sleep worker in a child cgroup and then killed itself. In the corrected test, `systemd-run --wait` reported the expected SIGKILL failure, the original worker PID/start-time process entry disappeared, and the worker cgroup was removed after service termination. Cleanup stopped/reset only the uniquely named transient unit. An initial attempt reached a similar observation but included a trailing shell typo and exited 127; only the corrected run is counted as a pass.

This is evidence that systemd cleaned up that controlled user service after main-process death, unlike the earlier independent scope probe below. It is not proof of malicious-worker containment, arbitrary daemon failure handling, persistent recovery or duplicate prevention, and is not an implementation or integration of the NightShield supervisor. No unrelated processes or global permissions were changed.

## Disposable supervisor-crash probe

A separately approved real-host probe created a fresh delegated scope with disposable supervisor and harmless worker in sibling cgroups. After the worker reported readiness, the synthetic supervisor killed itself; the observer found the worker cgroup still populated. The separate observer then killed only that worker subtree and observed `populated 0`. Thus supervisor death alone did not stop the worker in this configuration; an independent recovery observer or equivalent reconciliation is required. This did not test a NightShield supervisor, restart logic, escape prevention or duplicate prevention, and it targeted no unrelated process.

## Cgroup termination primitive

Added `src/cgroup-termination.ts`, an unintegrated, trusted-transport-dependent primitive that issues at most one kill per call and observes bounded, validated `cgroup.events` snapshots. It returns `empty observed` only for a valid `populated 0` snapshot before its deadline; errors, malformed data, timeouts, exhausted reads and clock anomalies return `ambiguous`. The injected transport must independently bind a unique never-reused authorized cgroup, enforce operation bounds and honor cancellation; an empty observation is not proof of containment or authorization, and cancellation cannot reverse a kill already issued. Calls are not durably deduplicated across invocations. No live transport, supervisor, worker integration, or process signal is provided by this code.

After the change, `npm run typecheck` passed and the complete `npm test` suite passed **668 tests, with 7 opt-in tests skipped**. Fake-transport tests do not verify real-host termination, crash recovery or escape resistance.

## Host-managed worker investigation

The owner selected the host-managed WSL path. Installed Bubblewrap reports version 0.11.1. A separately approved, short-lived `--unshare-all` probe with a minimal read-only runtime, fresh `/proc` and `/dev`, temporary `/tmp`, and no host home completed successfully; this is only an executable-availability probe. A follow-up intended cgroup escape test stopped before launching Bubblewrap because `--disable-userns` requires explicit `--unshare-user`. After separate approval, the corrected test found that a deliberately inherited parent-cgroup directory descriptor remained reachable inside Bubblewrap. A separately approved repetition explicitly closed that descriptor before launch and then found the descriptor and two tested parent-cgroup paths unavailable. This establishes the need for explicit descriptor discipline, not that every descriptor or escape route is blocked. A later separately approved test launched a harmless Bubblewrap worker with a `sleep` child in a fresh delegated worker cgroup, observed multiple members after readiness, targeted that subtree with `cgroup.kill`, and observed `populated 0` while the supervising shell remained outside it. This is a single controlled lifecycle result; it does not prove worker escape prevention, fork-race resistance, crash recovery, durable fencing or a secure production launcher. No real Tirion worker was launched.

A viable design still requires a trusted supervisor with exclusive host-side cgroup authority, placement before untrusted execution, strict descriptor and IPC isolation, a minimal mount tree, separate verification of process and credential boundaries, and fail-closed termination and recovery. The existing runtime remains disabled. No source code changed during this investigation; the latest full verification remains 644 tests passed and 7 skipped with typecheck passing.

## Delegated cgroup supervision investigation

The owner reported a writable delegated cgroup v2 environment on the Ubuntu WSL2 host. A fresh, read-only temporary `systemd-run --user --scope --property=Delegate=yes` diagnostic, run outside the session sandbox with permission, independently observed writable `cgroup.procs`, `cgroup.subtree_control` and `cgroup.kill` and readable `cgroup.events` (`populated 1`, `frozen 0`). The temporary scope exited. This shows interface availability, **not** containment or termination. After separate approval, an additional temporary delegated scope created its own harmless worker subtree, observed `populated 1`, wrote `1` to that subtree's `cgroup.kill`, and observed `populated 0`; the test exited successfully. It did not synchronize to prove a child had started before the kill, and does not verify descendant containment, escape prevention or crash recovery.

Two further separately authorized real-host tests used fresh delegated scopes. One confirmed a live harmless `sleep` descendant was in the worker subtree while the supervisor remained in the parent, then observed `populated 0` after killing the worker subtree. The other showed that a same-UID process **could move itself from its worker cgroup back into the delegated parent**. Therefore this naive setup permits escape, and its empty-cgroup observation alone is not an authoritative barrier. A later separately approved fresh-scope test put a harmless child in the worker subtree, created user, mount and PID namespaces, mounted a private tmpfs over `/sys/fs/cgroup`, and found the delegated parent path absent both directly and via `/proc/1/root`. A subsequent separately approved test intentionally inherited an open descriptor to the parent cgroup; the namespaced child successfully migrated back using `/proc/self/fd/9/cgroup.procs` despite the hidden paths. A separately approved no-payload host probe of automatic subordinate-UID mapping, `unshare --user --map-auto true`, failed because `newuidmap` was not found; `newuidmap`, `newgidmap` and `getsubids` were absent from the inspected PATH. This does not prove every possible distinct-identity strategy is unavailable, and no helper was installed or global permission changed. Closing/restricting inherited control descriptors is necessary but not sufficient: host IPC, alternate mounts, concurrent migration, other namespace escapes, credentials, filesystem and network isolation remain unverified. These observations do not establish an authoritative termination boundary. No unrelated processes were targeted or global permissions changed.

A further separately authorized Docker integration probe used the existing locally authorized Node image, a fresh delegated scope, `--cgroup-parent`, `--network=none`, non-root UID, a read-only root filesystem and dropped capabilities for a harmless `sleep` process. Docker created the container but **failed to start it**: runc reported that the requested cgroup was in an invalid state for domain controllers. The cleanup trap removed the created container; a read-only follow-up listing confirmed it was absent. A later fresh scope reported `cgroup.type=domain`, available controllers and an empty `cgroup.subtree_control`; this does not establish the failed scope's exact state or explain the failure. No image was pulled and no container process or repair ran in that first probe. A second separately approved probe placed the supervisor in a sibling subgroup and enabled cpu, memory and pids controllers only within a fresh delegated scope. The harmless container started, but the daemon-reported PID (`633`) was not visible under the host `/proc`; the test therefore aborted before `cgroup.kill` and did not establish placement or termination. Its cleanup trap ran and a later read-only listing found no containers from the test image. Read-only `docker info` identifies the daemon as `docker-desktop` / Docker Desktop; the invisible PID is consistent with a separate daemon environment, but its precise PID/cgroup mapping remains unverified. No repair, model inference, image pull or global permission change occurred. Daemon placement, continuity, containment and isolation remain unverified.

Implemented a bounded, pure `cgroup.events` parser that rejects missing, duplicate or malformed state. Also corrected the worker cleanup contract: a rejected runtime execution is ambiguous and now preserves the extracted work tree for reconciliation instead of treating rejection as proof all descendants stopped. A successfully resolved trusted runtime is still required by contract to establish that its descendants stopped; no real runtime or independent quiescence attestation has been added. The existing launcher remains fail-closed.

A real supervisor still needs race-free placement before untrusted execution, a separate worker identity unable to migrate or manipulate supervision controls, a supervisor outside the termination subtree, a durable run fence, resource limits, bounded termination using `cgroup.kill`, a verified recursive `populated 0` barrier, coordinated reaping and bridge closure, crash recovery and independent filesystem/network isolation. A separate Docker daemon may place its workers outside a host supervisor's subtree. None of these properties is established by the parser or temporary scope diagnostic. No production integration is claimed.

`npm run typecheck` passed and the complete `npm test` suite passed **644 tests, with 7 opt-in tests skipped**. This includes local SIGKILL checkpoint regressions, not real cgroup supervisor crash, escape, or descendant-termination integration tests. The downloaded model and retained evidence were not modified.

## Ollama compatibility fixture

Added a test-only `buildOllamaTirionProfileFixture` pinned to the approved Qwen2.5-Coder 7B model. It sets the documented Build provider/model arguments, disables subagents, requests a required shell sandbox, uses fail-on-ask and bounds each turn's model requests and the fixture timeout. An Omega workflow test passes it to a **mocked** command sandbox; tests make no provider request and start neither Tirion nor Ollama. The fixture is not wired to the real worker or secure launcher, and neither `TIRION_OFFLINE` nor these arguments prove endpoint identity, no cloud fallback, isolation, or authoritative process termination. The Google fixture and fail-closed launcher remain unchanged. Full verification: `npm run typecheck` passed and `npm test` passed **622 tests with 7 opt-in tests skipped**.

## Approved Qwen2.5-Coder download

Following separate owner approval, the existing Windows Ollama CLI pulled `qwen2.5-coder:7b-instruct-q4_K_M`. The first sandboxed attempt failed because WSL interop could not create its socket; after a separately approved outside-sandbox retry, Ollama reported SHA-256 verification, manifest publication and `success`. A read-only filesystem listing observed the model manifest and a ~4.4 GiB blob named `sha256-60e05f2100071479f596b964f89f510f057ce397ea22f2833a0cfe029bfc2463`. This is not a separately computed hash or proof of GPU fit. No inference, software installation, model execution or cloud configuration change was performed. The original inventory below is the pre-download observation.

Inference remains separately approval-gated and fail-closed pending verified network isolation, no cloud fallback, provider integration and authoritative worker termination. The download does not authorize a six-hour run.

## Local Ollama and LM Studio investigation

A bounded, read-only inventory found Windows Ollama at `AppData/Local/Programs/Ollama/ollama.exe` and LM Studio at `AppData/Local/Programs/LM Studio/LM Studio.exe`. The checked Windows Ollama store had an empty `blobs` directory and no `manifests`; the Windows LM Studio store contained a ~4.34 GiB Llama 3.1 8B Q4 GGUF, not the requested Qwen coding model. No WSL-native Ollama or LM Studio was found on the checked PATH, and checked standard WSL model stores were absent or inaccessible. Custom Windows/WSL paths and other drives were not exhaustively searched. No executable, GPU, inference or model fit was tested.

The [Ollama model catalog](https://ollama.com/library/qwen2.5-coder) lists Qwen2.5-Coder 7B at 4.7 GB and 3B at 1.9 GB; its [7B model metadata](https://ollama.com/library/qwen2.5-coder/blobs/60e05f210007) identifies Q4_K_M quantization, and [tags](https://ollama.com/library/qwen2.5-coder/tags) include explicit `7b-instruct-q4_K_M` and `3b-instruct-q4_K_M` variants. A 4.7 GB file is a plausible starting point for a 6 GB GPU, **not proof of fit**: context/KV cache, runtime overhead, and other GPU use matter. The 3B variant is a lower-memory fallback; quality and tool use are not verified. With the existing Windows runtime, an installation is not currently recommended; if a runtime must be installed later, use the [official Windows guide](https://docs.ollama.com/windows) or [Linux guide](https://docs.ollama.com/linux), only after approval.

Ollama's [FAQ](https://docs.ollama.com/faq) documents `OLLAMA_NO_CLOUD=1` and `disable_ollama_cloud` for disabling its cloud features. Neither is currently verified on the installed server and neither alone is an OS-enforced outbound network boundary. A separately verified local-only inference boundary must block external egress and prohibit alternate hosted routes, while the trusted worker lifecycle must still establish authoritative termination. No configuration was changed.

Tirion 0.5.0.983 documents an Ollama provider and Build model overrides; Omega supports command-subagent orchestration. NightShield's current Tirion profile is a Google-only compatibility fixture, not a real Ollama adapter, and the launcher remains fail-closed. A real Omega → Tirion → Ollama path, tool calling, role/routing restrictions and prevention of cloud fallback remain untested. No provider request, inference, model download, installation or credential read was performed. Existing source and evidence remain intact.

## Further read-only provenance check

GitHub job metadata confirms that the historical main CI `sonar` job `154555586929` succeeded. An explicit read-only request for that job's log returned success but no output. Thus this check did not retrieve an analysis ID or independently reproduce the recorded scanner revision, and the analysis-to-revision binding remains unresolved. No credentials or configuration were changed.

## Further continuation — Docker fence observation

Added `src/docker-fence-inspection.ts`, a Linux-only read-only diagnostic for the existing shared Docker fence. It reports an absent fence, a syntactically valid container-name marker, or an incomplete/invalid fence, without invoking Docker, modifying artifacts, or authorizing retries. A marker is a point-in-time observation, not proof of ownership, current container state, termination or quiescence; even absence is not proof that retry is safe. The private root and ancestors must remain trusted and protected from replacement. Symlinks and malformed, oversized or unsafe-mode markers are rejected; no retained evidence was changed. Authoritative worker termination, real isolation and daemon-continuity verification are still missing.

After this change, `npm run typecheck` passed and the full `npm test` suite passed **616 tests with 7 opt-in tests skipped** (44 files passed, 6 skipped). The opt-in Docker, target and wire integrations were not rerun.

## Subsequent continuation — live Sonar and local hardening

This section supersedes the earlier session-specific statements below where they differ. No six-hour run, inference request, live repair, push, merge, or NEXUS modification was performed.

- **Live read-only Sonar:** the existing MCP connection responded for the authorized `flashvenkat_nightshield-sandbox` project. Its `main` branch is LONG with analysis time `2026-12-17T18:20:00+0000`; the main quality gate reports `OK`. S3516 `AaKBoIkuqL_06fsmpIpd` and S3923 `AaKBoIkuqL_06fsmpIpe` are `CLOSED`, and the main OPEN/CONFIRMED search returned zero. No issue status was changed. The quality-gate response reports the new-coverage condition `OK` despite actual `0.0` and threshold `80`; this is not evidence that 80% coverage was achieved.
- **Provenance remains incomplete:** the current branch response did not expose a Sonar analysis ID or SCM revision. Read-only GitHub metadata confirms that successful main push CI run [50124575496](https://github.com/flashvenkat/nightshield-sandbox/actions/runs/50124575496) used commit `b18404e90319f579c76bfff74a158b462218623b` and its time is consistent with the Sonar observation. A fresh attempt to extract the scanner revision or analysis ID from the CI log returned no matching output. The earlier report records a scanner revision line, but this continuation did not independently reproduce it. Timestamp correlation and caller-supplied values do not establish machine-verifiable binding. The next provenance milestone is an independently authorized read-only analysis-history/SCM-revision source returning both the analysis ID and revision, with an explicit comparison to the sandbox baseline and a test for mismatch before candidate generation.
- **Durability:** `appendExecutionEvent` now syncs the parent directory after each synced append. A regression injects directory-sync failure and confirms the error propagates even when the event is already visible. The caller must reconcile that ambiguous outcome rather than blindly retry. Trusted, already-durable ancestors and a filesystem honoring sync remain assumptions; this does not atomically commit a worker effect and log.
- **Scheduling groundwork, not a runnable overnight workflow:** `src/overnight-schedule.ts` adds an in-memory, serial scheduler with injected trusted clock, wait and task functions, a six-hour maximum, a cycle cap, no automatic retry after task failure, and clock/abort stop reasons. Synthetic-clock tests exercise the boundaries. It is not connected to Omega, Sonar, a worker, durable checkpoints or reporting; its deadline prevents new task starts but cannot stop an already running task, and cancellation requires cooperation. It is neither an authoritative timeout nor a safe six-hour launch command.
- **Worker and provider:** existing Docker primitives impose resource and network restrictions and retain fences on ambiguous lifecycle operations, but the native worker remains intentionally fail-closed. The sandbox-visible cgroup mount is read-only; a trusted supervisor, descendant quiescence and deployment isolation have not been verified. No independently verified provider-enforced zero-additional-spend option was identified; local request caps and historical provider status are not such a guarantee. A practical next worker milestone is a read-only reconciliation diagnostic that never removes fences, followed by independently verified supervisor and isolation tests before any real execution.
- **Checks:** `npm run typecheck` passed and the complete `npm test` suite passed **611 tests**, with **7 opt-in tests skipped** (43 files passed, 6 skipped). The run included real child-process SIGKILL recovery regressions; it did not rerun opt-in Docker, target or real-provider integration tests. The retained evidence and its handoff fence were not changed.

## Status

NightShield remains a prototype, **not ready for a genuine unattended AI repair or a six-hour run**. The prior sandbox demonstration was deterministic; no AI-generated repair, inference-provider request, fresh Sonar result, new repair, remote mutation, or six-hour run occurred in this continuation. The deterministic adapter remains unchanged. Existing uncommitted work and the private `.omega/` evidence were preserved.

## Phase 1 — audit and retained evidence

- Node is v22.24.0; the direct local dependency listing includes Omega core, memory, and SDK 1.4.1. A separate local audit reported `omega --version` 1.4.1 and Tirion 0.5.0.983+a793bae22837. The Omega workflow already uses `AgentWorkflowRunner`, `OmegaRuntime`, tool steps and synchronous checkpoint callbacks; the Tirion profile in `src/engineer.ts` is expressly an offline compatibility fixture, not a secure launcher.
- The retained candidate report and six recorded events describe a completed **deterministic candidate-generation** run, with independent functional verification recorded, but no Sonar reanalysis or live application authorized in that run. Later separately approved merge evidence is documented in [DAY_1_REPORT.md](DAY_1_REPORT.md); it was not re-queried in this continuation.
- All five retained checkpoint envelopes passed their SHA-256 payload checks; a finished checkpoint lists the input, Sentinel, Engineer and final nodes as complete. Checksums detect corruption, not tampering or authorization. This inspection did not replay checkpoints or modify artifacts.
- The retained handoff file contains only `handoff attempted`. `LocalCheckpointStore.claimHandoff` creates it exclusively before worker entry as a permanent replay fence, not a PID-bearing lock: its contents cannot establish active ownership or prove the external effects. It remains intact. The inspected candidate and target Docker fence directories were empty. The log, report and historical merge evidence aid human reconciliation but do not authorize clearing the fence or retrying. Candidate publication and log updates are not an atomic transaction.
- SonarQube MCP tools were not exposed in the available session tool catalog, so the connection and current findings could not be verified. Prior historical results are not fresh observations. A session with the SonarQube MCP connection exposed is needed for a read-only recheck.

## Phase 2 — AI integration investigation

A separate read-only local configuration audit reported local inference endpoints configured but last reported unavailable, and hosted providers marked not configured by Tirion. This is not a live availability test, a complete inventory of credentials elsewhere, or a billing guarantee. No credentials were read, no models installed, and no inference requests made. Earlier mock wire and provider-boundary tests do not prove real inference or isolation.

The existing launch prerequisites explicitly remain unmet: enforced worker and filesystem isolation, authoritative descendant termination, a compatible credential-isolating broker and provider-only network controls, independently verified zero-additional-spend enforcement, and integrated authorization. `launchTirionSecurely` and the advanced worker runtime remain fail-closed. The simplest sound path is to retain that gate and use one verified isolation/supervision mechanism and one bounded provider path, rather than relabeling the mock runner or free-tier status as a production boundary. Which local model or provider can satisfy these conditions is not yet established; any additional provider request needs approval.

## Phase 3 — local recovery improvement

- A failed or previously claimed handoff now makes the reported workflow require reconciliation, even if the current attempt did not enter its worker. It does not clear the fence or retry. Existing worker failures remain conservatively marked for reconciliation.
- A new regression interrupts a real child process with SIGKILL **after** it has durably claimed the handoff but **before** entering the worker. A separate surviving process resumes from the saved Omega checkpoint, verifies that the worker is not called, and observes a failed rather than replayed run. Existing tests also cover interruption before the claim and during a worker effect. This is a local process-crash test, not proof of power-loss durability or remote exactly-once semantics.
- One fence covers an entire grouped handoff. Changing the caller-provided operation key or checkpoint directory breaks its cross-attempt protection; after a claim, even a crash before worker entry needs manual reconciliation. The directory and ancestors must be trusted and shared by all attempts. The local execution log syncs file contents but its creation is not independently established as directory-durable; log and external effects remain non-atomic.

## Phase 4 — overnight design and blockers

**There is no executable genuine six-hour workflow or safe launch command yet.** Preparing or naming a command as if it ran the missing secure integration would misrepresent readiness. Do not launch a substitute six-hour job or infer elapsed work from a plan.

The intended bounded workflow should, once the blockers are resolved and the launch is separately approved:

1. Use only the independently authorized NightShield sandbox, pin the current clean baseline and a trusted isolated worker image, and establish a durable operation identity and private checkpoint/log locations.
2. On a bounded cadence for at most six hours, perform read-only, project-scoped Sonar discovery and bind findings to an independently verified analysis and baseline. Skip unchanged completed tasks using durable identities; halt for any ambiguous claim or effect rather than replay it.
3. For separately authorized candidate generation, invoke a genuinely bounded Tirion worker under Omega with verified process termination, isolated filesystem and credentials, constrained egress, and independently enforced zero-additional-spend. Apply neither candidate nor remote change automatically. Preserve the deterministic adapter as a clearly labeled fallback, not AI output.
4. Independently validate candidate diffs and run bounded offline functional tests. A later authorized Sonar analysis is needed for any claim about remediation. Do not weaken quality rules or conflate candidate results with main-branch results.
5. Record actual UTC timestamps, structured non-secret run/discovery/task/recovery observations, checkpoint identities and stop reasons. On interruption, preserve partial logs and fences, require reconciliation for ambiguity, and generate a morning report from actual events only. Add a six-hour deadline, scheduling, and genuine recovery events only when their implementation and behavior can be tested.

The current reporting module provides structured events and a derived report, but no six-hour scheduler or complete durable recovery protocol. A fresh, independently authorized launch command must be supplied only after those components and the real security boundaries are implemented and verified.

## Verification and remaining work

- `npm run typecheck`: passed.
- `npm test`: **602 passed, 7 opt-in tests skipped** (42 test files passed, 6 skipped). The full run included the new SIGKILL boundary regression. Opt-in real Docker, target and wire integration tests were not rerun.
- Remaining: expose and verify SonarQube MCP read-only; manually reconcile retained effects without overriding ownership; establish analysis-ID/baseline provenance; implement and verify an isolated, bounded real worker and provider path with enforceable zero-additional-spend; improve log-creation durability and end-to-end recovery; implement and test the bounded six-hour scheduler/reporting; obtain explicit approval before an actual run or other consequential actions. Do not modify NEXUS, push, merge, or expose credentials.
