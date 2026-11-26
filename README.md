# Agent PM Control Plane

Single-tenant project management and issue tracking control plane for autonomous coding agents, built in TypeScript on Cloudflare Workers.

This system replaces GitHub Issues and GitHub Projects as the system of record for work items, dependency DAGs, task leases, checkpoints, and human approval gates. GitHub remains the source of truth for Git branches, Pull Requests, and CI check signals.

## Architecture

| Component | Cloudflare primitive | Files | Responsibility |
| :--- | :--- | :--- | :--- |
| API, MCP, and SPA gateway | Workers + Static Assets | `src/index.ts`, `src/api/routes.ts` | Serves `/api/v1/*`, Streamable HTTP `/mcp`, `/webhooks/github`, `/ws/projects/:projectId`, and `web/dist` |
| Lease and DAG coordinator | SQLite Durable Object (`ProjectCoordinatorDO`) | `src/do/ProjectCoordinatorDO.ts` | One DO instance per `projectId` for atomic task claims, monotonic fencing tokens, cycle detection, alarm-based lease expiry, budget quarantine, and hibernatable WebSockets |
| Relational database | Cloudflare D1 (`DB`) | `migrations/0001_initial.sql`, `src/services/work-items.ts` | Stores projects, repositories, work items, dependencies, checkpoints, PR links, review findings, approval gates, webhook delivery IDs, and actors |
| Artifact store | Cloudflare R2 (`ARTIFACTS_BUCKET`) | `src/services/artifacts.ts` | Stores immutable `VerificationPacket` and execution log blobs under `artifacts/<workItemId>/<prefix>-<ulid>.json` and streams reads through `GET /api/v1/artifacts/*` |
| Async webhook pipeline | Queues (`GITHUB_EVENTS_QUEUE`) + Workflows (`PrReconciliationWorkflow`) | `src/github/webhook.ts`, `src/workflows/PrReconciliationWorkflow.ts`, `src/workflows/reconcile.ts` | Verifies HMAC-SHA256 webhook signatures, deduplicates `X-GitHub-Delivery`, and reconciles PR, review, and CI check events |
| Human-on-the-loop UI | React 19 + Vite SPA | `web/src/` | Execution Board, Dependency DAG view, Approval Inbox, and Agent Telemetry & Budget dashboard |

## Local development

Prerequisites are Node.js 24 or newer and `npm`.

1. Install dependencies and copy the local environment template.

   ```bash
   npm install
   cp .dev.vars.example .dev.vars
   ```

2. Apply the D1 migration to your local SQLite state and build the frontend bundle.

   ```bash
   npm run db:migrate:local
   npm run build:web
   ```

3. Start the local Worker server.

   ```bash
   npm run dev
   ```

4. Open `http://localhost:8787` and click **Load Demo Data**, or seed via `curl` when `DEV_BYPASS_AUTH=true`.

   ```bash
   curl -X POST http://localhost:8787/api/v1/dev/seed
   ```

5. Run typechecking, the Workers runtime test suite (`@cloudflare/vitest-plugin`), and packaging verification.

   ```bash
   npm run typecheck
   npm test
   npm run dry-run
   ```

## Remote MCP server

Coding agents connect over Streamable HTTP at `/mcp` with an `Authorization: Bearer <token>` header. Tokens map to SHA-256 hashes in the `actors` table and enforce role scopes so builder agents cannot approve their own work.

