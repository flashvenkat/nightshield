# NightShield

**You sleep. We secure.** — Team NightChill

NightShield is an early-stage project for evidence-backed autonomous remediation. This repository currently contains local compatibility checks, not a production remediation service. No automated repairs, Sonar verification, PR creation or overnight run are claimed.

## Prerequisites

Node.js >=22.18.0 and npm. Install pinned dependencies with `npm ci`, then run `npm run typecheck` and `npm test`. Tests use local deterministic fixtures; they do not invoke a model or access SonarQube.

## Security and scope

Never commit credentials. SonarQube Cloud EU hosted MCP is the planned read-only integration; Vortex is disabled. Until explicitly authorized and verified, do not run unattended models or mutate remote repositories. The intended maximum additional paid spend is zero.

## Current limitations

The Tirion adapter is a local compatibility fixture, not a secure or production-ready worker. It has not run Tirion or a model. `src/sentinel.ts` provides model-free, read-only SonarCloud MCP issue discovery with validated results; a nonempty sandbox response has been observed, but its integration as a native Omega agent has not been verified. Engineer, durable recovery, PR handling and independent repair validation are not implemented. Do not use this code for remediation.

Licensed under Apache-2.0.
