# ProjectZ Review Checklist

Reviewers running `projectz-review-gate` must verify every item below against the committed SHA-bound delta, `AGENTS.md`, and `test/guardrails.test.ts`.

## 1. Architecture Invariants (`AGENTS.md`)

- **State machine ownership:** All XState v6 work-item lifecycle transitions and budget quarantine rules live in `src/domain/state-machine.ts`. Reject ad-hoc status mutations in `src/api/routes.ts` or `src/services/`.
- **Single-writer coordination:** `ProjectCoordinatorDO` (`src/do/ProjectCoordinatorDO.ts`) remains the single writer per `projectId` for atomic task claims, monotonic fencing tokens, DAG cycle detection, and D1 projections.
- **Single source of domain contracts:** Shared Zod schemas, inferred types, `ActorScope` permissions, `worker-protocol.ts` contracts, and `glob.ts` matchers are defined once in `src/domain/` and imported by the Worker, `web/src/`, and `worker-client/src/`. Reject hand-duplicated schemas or glob logic in `web/src/api.ts` or `worker-client/`.

## 2. Boundary Validation and Security

- **Strict boundary parsing:** Untrusted JSON and external payloads are parsed through `parseJsonWithSchema` (`src/lib/json.ts`) or Zod schemas at the boundary. Reject `as any` or `as unknown as` casts on raw JSON.
- **Untrusted external data fencing:** External PR/MR comments and webhook payloads rendered for agents stay wrapped in `<untrusted_github_data>` fencing.
- **Secrets and auth config:** Per-project VCS secrets use AES-256-GCM encryption via `SETTINGS_ENCRYPTION_KEY` (`src/lib/secret-box.ts`) and never leak plaintext credentials in API responses or logs. `DEV_BYPASS_AUTH` remains unset in `wrangler.jsonc`, and preview bindings stay isolated from production bindings.
- **Error redaction:** Unexpected internal errors in REST and `/mcp` responses are redacted (`INTERNAL_ERROR` / `"Internal server error"`) without leaking table names or stack internals.

## 3. Actor Separation and Scopes

- **Scope enforcement:** Every REST route and MCP tool enforces closed `RequiredScopeSchema` scopes via `requireScope`.
- **Actor separation:** Non-human actors cannot claim reviews or submit verdicts/findings for work items they previously built or leased (`403 ACTOR_SEPARATION_VIOLATION`).

## 4. Verification and Docs Sync

- **Verification gate:** `npm run check` (`lint`, `typecheck`, `test`, `test:worker`, `test:web`, `build:worker`, `dry-run`) passes cleanly.
- **Live proof for runtime/UI changes:** Live Worker, Solid SPA, REST API, or `/mcp` changes include isolated local Wrangler verification per `.agents/skills/verify-projectz/SKILL.md`.
- **Docs and skill sync:** Registered MCP tools in `src/mcp/server.ts` match the `## Remote MCP server` table in `README.md` and tool references in `skills/*/SKILL.md`.
- **UI screenshots:** Any rendered UI change includes synthetic before/after or single screenshots uploaded via `projectz-upload-screenshot`.