| Tool | Required scope | Purpose |
| :--- | :--- | :--- |
| `list_ready_tasks` | `tasks:read` | Returns unblocked, unleased `ready` or `changes_requested` tasks ordered by priority |
| `get_task_context` | `tasks:read` | Returns a compact context bundle with spec, criteria, latest 3 checkpoints, PR state, R2 artifact URIs, and `<untrusted_github_data>`-fenced external comments |
| `claim_task` | `tasks:claim` | Atomically leases a task inside `ProjectCoordinatorDO` and returns `leaseId`, `fencingToken`, `expiresAt`, and `recommendedBranch` |
| `renew_lease` | `tasks:claim` | Extends an active lease (capped at 3600 seconds) after checking the fencing token |
| `save_checkpoint` | `tasks:write` | Persists decisions, touched files, Git branch/SHA, and `nextStep`; quarantines the task if turn or USD budgets are breached |
| `submit_for_review` | `tasks:write` | Writes a `VerificationPacket` to R2, links PR metadata, checks `trust_boundary_globs_json`, and routes to `awaiting_human_approval` or `in_review` |
| `record_review_finding` | `reviews:write` | Records `path:line` review findings and rejects non-human actors reviewing a task they built (`403 ACTOR_SEPARATION_VIOLATION`) |
| `request_human_approval` | `approvals:request` | Pauses execution, creates a pending approval gate, and releases the lease without counting against `attempts_used` |
| `create_subtask` | `tasks:create` | Decomposes an epic into child tasks with `blockedBy` edges after running server-side DFS cycle detection |

## REST API and WebSockets

- **Health and auth.** `GET /api/v1/health`, `GET /api/v1/config`, `GET /api/v1/me`, `GET/POST /api/v1/actors`, and dev-only `POST /api/v1/dev/seed` (returns `404` unless `DEV_BYPASS_AUTH=true`).
- **Projects and repositories.** `GET/POST /api/v1/projects`, `GET/POST /api/v1/projects/:projectId/repositories`.
- **Boards, DAG, inbox, and telemetry.** `GET /api/v1/projects/:projectId/board`, `ready-tasks`, `dag`, `inbox`, `telemetry`, and `GET/POST /api/v1/projects/:projectId/work-items`.
- **Work item lifecycle.** `GET /api/v1/work-items/:id`, `GET /api/v1/work-items/:id/context`, `POST/DELETE /api/v1/work-items/:id/dependencies`, and `POST` actions for `claim`, `renew`, `checkpoint`, `submit-review`, `review-findings`, `request-approval`, `block`, and `reset-quarantine`.
- **Approvals, artifacts, and live updates.** `POST /api/v1/approval-gates/:gateId/decide`, `GET /api/v1/artifacts/*`, and WebSocket upgrades on `GET /ws/projects/:projectId`.

## GitHub App integration

Create a single-tenant GitHub App with these repository permissions.

- **Contents.** Read-only.
- **Pull requests.** Read and write.
- **Checks and Commit statuses.** Read-only.
- **Metadata.** Read-only.
- **Issues and Projects.** No access.

Point the App webhook URL at `/webhooks/github` and subscribe to `pull_request`, `check_suite`, `check_run`, `pull_request_review`, and `issue_comment`. PRs link to work items via `Work-Item: <KEY>` in the PR body or a branch named `work/<KEY>-*`. When a linked PR merges, `PrReconciliationWorkflow` marks the work item `done` and unlocks downstream tasks in `ProjectCoordinatorDO`.

## Configuration and secrets

Non-secret configuration lives in `wrangler.jsonc`. Sensitive values belong in `.dev.vars` locally and Wrangler secrets in production.

| Variable | Required in prod | Purpose |
| :--- | :--- | :--- |
| `DEV_BYPASS_AUTH` | No (leave unset) | Enables local human dev bypass and `POST /api/v1/dev/seed` when set to `true` |
| `GITHUB_APP_ID` | For GitHub writes | Numeric GitHub App ID used to mint RS256 installation JWTs |
| `GITHUB_APP_PRIVATE_KEY` | For GitHub writes | PKCS#8 or PKCS#1 PEM private key for signing GitHub App JWTs via Web Crypto |
| `GITHUB_WEBHOOK_SECRET` | Yes | Shared secret used to verify `X-Hub-Signature-256` on `/webhooks/github` |
| `CF_ACCESS_TEAM_DOMAIN` | For human UI auth | Cloudflare Access team domain (`<team>.cloudflareaccess.com`) for `Cf-Access-Jwt-Assertion` verification |
| `CF_ACCESS_AUD` | For human UI auth | Cloudflare Access application audience tag |
| `ALERT_WEBHOOK_URL` | No | Optional webhook notified when a work item enters `awaiting_human_approval` or `quarantined` |
| `READY_TASK_WEBHOOK_URL` | No | Optional webhook notified when a work item becomes `ready` |
| `APP_BASE_URL` | Recommended | Public Worker origin used in outbound PR verification links |

## Production deployment and CI/CD

1. Create Cloudflare resources and update `database_id` inside `wrangler.jsonc`.

   ```bash
   npx wrangler d1 create agent-pm-db
   npx wrangler r2 bucket create agent-pm-artifacts
   npx wrangler queues create github-events-q
   npx wrangler queues create github-events-dlq
   ```

2. Apply the D1 schema to the remote database and upload secrets.

   ```bash
   npx wrangler d1 migrations apply agent-pm-db --remote
   npx wrangler secret put GITHUB_WEBHOOK_SECRET
   npx wrangler secret put GITHUB_APP_ID
   npx wrangler secret put GITHUB_APP_PRIVATE_KEY
   npx wrangler secret put CF_ACCESS_TEAM_DOMAIN
   npx wrangler secret put CF_ACCESS_AUD
   ```

3. Build and deploy manually, or use GitHub Actions.

   ```bash
   npm run build:web
   npx wrangler deploy
   ```

The workflow in `.github/workflows/ci.yml` runs `npm run build:web`, `npm run typecheck`, `npm test`, and `npx wrangler deploy --dry-run` on every push to `main` and every pull request. Pull request previews (`preview` and `cleanup-preview`) and production deploys (`deploy`) activate automatically once `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` are set in GitHub repository secrets.

## Documentation

- [Getting started](docs/getting-started.md) step-by-step setup for local development, Remote MCP agent onboarding, and Cloudflare deployment.
- [Glossary of terms](docs/glossary.md) for human operators and coding agents (states, fencing tokens, DAG rules, scopes, and error codes).
- [Interactive slide deck](docs/slides/index.html) walking through architecture, MCP tools, and every Web UI view.

## Scripts and repository layout

| Script | Command |
| :--- | :--- |
| `npm run dev` | Runs `wrangler dev` locally |
| `npm run build:web` | Builds the React SPA into `web/dist` |
| `npm run cf-typegen` | Regenerates `worker-configuration.d.ts` from `wrangler.jsonc` |
| `npm run typecheck` | Runs `wrangler types`, Worker/test `tsc --noEmit`, and `web` `tsc --noEmit` |
| `npm test` | Runs Vitest inside `workerd` via `@cloudflare/vitest-plugin` |
| `npm run db:migrate:local` | Applies D1 migrations to local `.wrangler` state |
| `npm run dry-run` | Builds `web/dist` and runs `wrangler deploy --dry-run` |

```text
.
├── .github/workflows/ci.yml
├── docs/
│   ├── getting-started.md  Local setup, MCP onboarding, and deployment guide
│   ├── glossary.md         Term definitions for users and coding agents
│   └── slides/             Offline 12-slide feature and UI walkthrough deck
├── migrations/0001_initial.sql
├── src/
│   ├── api/            Hono REST router and artifact streaming
│   ├── auth/           Bearer token, Cloudflare Access JWT, and scope guards
│   ├── do/             ProjectCoordinatorDO (leases, fencing, DAG, alarms, WS)
│   ├── domain/         Types, Zod schemas, state machine, DAG, glob, fencing, ULID
│   ├── github/         App JWT auth, webhook HMAC verification, ETag client
│   ├── lib/            Structured JSON logger and DomainError helpers
│   ├── mcp/            Remote Streamable HTTP MCP server (9 tools)
│   ├── services/       D1 queries, R2 artifacts, webhooks, dev seed
│   └── workflows/      PrReconciliationWorkflow and event reconciliation
├── test/               Vitest + workerd unit, integration, and concurrent soak suites
├── web/                React 19 + Vite human oversight SPA
└── wrangler.jsonc
```
