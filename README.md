# Agent PM Control Plane

Single-tenant project management and issue tracking control plane for autonomous coding agents, built in TypeScript on Cloudflare Workers.

This system replaces GitHub Issues and GitHub Projects as the system of record for work items, dependency DAGs, task leases, checkpoints, and human approval gates. Git providers (GitHub, GitLab, Gitea, and Forgejo) remain the source of truth for Git branches, Pull/Merge Requests, and CI check signals.

Docs site (GitHub Pages): https://virasak.github.io/projectz/ with a landing page, the multi-page [user manual](https://virasak.github.io/projectz/manual/), compiled guides, and the [feature walkthrough](https://virasak.github.io/projectz/slides/). Sources live in `docs/manual/chapters/` and `docs/*.md`, built into gitignored `docs/dist/` via `npm run build:docs` and deployed by `.github/workflows/pages.yml`.

## Architecture

| Component | Cloudflare primitive | Files | Responsibility |
| :--- | :--- | :--- | :--- |
| API, MCP, and SPA gateway | Workers + Static Assets | `src/index.ts`, `src/api/routes.ts` | Serves `/api/v1/*`, Streamable HTTP `/mcp`, `/webhooks/projects/:projectId/:provider`, `/ws/projects/:projectId`, `/ws/projects/:projectId/worker`, and `web/dist` |
| Lease and DAG coordinator | SQLite Durable Object (`ProjectCoordinatorDO`) | `src/do/ProjectCoordinatorDO.ts`, `src/do/*.ts` | One DO instance per `projectId` for atomic task claims, monotonic fencing tokens, cycle detection, alarm-based lease expiry, budget quarantine, `worker_clients`, `worker_dispatch_state`, `worker_logs`, `review_leases`, and hibernatable WebSockets |
| Relational database | Cloudflare D1 (`DB`) | `migrations/`, `src/services/work-items.ts`, `src/services/device-auth.ts`, `src/services/push-subscriptions.ts`, `src/vcs/settings.ts` | Stores projects, repositories, encrypted per-project VCS settings, work items (nullable `spec_feedback` from `migrations/0013_spec_feedback.sql`), dependencies, checkpoints, PR links, review findings, review leases, approval gates, webhook delivery IDs, `vcs_reconcile_effects` (`migrations/0014_vcs_reconcile_effects.sql`), actors (with Ed25519 public key fingerprints), `worker_device_enrollments`, `push_subscriptions`, and `agent_usage_events` (nullable `effort` from `migrations/0012_usage_effort.sql`) |
| Artifact store | Cloudflare R2 (`ARTIFACTS_BUCKET`) | `src/services/artifacts.ts` | Stores immutable `VerificationPacket` and execution log blobs under `artifacts/<workItemId>/<prefix>-<ulid>.json` and streams reads through `GET /api/v1/artifacts/*` |
| Async webhook pipeline | Queues (`VCS_EVENTS_QUEUE`) + Workflows (`PrReconciliationWorkflow`) | `src/vcs/webhook.ts`, `src/vcs/providers/` (`github`, `gitlab`, `gitea`), `src/workflows/PrReconciliationWorkflow.ts`, `src/workflows/reconcile.ts` | Verifies per-project webhook signatures, deduplicates `(project_id, provider, delivery_id)`, and reconciles PR/MR, review, and CI check events |
| Human-on-the-loop UI | Solid 2 + Vite SPA | `web/src/` | Collapsible left sidebar with footer controls, mobile bottom nav & installable PWA (`web/public/manifest.webmanifest`, `sw.js` `agent-pm-shell-v5` with hybrid Web Push + foreground WebSocket toast notifications), Execution Board (7 Kanban columns & List view, status/lane filters, state-machine-driven drag-and-drop, compact key/priority/status/title cards and rows under 640px), UI Project Creation (`+ New Project`), Dependency DAG view, Approval Inbox, Telemetry & Budget dashboard (token/model/effort breakdown, worker roster defaulting to online daemons, logs in a right-hand drawer), Project Settings (VCS & repositories), Full-Detail Ticket Page and inspector (shared Overview, Reviews, Media, Activity, and State tabs, with State Trajectory), Global Admin Role Token Management (`/admin`), RFC 8628 device approval (`/device`), and Full Statechart (`/statechart`) |
| Builder & reviewer daemons | Node CLI (`worker-client/`) | `worker-client/src/`, `worker-client/src/machines/`, `worker-client/src/agents/`, `src/domain/worker-protocol.ts`, `src/domain/device-auth.ts` | Pairs via Ed25519 device authorization + QR approval (`setup`), drives daemon/job lifecycles with XState v6 state machines, connects over `/ws/projects/:projectId/worker`, streams logs and lifecycle events (`worker_logs`), reports used tokens, `model`, and effective `effort` on handshake and usage, claims task or review leases, prepares isolated worktrees, and spawns `agy`, `claude`, `codex`, `grok`, `acp`, or `custom` agents via the `CodingAgentAdapter` registry |

## Local development

Prerequisites are Node.js 24 or newer and `npm`.

1. Install dependencies (which also runs `npm run prepare` to sync Cloudflare, `node_modules`, and local `skills/projectz-*` skills) and copy the local environment template.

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

5. Run linting, typechecking, the `workerd`, Node worker-client, and Solid 2 web test suites, and packaging verification.

   ```bash
   npm run check
   ```

   Or run individual gates during development (`npm run lint`, `npm run typecheck`, `npm test`, `npm run test:worker`, `npm run test:web`, `npm run build:worker`, and `npm run dry-run`).

## Remote MCP server

Coding agents connect over Streamable HTTP at `/mcp` with an `Authorization: Bearer <token>` header. Tokens map to SHA-256 hashes in the `actors` table and enforce role scopes so builder agents cannot approve their own work.

| Tool | Required scope | Purpose |
| :--- | :--- | :--- |
| `list_ready_tasks` | `tasks:read` | Returns unblocked, unleased `ready` or `changes_requested` tasks ordered by priority, optionally filtered by `lane` |
| `search_work_items` | `tasks:read` | Searches work items by query text, `lane`, `status`, or `type`, with optional linked PRs |
| `get_task_context` | `tasks:read` | Returns a compact context bundle with spec, criteria, latest 3 checkpoints, PR state, `lastReviewedSha`, `openBlockers`, `media`, R2 artifact URIs, and `<untrusted_github_data>`-fenced comments |
| `create_work_item` | `tasks:create` | Creates a top-level or child work item with optional `lane` and `isBrief` flag |
| `update_work_item` | `tasks:write` | Updates work item title, spec, criteria, priority, `lane`, `labels`, `isBrief`, or non-leased status |
| `claim_task` | `tasks:claim` | Atomically leases a task inside `ProjectCoordinatorDO` and returns `leaseId`, `fencingToken`, `expiresAt`, and `recommendedBranch` |
| `renew_lease` | `tasks:claim` | Extends an active lease (capped at 3600 seconds) after checking the fencing token |
| `save_checkpoint` | `tasks:write` | Persists decisions, touched files, Git branch/SHA, and `nextStep`; quarantines the task if turn or USD budgets are breached |
| `pause_for_external` | `tasks:write` | Pauses a leased item into `awaiting_external` (releasing the lease without consuming `attempts_used`) until CI or a manager resumes it |
| `resume_from_external` | `tasks:write` | Resumes an `awaiting_external` item to `ready` without a fencing token or an attempts increment, using the same rules as `POST /resume-external` |
| `declare_blocker` | `tasks:write` | Declares a runtime blocker on a `leased` or `in_progress` item held by the caller. Requires a reason. Releases the lease and leaves `attempts_used` unchanged. A human resumes to `ready`, `backlog`, or `canceled` |
| `submit_for_review` | `tasks:write` | Writes a `VerificationPacket` to R2, links PR metadata, checks `trust_boundary_globs_json`, and routes to `awaiting_human_approval` or `in_review` |
| `record_review_finding` | `reviews:write` | Records `path:line` review findings (requires active `reviewLeaseId` for non-human actors on `in_review`) and rejects self-reviews (`403 ACTOR_SEPARATION_VIOLATION`) |
| `submit_review_verdict` | `reviews:write` | Records a SHA-bound review gate verdict (`pass`, `block`, `error`) with focus, optional provider/model, batch findings, and SHA-deduped fix rounds (requires active `reviewLeaseId` matching `focus` and `reviewedSha` for non-human actors on `in_review`, consuming it on completion) |
| `request_human_approval` | `approvals:request` | Pauses execution, creates a pending approval gate, and releases the lease without counting against `attempts_used` (requires active `reviewLeaseId` for non-human actors on `in_review`) |
| `create_subtask` | `tasks:create` | Decomposes an epic into child tasks with `blockedBy` edges after running server-side DFS cycle detection |
| `get_boot_report` | `tasks:read` | Returns a compact lane-prioritized boot snapshot, open PRs, pending gates, and unread role messages (marking them `seen`) |
| `poll_lane_events` | `tasks:read` | Polls compact `EVENTS.md`-style event lines and structured events since the role's persisted cursor |
| `send_role_message` | `tasks:write` | Sends a handoff message to another role on the project role bus |
| `ack_role_message` | `tasks:write` | Marks a role message as `seen` or `archived` |
| `list_connected_workers` | `tasks:read` | Lists worker daemon clients connected to a project over WebSocket, including status counts and active jobs |
| `list_worker_logs` | `tasks:read` | Lists recent logs and important lifecycle events sent by connected worker daemons, optionally filtered by client, work item, run, kind, level, or stream |
| `list_review_tasks` | `tasks:read` | Lists `in_review` work items eligible for review in a given `focus`, excluding items with active review leases or finalized verdicts |
| `claim_review` | `reviews:write` | Claims an exclusive time-bounded review lease keyed by `(workItemId, focus, reviewedSha)` required before non-human mutations on `in_review` work items |
| `renew_review` | `reviews:write` | Extends the expiration of an active review lease held by the calling actor |
| `release_review` | `reviews:write` | Releases an active review lease without submitting a verdict |

## Portable skills

This repository ships five portable skills under `skills/` plus a target repository rules template at [templates/orchestrate.md](templates/orchestrate.md).

- `skills/projectz-onboard` (guided repository onboarding, secret-safe actor/token wiring, per-role MCP server configuration via `projectz-onboard configure-mcp` / `onboard-helper.sh`, `.agent/` rule generation, harness linking, and multi-role `/mcp` smoke testing via `smoke-mcp`)
- `skills/projectz-pm` (`get_boot_report`, `search_work_items`, `create_work_item`, `update_work_item`, `poll_lane_events`, `send_role_message`)
- `skills/projectz-builder` (`claim_task`, `get_task_context`, `save_checkpoint`, `pause_for_external`, `declare_blocker`, `submit_for_review`)
- `skills/projectz-review-gate` (`list_review_tasks`, `get_task_context`, SHA-bound delta review, `submit_review_verdict`)
- `skills/projectz-upload-screenshot` (uploads synthetic single or before/after UI images to `POST /api/v1/work-items/:id/media`, served publicly under `/media/*` with permanent retention)

### Quick install (GitHub Releases)

Install `projectz-worker`, `projectz-builder`, `projectz-reviewer`, `projectz-triage`, `projectz-onboard`, and all five portable `projectz-*` skills without cloning this repository (requires Node.js 22+, `curl`, `tar`, and `sha256sum` or `shasum`):

```bash
curl -fsSL https://raw.githubusercontent.com/virasak/projectz/main/scripts/install.sh | bash
```

The installer verifies `SHA256SUMS.txt`, extracts atomically into `~/.local/share/projectz`, symlinks `projectz-worker`, `projectz-builder`, `projectz-reviewer`, `projectz-triage`, and `projectz-onboard` into `~/.local/bin`, and links all five skills into Antigravity, Claude Code, Codex, and Grok (`~/.grok/skills/`). Pass flags after `bash -s --` to customize (`--version <vX.Y.Z>`, `--harness <antigravity|claude|codex|grok|all|none>`, `--bin-dir <dir>`, `--install-dir <dir>`, or `--uninstall`). `projectz-onboard check` and the daemons warn when that installed bundle is an older release than the control plane; the check command still exits 0.

> **Breaking change in `v0.7.2` (historical):** `projectz-worker` was originally renamed to `projectz-builder` with no alias, and the default builder `clientId` prefix changed from `wrk-` to `bld-`. In `~/.config/projectz/config.json` (including `projects` entries), any `--config` file, and repository `.projectz.json` / `.agent/projectz.json` files, the builder section is `"builder"` with `"skill": "projectz-builder"`. Leftover `"worker"` keys remain rejected as unrecognized.
>
> **Breaking change (triage daemon rename & unified supervisor):** The former PM CLI binary is now `projectz-triage` (`triage-cli.js`, `npm run triage`, `PROJECTZ_ROLE=triage`), and the `"pm"` config block is now `"triage"` (no legacy alias — leftover `"pm"` keys are rejected as unrecognized; keep `"skill": "projectz-pm"`). A new `projectz-worker` (`worker-cli.js`, `npm run worker`) multi-role supervisor CLI launches and monitors `triage`, `builder`, and `reviewer` daemons together. Remove stale `~/.local/bin/projectz-pm` symlinks and re-run `scripts/install.sh`.

For local-repo contributors, you can instead link directly from a checkout: `bash skills/projectz-onboard/onboard-helper.sh link-skills --harness all`.

## Projectz CLI

The standalone Node CLI package (`worker-client/`) provides five commands: `projectz-worker` (unified multi-role supervisor), `projectz-builder`, `projectz-reviewer`, `projectz-triage`, and `projectz-onboard`. It requires Node.js 22+ and installs prebuilt binaries and portable skills via `scripts/install.sh` (or builds locally with `npm run build:worker`). Daemons connect to a project over WebSocket for instant push delivery of ready builder tickets, `in_review` review tasks, or backlog triage items, manage atomic task or review leases, and spawn headless coding agents inside isolated git worktrees.

Prerequisites before running a daemon:

- **Authentication:** Pair with Ed25519 device authorization (`projectz-builder setup`, `projectz-reviewer setup`, `projectz-triage setup`), pass `--token <ROLE_TOKEN>`, or use `--dev-actor-id <actorId>` on local `DEV_BYPASS_AUTH=true` servers.
- **Role-scoped MCP config:** Run `projectz-onboard configure-mcp --harness all` and verify with `projectz-onboard smoke-mcp --harness all` (so `projectz-triage`, `projectz-builder`, and `projectz-reviewer` each use their own role token).
- **Config resolution:** Commands auto-resolve settings from `.projectz.json`, `.agent/projectz.json`, `.agent/orchestrate.md`, and `~/.config/projectz` (see [Automatic configuration resolution](#automatic-configuration-resolution)).

### Installing and running

Install the prebuilt CLI daemons and skills from GitHub Releases:

```bash
curl -fsSL https://raw.githubusercontent.com/virasak/projectz/main/scripts/install.sh | bash

# Verify installed CLI versions
projectz-worker --version
projectz-builder --version
projectz-reviewer --version
projectz-triage --version
projectz-onboard --version

# Pair a worker using Ed25519 device authorization + admin approval link/QR
projectz-builder setup --url https://projectz.virasak.com --project CORE
projectz-reviewer setup --url https://projectz.virasak.com --project CORE
projectz-triage setup --url https://projectz.virasak.com --project CORE
# Configure harness MCP, then require smoke to exit 0 before projectz-triage is ready
projectz-onboard configure-mcp --harness all
projectz-onboard smoke-mcp --harness all
# Optional flags: --no-qr, --no-wait (resume later with --resume), --connect, --new-key

# Inside an onboarded repository (auto-resolves URL, project, and role token)
projectz-worker                # Supervise configured roles in one process
projectz-builder
projectz-reviewer
projectz-triage

# Or pass explicit connection overrides
projectz-builder --url https://projectz.virasak.com --project CORE --token <BUILDER_TOKEN>
projectz-reviewer --url https://projectz.virasak.com --project CORE --token <REVIEWER_TOKEN> --focus code
```

To remove installed binaries and managed skill symlinks later (without touching `~/.config/projectz/` tokens), run:

```bash
curl -fsSL https://raw.githubusercontent.com/virasak/projectz/main/scripts/install.sh | bash -s -- --uninstall
```

#### Local repository build (contributors)

```bash
# Build all four CLI bundles into worker-client/dist/
npm run build:worker

# Package a release tarball + SHA256SUMS.txt into dist/
npm run package:cli

# Run directly from a local checkout (zero-arg inside an onboarded repo, or with flags)
npm run worker -- --roles triage,builder,reviewer
npm run builder -- --url https://projectz.virasak.com --project CORE --token <BUILDER_TOKEN>
npm run reviewer -- --url https://projectz.virasak.com --project CORE --token <REVIEWER_TOKEN> --focus code
npm run triage -- --url https://projectz.virasak.com --project CORE --token <TRIAGE_TOKEN>
```

For local `DEV_BYPASS_AUTH=true` development, pass `--dev-actor-id <actorId>` instead of `--token`. Connection options can also be supplied via `PROJECTZ_*` environment variables (`PROJECTZ_URL`, `PROJECTZ_PROJECT`, `PROJECTZ_SLUG`, `PROJECTZ_TOKEN_FILE`, `PROJECTZ_CONFIG_DIR`, `PROJECTZ_CONFIG_FILE`, `PROJECTZ_ACTOR`, `PROJECTZ_TOKEN`, `PROJECTZ_LANE`, `PROJECTZ_RUNTIME`, `PROJECTZ_CONCURRENCY`, `PROJECTZ_ROLE`, `PROJECTZ_REVIEW_FOCUS`, `PROJECTZ_REVIEW_ADVISORY`, and `PROJECTZ_BASE_BRANCH`).

### Run each supported coding agent

Each CLI supports six runtimes via `--runtime` (configured in `worker-client/src/agents/`). The examples below assume you are inside an onboarded repository (or pass `--url`, `--project`, and `--token` explicitly).

1. **`agy` (default):**

   ```bash
   projectz-builder --runtime agy --model <model> --effort <none|low|medium|high|xhigh|max>
   ```

   Runs `agy -p <prompt> --dangerously-skip-permissions --mode auto --output-format stream-json`. Daemon start checks that the executable exists, validates `--effort` against `none|low|medium|high|xhigh|max`, and runs `agy models` to reject unlisted `--model` IDs. `projectz-* config` stays offline and only warns about missing executables or invalid effort values.

2. **`claude`:**

   ```bash
   projectz-builder --runtime claude --model <claude-model> --agent-bin claude --agent-arg --max-turns --agent-arg 40
   ```

   Runs `claude -p <prompt> --dangerously-skip-permissions --output-format stream-json --verbose`. `--effort` is ignored with a warning, and repeatable `--agent-arg` flags pass through verbatim. Daemon start checks that the executable exists.

3. **`codex`:**

   ```bash
   projectz-builder --runtime codex --model <codex-model>
   ```

   Runs `codex exec <prompt> --full-auto --json -m <codex-model>`. Defaults to `--full-auto` unless `--full-auto`, `--dangerously-bypass-approvals-and-sandbox`, `--sandbox`, or `-s` is passed via `--agent-arg`, and adds `--json` unless overridden. `--effort` is ignored with a warning. Preserves the active role token environment variable so Codex MCP `bearer_token_env_var` auth works.

4. **`grok`:**

   ```bash
   # One-time MCP + skills setup for Grok (~/.grok/config.toml and ~/.grok/skills/)
   projectz-onboard configure-mcp --harness grok
   projectz-onboard smoke-mcp --harness grok

   projectz-builder --runtime grok --model <grok-model> --effort <low|medium|high|xhigh>
   ```

   Runs `grok -p <prompt> --always-approve --output-format stream-json`. Maps `--effort` to `--reasoning-effort` unless `--reasoning-effort` or `--effort` is passed via `--agent-arg`. Defaults to `--always-approve` (unless `--always-approve` or `--permission-mode` is passed) and `--output-format stream-json` (unless overridden). Daemon start validates `--effort` (`low|medium|high|xhigh`) and runs `grok models` to reject unlisted `--model` IDs; `projectz-* config` stays offline and only warns. Run `configure-mcp --harness all` to configure Grok alongside Antigravity, Claude Code, and Codex.

5. **`acp` (Agent Client Protocol):**

   ```bash
   projectz-builder --runtime acp --agent-bin opencode --agent-arg acp --model gopencode/deepseek-v4.1-flash-free
   ```

   Speaks JSON-RPC 2.0 over stdio (`initialize`, `session/new`, optional `session/set_model`, `session/prompt`, and `session/cancel`). When the agent advertises `agentCapabilities.mcpCapabilities.http: true`, Projectz passes the role's HTTP MCP server config in `session/new`. Permission requests auto-select `allow_always`, then `allow_once`, then the first `allow*` option. If the ACP server responds with JSON-RPC method-not-found / unsupported for `session/set_model`, the worker logs a non-fatal warning and continues with the server/default model (the run is not failed). `--effort` is ignored with a warning.

6. **`custom`:**

   ```bash
   projectz-builder --runtime custom \
     --model <model> \
     --custom-cmd "my-agent --model {model} --cwd {repoDir} --prompt {prompt}"
   ```

   Tokenizes `--custom-cmd`, substitutes placeholders, and appends any `--agent-arg` flags. Supported placeholders: `{prompt}`, `{workItemId}`, `{itemKey}`, `{projectId}`, `{projectKey}`, `{branch}`, `{repoDir}`, `{mcpServer}`, `{model}`, `{fencingToken}`, `{reviewedSha}`, `{baseSha}`, `{frozenDefaultSha}`, and `{reviewFocus}`. `--effort` is not supported (ignored with a warning). Daemon start requires `--custom-cmd` (except with `--dry-run`) and verifies the executable token exists.

#### Role variants (`projectz-reviewer`, `projectz-triage`) and supervisor (`projectz-worker`)

All three role daemons share the same runtime flags, config resolution, and `setup` / `config` subcommands, and `projectz-worker` supervises multiple roles in a single process:

```bash
# Independent post-submit reviewer (separate reviewer_agent token)
projectz-reviewer --runtime claude --model <claude-model> --focus code

# Backlog / triage daemon uses the same runtime and config pattern (triage_agent role)
projectz-triage --runtime agy --model <model> --effort medium

# Multi-role supervisor (runs pre-flight actor separation, scrubs env per child, restarts up to --max-restarts)
projectz-worker --roles triage,builder,reviewer --max-restarts 5
projectz-worker --roles builder,reviewer --dry-run
projectz-worker --roles builder --once
projectz-worker config --json
```

`projectz-worker` runs a pre-flight actor separation check so two roles never share the same actor ID/token, scrubs cross-role and admin secrets from each child process environment, and restarts crashed children up to `--max-restarts <n>`.

**Security and precedence reminders:**

- Never put plaintext `token` keys in repository config files (`.projectz.json` or `.agent/projectz.json`). Store tokens only in `~/.config/projectz/<slug>-tokens.json` or `~/.config/projectz/config.json`.
- Keep builder, reviewer, and triage role tokens separate. Inspect resolved settings, sources, and warnings offline with `projectz-worker config`, `projectz-builder config`, `projectz-reviewer config`, or `projectz-triage config` (see [Automatic configuration resolution](#automatic-configuration-resolution) and [Runtimes and options](#runtimes-and-options)).

### Automatic configuration resolution

When `--url`, `--project`, `--token`, or daemon flags are omitted, `projectz-builder` and `projectz-reviewer` walk upward from `--repo-dir` (or the current working directory) to the git root and resolve settings in this order:

1. CLI flags
2. `PROJECTZ_*` environment variables
3. Explicit `--slug` or `--token-file` (or `PROJECTZ_SLUG` / `PROJECTZ_TOKEN_FILE`)
4. Matching entry under `projects` in `~/.config/projectz/config.json` (or the explicit file passed via `--config <path>` / `PROJECTZ_CONFIG_FILE`)
5. Repository `.projectz.json` or `.agent/projectz.json`
6. Repository `.agent/orchestrate.md`
7. Top-level defaults in `~/.config/projectz/config.json` (or the explicit `--config <path>` file)
8. Auto-matched `*-tokens.json` under `--config-dir` (`PROJECTZ_CONFIG_DIR` or `~/.config/projectz`)

Passing `--config <path>` (or `PROJECTZ_CONFIG_FILE`) overrides `<configDir>/config.json` directly without falling back to the default file, and resolves relative paths inside that config file against `path.dirname(configPath)`.

When a higher-precedence layer (a per-role section, a higher-priority config file, `PROJECTZ_RUNTIME`, or `--runtime`) selects a different runtime, `model`, `effort`, `agentBin`, `agentArgs`, and `customCmd` from lower layers tied to another runtime are ignored. Lower layers with no runtime set count as `agy`, so set those options in the same layer as the override or above it.

Role-scoped actor tokens are selected from the resolved `<slug>-tokens.json` file by daemon role. `projectz-builder` (`builder` role) selects a `builder_agent` actor (checking `--actor` or `PROJECTZ_ACTOR`, then `<slug>-builder`, then a single `builder_agent` entry), and `projectz-reviewer` (`reviewer` role) selects a `reviewer_agent` actor (checking `--actor` or `PROJECTZ_ACTOR`, then `<slug>-reviewer`, then a single `reviewer_agent` entry).

**Security rule:** Never place credentials in repository config files. Plaintext `token` keys in `.projectz.json` or `.agent/projectz.json` (top-level, `builder.token`, `reviewer.token`, or `triage.token`) are rejected with an error. Store tokens in `~/.config/projectz/<slug>-tokens.json` or `~/.config/projectz/config.json`.

Repository `.projectz.json` (no tokens):

```json
{
  "url": "https://projectz.virasak.com",
  "projectKey": "CORE",
  "slug": "core",
  "baseBranch": "main",
  "builder": {
    "runtime": "agy",
    "model": "gemini-2.5-pro",
    "effort": "high",
    "lane": "backend",
    "maxConcurrency": 2,
    "skill": "projectz-builder",
    "mcpServer": "projectz-builder",
    "actor": "core-builder"
  },
  "reviewer": {
    "runtime": "claude",
    "model": "claude-sonnet-4-6",
    "agentBin": "claude",
    "agentArgs": ["--max-turns", "40"],
    "reviewFocus": "security",
    "isAdvisory": true,
    "skill": "projectz-review-gate",
    "mcpServer": "projectz-reviewer",
    "actor": "core-reviewer"
  },
  "triage": {
    "runtime": "custom",
    "model": "gpt-5",
    "customCmd": "my-agent --model {model} --prompt {prompt}",
    "lane": "triage",
    "skill": "projectz-pm",
    "mcpServer": "projectz-triage",
    "actor": "core-triage"
  }
}
```

Standalone `--config ./triage.json` or `~/.config/projectz/config.json` (may hold `token` or `projects[...]` overrides; relative paths resolve against the config file directory):

```json
{
  "url": "https://projectz.virasak.com",
  "projectKey": "CORE",
  "triage": {
    "runtime": "custom",
    "model": "gpt-5",
    "customCmd": "my-agent --model {model} --prompt {prompt}",
    "lane": "triage",
    "actor": "core-triage",
    "token": "<TRIAGE_TOKEN>"
  }
}
```

### Device authorization (`setup`)

`projectz-builder setup` and `projectz-reviewer setup` implement RFC 8628-style device authorization paired with an Ed25519 proof-of-possession keypair (`worker-client/src/device-auth.ts`, `src/auth/device-auth.ts`, `src/services/device-auth.ts`). The CLI generates or reuses a local Ed25519 device keypair, prints a verification URL (`/device?code=XXXX-XXXX`) and terminal QR code (`worker-client/src/qrcode.ts`), and polls `POST /api/v1/device-auth/token` until a human admin approves or denies the request in the `/device` Web UI (or `/admin` pending device requests badge).

- **`--new-key`**: Generates a new Ed25519 device keypair instead of reusing the stored key.
- **`--no-qr`**: Suppresses terminal QR code rendering.
- **`--no-wait`**: Prints the approval URL and code, saves a pending session, and exits.
- **`--resume`**: Resumes polling the saved pending session.
- **`--connect`**: Starts the worker or reviewer daemon immediately after approval (cannot be combined with `--no-wait`).
- **`--expires-in <60..1800>`**: Requests a custom enrollment TTL in seconds (default `600`).

### Runtimes and options

- **`--slug <slug>`**: Selects `~/.config/projectz/<slug>-tokens.json` (env: `PROJECTZ_SLUG`).
- **`--token-file <path>`**: Uses an explicit `*-tokens.json` file path (env: `PROJECTZ_TOKEN_FILE`).
- **`--config-dir <dir>`**: Overrides the global config directory (default: `~/.config/projectz`, env: `PROJECTZ_CONFIG_DIR`).
- **`--config <path>`**: Loads an explicit config JSON file instead of `<configDir>/config.json` without falling back (env: `PROJECTZ_CONFIG_FILE`). Relative paths inside that file resolve against `path.dirname(configPath)`.
- **`config [--json]`**: Inspection subcommand (`projectz-worker config [--json]`, `projectz-builder config [--json]`, `projectz-reviewer config [--json]`, `projectz-triage config [--json]`) that prints the resolved effective configuration with secrets redacted (`hasToken`), resolved `sources`, each role's runtime (`builderRuntime`, `reviewerRuntime`, `triageRuntime`), and runtime warnings (including `getEffortWarning`).
- **`--actor <id>`**: Selects a specific actor ID from the resolved token file (env: `PROJECTZ_ACTOR`).
- **`--role <builder|reviewer|triage>`**: Selects daemon mode: `builder` (default, executes `ready`/`changes_requested` tickets), `reviewer` (evaluates `in_review` work items), or `triage` (runs backlog/triage automation). `projectz-reviewer` / `npm run reviewer` defaults `--role` to `reviewer` and `projectz-triage` / `npm run triage` defaults `--role` to `triage` (`PROJECTZ_ROLE`).
- **`--roles <csv>` / `--max-restarts <n>`** (`projectz-worker`): Selects which daemon roles to supervise (`triage,builder,reviewer`) and the maximum crash-restart attempts per child role.
- **`--focus <name>`**: Review focus filter in reviewer mode (default: `code`, env: `PROJECTZ_REVIEW_FOCUS`).
- **`--advisory`**: Marks reviewer verdicts as advisory (`isAdvisory: true`) so findings do not transition status or count against `maxFixRounds` (env: `PROJECTZ_REVIEW_ADVISORY`).
- **`--base-branch <branch>`**: Overrides the default base branch used as the start point for new builder worktrees and when computing `baseSha` and `frozenDefaultSha` for review diffs (env: `PROJECTZ_BASE_BRANCH`).
- **`--runtime <name>`**: Selects the headless coding agent runtime: `agy` (default), `claude`, `codex` (defaults to `--full-auto` unless `--full-auto`, `--dangerously-bypass-approvals-and-sandbox`, `--sandbox`, or `-s` is passed via `--agent-arg`), `grok` (runs `grok -p <prompt> --always-approve --output-format stream-json` unless `--permission-mode`, `--always-approve`, or `--output-format` is passed via `--agent-arg`; set up its MCP servers in `~/.grok/config.toml` with `projectz-onboard configure-mcp --harness grok`), `acp` (speaks JSON-RPC 2.0 over stdio, default `opencode acp`; a `session/set_model` method-not-found response is a non-fatal warning and the run continues with the server/default model), or `custom` (pair with `--custom-cmd "<template>"` using `{prompt}`, `{workItemId}`, `{itemKey}`, `{projectId}`, `{projectKey}`, `{branch}`, `{repoDir}`, `{fencingToken}`, and `{model}` placeholders). `--effort` applies to `agy` and `grok` (passed to `grok` as `--reasoning-effort`; ignored with a warning on other runtimes). Daemon start rejects a missing runtime executable, an `agy` model that `agy models` does not list, a `grok` model that `grok models` does not list, an `agy` effort outside `none|low|medium|high|xhigh|max`, and a `grok` effort outside `low|medium|high|xhigh`. `projectz-* config` stays offline and only warns about the executable and `agy` or `grok` effort. It does not run `agy models` or `grok models`.
- **`--lane <lane>`**: Restricts pushed and polled tasks to a single execution lane.
- **`--concurrency <1..16>`**: Runs up to `N` work items in parallel (default: `1`).
- **`--claim-mode <client|agent>`**: `client` (default) pre-claims the work item (or review lease) atomically and renews it in the background; `agent` defers claiming to the spawned agent.
- **`--skill <name>`**: Overrides the skill slash command (defaults to `projectz-builder` for builders and `projectz-review-gate` for reviewers).
- **`--mcp-server <name>`**: Overrides the role MCP server name passed to the spawned agent (defaults to `projectz-builder` for builders and `projectz-reviewer` for reviewers, env: `PROJECTZ_MCP_SERVER`).
- **`--worktree-dir <path>`**: Creates and reuses per-ticket git worktrees under `<path>` rather than running directly inside `--repo-dir`.
- **`--once`**: Claims and executes at most one ready ticket or review task (or exits immediately if none are eligible), then shuts down cleanly.
- **`--dry-run`**: Lists ready tickets or review tasks and prints the resolved spawn commands without claiming tasks or launching agent processes.

### `projectz-builder` skill handoff

In the default `client` claim mode, the worker daemon pre-claims each ticket via `POST /api/v1/work-items/:id/claim`, passes the lease token in `PROJECTZ_FENCING_TOKEN` and the initial prompt, and renews the lease automatically on a timer. If the daemon stops while an in-flight claim completes, it releases the lease best-effort via `POST /api/v1/work-items/:id/release` (`release_lease` / `RELEASE_LEASE`), returning the item to `ready` without consuming an attempt. When `skills/projectz-builder/SKILL.md` sees `PROJECTZ_FENCING_TOKEN` (or pre-claimed prompt metadata), it skips `claim_task`, calls `get_task_context`, and passes the provided `fencingToken` to `save_checkpoint`, `renew_lease`, `pause_for_external`, `declare_blocker`, and `submit_for_review`. With `--claim-mode agent`, `PROJECTZ_FENCING_TOKEN` is omitted and the spawned agent calls `claim_task` itself.

### Review agent mode

Running `projectz-reviewer` (or `projectz-builder --role reviewer`) runs the daemon as an automated post-submit reviewer listening for `review_ready` / `review_snapshot` WebSocket pushes and polling `GET /api/v1/projects/:projectId/review-tasks`:

- **Isolated detached-HEAD worktrees:** For each review task, the daemon ensures the PR `headSha` is present locally (fetching `origin`, the PR branch, or `refs/pull/<prNumber>/head` if needed), resolves `baseSha` and `frozenDefaultSha` against `--base-branch` (or `origin`'s default branch), and checks out a clean detached-HEAD worktree (`git worktree add --detach`) before launching the reviewer agent.
- **`review_leases` deduplication:** In default `--claim-mode client`, the daemon claims an exclusive lease in `ProjectCoordinatorDO`'s `review_leases` table (mirrored to D1 via `migrations/0010_review_leases.sql` with `review_lease_{claimed,renewed,released,expired}` board events) via `POST /api/v1/work-items/:id/claim-review` keyed by `(workItemId, focus, reviewedSha)`, renews it via `POST /api/v1/work-items/:id/renew-review`, and releases it via `POST /api/v1/work-items/:id/release-review` on shutdown or failure (`submit_review_verdict` consumes the lease on completion).
- **`ACTOR_SEPARATION_VIOLATION` enforcement:** `ProjectCoordinatorDO` enforces actor separation so non-human actors cannot claim or submit a review for a work item they built (`403 ACTOR_SEPARATION_VIOLATION`), preventing self-approval even across tokens on the same actor.
- **`PROJECTZ_REVIEW_*` env handoff to `skills/projectz-review-gate/SKILL.md`:** The daemon spawns the reviewer agent with `PROJECTZ_REVIEWED_SHA`, `PROJECTZ_BASE_SHA`, `PROJECTZ_FROZEN_DEFAULT_SHA`, `PROJECTZ_REVIEW_FOCUS`, `PROJECTZ_REVIEW_ADVISORY`, and `PROJECTZ_REVIEW_LEASE_ID` (in `client` claim mode). The skill confirms `HEAD` and clean status, loads context via `get_task_context`, diffs the SHA-bound delta, and submits the verdict via `submit_review_verdict`.

### Endpoints and monitoring

- **Worker WebSocket:** `GET /ws/projects/:projectId/worker` registers builder and reviewer presence (`role`, `reviewFocus`, `isAdvisory`) in `ProjectCoordinatorDO`, delivers `worker_registered`, `ticket_ready`, `ready_snapshot`, `review_ready`, and `review_snapshot` push frames, and ingests `heartbeat`, `worker_status`, and batched `worker_logs` updates.
- **REST API:** `GET /api/v1/projects/:projectId/workers?includeDisconnected=true|false` (`tasks:read` scope) returns connected and historical worker records with counts and active jobs; `POST /api/v1/projects/:projectId/workers/pause` (optional `{ reason }`) and `POST /api/v1/projects/:projectId/workers/resume` (`projects:write` scope) persist project dispatch pause state in `ProjectCoordinatorDO` SQLite, clear/refresh WebSocket task and review snapshots without requiring a CLI upgrade, and gate claims with `409 CONFLICT` while active jobs drain; `POST /api/v1/projects/:projectId/worker-jobs/stop` (`projects:write`, `{ clientId, runId, reason? }`) force-stops an active job by sending `stop_job` to the worker daemon to terminate its process group and releasing the lease via `FORCE_STOP_LEASE` without crashing the worker; `GET /api/v1/projects/:projectId/worker-logs` (`tasks:read`) queries recent logs and lifecycle events filtered by `clientId`, `workItemId`, `runId`, `kind`, `level`, `stream`, `afterId`, `beforeId`, and `limit`; `GET /api/v1/projects/:projectId/review-tasks` (`tasks:read`) lists eligible review items; `POST /api/v1/work-items/:id/claim-review`, `renew-review`, and `release-review` (`reviews:write`) coordinate review leases.
- **MCP tools:** `list_connected_workers` (`tasks:read`) exposes worker presence; `list_worker_logs` (`tasks:read`) reads recent worker logs and lifecycle events; `list_review_tasks` (`tasks:read`) lists eligible `in_review` items; `claim_review`, `renew_review`, `release_review`, and `submit_review_verdict` (`reviews:write`) coordinate review leases and record SHA-bound review verdicts.
- **Web UI:** The sidebar footer shows a live connected-worker badge (with `B/R/T` breakdown when reviewers or triage daemons are connected, or an amber `Paused` state when dispatch is halted) that opens the **Telemetry** tab, which displays worker role, review focus, advisory badges, active job focus, **Pause Workers** / **Resume Workers** controls (for `projects:write` actors), the **Dispatch Paused** drain banner, and the live **Worker Logs** panel (`WorkerLogsPanel`).

## REST API and WebSockets

- **Health and auth.** `GET /api/v1/health` and `GET /api/v1/config` include `version`, the deployed release. `GET /api/v1/health`, `GET /api/v1/config`, `GET /api/v1/me`, `GET/POST /api/v1/actors`, `PATCH /api/v1/actors/:actorId`, `POST /api/v1/actors/:actorId/rotate-token`, `POST /api/v1/actors/:actorId/revoke-token`, device authorization (`POST /api/v1/device-auth/start`, `POST /api/v1/device-auth/token`, `GET /api/v1/device-auth/requests`, `GET /api/v1/device-auth/requests/:code`, `POST /api/v1/device-auth/requests/:code/approve`, `POST /api/v1/device-auth/requests/:code/deny`), and dev-only `POST /api/v1/dev/seed` (returns `404` unless `DEV_BYPASS_AUTH=true`).
- **Projects, VCS settings, and repositories.** `GET/POST /api/v1/projects`, `GET /api/v1/vcs/providers`, `GET/PUT /api/v1/projects/:projectId/vcs`, `POST /api/v1/projects/:projectId/vcs/test`, `POST /api/v1/projects/:projectId/vcs/reconcile-prs`, `GET /api/v1/projects/:projectId/vcs/webhook-deliveries`, `GET/POST /api/v1/projects/:projectId/repositories`, `PATCH/DELETE /api/v1/projects/:projectId/repositories/:repoId`, and project-scoped webhook ingress `POST /webhooks/projects/:projectId/:provider`.
- **Boards, DAG, inbox, and telemetry.** `GET /api/v1/projects/:projectId/board`, `ready-tasks`, `review-tasks`, `dag`, `inbox`, `telemetry`, `workers`, `POST /api/v1/projects/:projectId/workers/pause`, `POST /api/v1/projects/:projectId/workers/resume`, `GET /api/v1/projects/:projectId/worker-logs`, and `GET/POST /api/v1/projects/:projectId/work-items`.
- **Work item lifecycle.** `GET /api/v1/work-items/:id`, `PATCH /api/v1/work-items/:id`, `GET /api/v1/work-items/:id/context`, `POST /api/v1/projects/:projectId/commands`, `POST /api/v1/work-items/:id/commands`, `POST/DELETE /api/v1/work-items/:id/dependencies`, and `POST` actions for `claim`, `renew`, `release`, `claim-backlog`, `renew-backlog`, `release-backlog`, `checkpoint`, `pause-external`, `resume-external`, `submit-review`, `claim-review`, `renew-review`, `release-review`, `review-findings`, `review-verdicts`, `merge-pr`, `media`, `request-approval`, `block`, and `reset-quarantine`.
- **Search, coordination, artifacts, and live updates.** `GET /api/v1/projects/:projectId/search`, `boot-report`, `events`, `GET/POST /api/v1/projects/:projectId/role-messages`, `POST /api/v1/role-messages/:id/ack`, `POST /api/v1/approval-gates/:gateId/decide`, authenticated `GET /api/v1/artifacts/*`, public screenshot serving on `GET /media/*`, and WebSocket upgrades on `GET /ws/projects/:projectId?afterSeq=<n>&lane=<lane>` (board stream) and `GET /ws/projects/:projectId/worker` (worker daemon stream). `boot-report` marks unread mail seen unless `markSeen=false`. `events` omits seen and archived bus lines unless `includeHandledBus=true`, and advances the role cursor unless `advanceCursor=false`. The Coordination tab (`?project=<key>&tab=coordination`) always sends `markSeen=false` and `advanceCursor=false`.
- **Notifications.** `GET /api/v1/notifications/config`, `GET/POST /api/v1/notifications/subscriptions`, `PATCH/DELETE /api/v1/notifications/subscriptions/:id`, and `POST /api/v1/notifications/test` (RFC 8292 VAPID / RFC 8291 `aes128gcm` Web Push subscriptions and test delivery, gracefully degraded when VAPID secrets are unset).

## Per-project VCS provider integration

VCS integrations (`github`, `gitlab`, `gitea`, `forgejo`, or `none`) and repository links are configured per project via the **Settings** tab in the Web UI or `GET/PUT /api/v1/projects/:projectId/vcs`. Sensitive credentials (`webhookSecret`, `privateKeyPem`, and `accessToken`) are encrypted at rest with AES-256-GCM inside `project_vcs_integrations.secrets_json` using `SETTINGS_ENCRYPTION_KEY`, and API responses expose only `secretsStatus` boolean presence flags (`hasPrivateKey`, `hasAccessToken`, `hasWebhookSecret`). Pass `generateWebhookSecret: true` to `PUT /api/v1/projects/:projectId/vcs` to generate a random secret (returned once as `generatedWebhookSecret`), and call `POST /api/v1/projects/:projectId/vcs/test` (or click **Test Connection**) to verify outbound API credentials. Repositories are managed via `GET/POST /api/v1/projects/:projectId/repositories` and `PATCH/DELETE /api/v1/projects/:projectId/repositories/:repoId`.

Provider adapters live under `src/vcs/providers/` (`github`, `gitlab`, `gitea`, where `gitea` serves both Gitea and Forgejo):

- **GitHub (`github`).** Supports either a GitHub App (`appId`, `defaultInstallationId`, `privateKeyPem`) with `Contents` (read), `Pull requests` (read/write), `Checks` & `Commit statuses` (read), and `Metadata` (read) permissions, or a Personal Access Token (`accessToken`).
- **GitLab (`gitlab`).** Supports GitLab Cloud and self-hosted instances (`apiBaseUrl`), nested subgroup paths (`owner: "org/group/subgroup"`), API token (`accessToken`), and `Merge request events`, `Pipeline events`, and `Comments` webhooks.
- **Gitea & Forgejo (`gitea`, `forgejo`).** Support self-hosted or hosted instances (`apiBaseUrl`), API tokens (`accessToken`), and `Pull request`, `Pull request review`, `Issue comment`, and `Commit status` / `Status` webhooks.

Point each provider's webhook URL at the project-scoped ingress route `/webhooks/projects/<PROJECT_ID>/<provider>` (copied from the **Settings** tab or returned as `webhookUrl` from `GET/PUT /api/v1/projects/:projectId/vcs`). PRs (`PR #N`) and MRs (`MR !N`) link to work items via `Work-Item: <KEY>` in the description or a branch named `work/<KEY>-*`. When a linked PR or MR merges, `PrReconciliationWorkflow` marks the work item `done` and unlocks downstream tasks in `ProjectCoordinatorDO`.

To catch missed or delayed webhooks, an hourly Cron Trigger (`0 * * * *`) reconciles stale `open` PR/MR links against each configured VCS provider. You can also trigger reconciliation on demand via `POST /api/v1/projects/:projectId/vcs/reconcile-prs` (requires `projects:write`; optional JSON body `{ minAgeSeconds, limit, dryRun }`). Project Settings can dry-run or run that reconcile for the current project (`minAgeSeconds: 0`, `limit: 50`) and lists recent accepted deliveries from `GET /api/v1/projects/:projectId/vcs/webhook-deliveries` (`projects:read`). For a post-deploy backfill of existing open links:

```bash
curl -X POST "https://<HOST>/api/v1/projects/<PROJECT_ID>/vcs/reconcile-prs" \
  -H "Authorization: Bearer <TOKEN>" \
  -H "Content-Type: application/json" \
  -d '{"minAgeSeconds": 0}'
```

## Configuration and secrets

Non-secret configuration lives in `wrangler.jsonc`. Sensitive values belong in `.dev.vars` locally and Wrangler secrets in production.

| Variable | Required in prod | Purpose |
| :--- | :--- | :--- |
| `DEV_BYPASS_AUTH` | No (leave unset) | Enables local human dev bypass and `POST /api/v1/dev/seed` when set to `true` |
| `SETTINGS_ENCRYPTION_KEY` | Yes (for VCS credentials) | Master key used to derive AES-256-GCM keys (`src/lib/secret-box.ts`) for encrypting per-project VCS credentials in D1 |
| `CF_ACCESS_TEAM_DOMAIN` | For human UI auth | Cloudflare Access team domain (`<team>.cloudflareaccess.com`) for `Cf-Access-Jwt-Assertion` header and `CF_Authorization` cookie verification (with same-origin `Origin` CSRF guard on mutating requests and WebSocket upgrades) |
| `CF_ACCESS_AUD` | For human UI auth | Cloudflare Access application audience tag |
| `ALERT_WEBHOOK_URL` | No | Optional webhook notified when a work item enters `awaiting_human_approval` or `quarantined` |
| `READY_TASK_WEBHOOK_URL` | No | Optional webhook notified when a work item becomes `ready` |
| `R2_PUBLIC_HOST` | No | Optional custom public R2 hostname for `/media/*` screenshot URLs (falls back to `APP_BASE_URL/media/...`) |
| `APP_BASE_URL` | Recommended | Public Worker origin used in outbound PR verification links, project `webhookUrl` values, and default `/media/*` URLs |
| `VAPID_PUBLIC_KEY` | No (for Web Push) | Base64url-encoded P-256 VAPID public key served to browsers for W3C Web Push subscriptions |
| `VAPID_PRIVATE_KEY` | No (for Web Push) | Base64url-encoded P-256 VAPID private key (PKCS#8 or raw scalar) used to sign Web Push requests |
| `VAPID_SUBJECT` | No (for Web Push) | Contact URI (`mailto:` or `https://`) included in the VAPID `sub` claim |
| `PUSH_ALLOWED_HOSTS` | No | Optional comma-separated host suffixes added on top of the built-in default allowlist of push-service hostnames permitted for Web Push endpoints |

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
   npx wrangler secret put SETTINGS_ENCRYPTION_KEY
   npx wrangler secret put CF_ACCESS_TEAM_DOMAIN
   npx wrangler secret put CF_ACCESS_AUD
   ```

3. Build and deploy manually, or use GitHub Actions.

   ```bash
   npm run build:web
   npx wrangler deploy
   ```

The workflow in `.github/workflows/ci.yml` runs `npm run build:web`, `npm run lint`, `npm run typecheck`, `npm test`, and `npx wrangler deploy --dry-run` on every push to `main` and every pull request. Pull request previews are triggered manually via `.github/workflows/preview.yml` (`workflow_dispatch`, using the isolated `previews` bindings in `wrangler.jsonc`) with automatic cleanup on PR close (`cleanup-preview` in `.github/workflows/ci.yml`), and production deploys (`deploy` to `projectz.virasak.com`, only on `v*` release tags, never on merges to `main`) activate automatically once `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` are set in GitHub repository secrets.

### Configuring GitHub Actions secrets via CLI

Wrangler's OAuth login token does not include `api_tokens:write`, so creating a scoped token from the terminal requires a bootstrap token with **API Tokens (Edit)** or storing a dashboard-created token directly with `gh`.

#### Option A. Create the scoped token via Cloudflare API and upload to GitHub

1. Set your target account, zone, repository, and bootstrap token in your current shell.

   ```bash
   export CF_ACCOUNT_ID="19c82e6b19d3d0f0922854af683b4a36"
   export CF_ZONE_DOMAIN="virasak.com"
   export GH_REPO="virasak/projectz"
   read -s -p "Cloudflare bootstrap API token: " CF_BOOTSTRAP_TOKEN && echo
   ```

2. Resolve the Cloudflare zone ID and permission group IDs for Workers, D1, R2, Queues, and Zone Routes.

   ```bash
   CF_ZONE_ID=$(curl -fsS \
     -H "Authorization: Bearer ${CF_BOOTSTRAP_TOKEN}" \
     "https://api.cloudflare.com/client/v4/zones?name=${CF_ZONE_DOMAIN}" \
     | jq -r '.result[0].id')

   PERMS_JSON=$(curl -fsS \
     -H "Authorization: Bearer ${CF_BOOTSTRAP_TOKEN}" \
     "https://api.cloudflare.com/client/v4/user/tokens/permission_groups")

   perm_id() {
     echo "$PERMS_JSON" | jq -r --arg name "$1" '.result[] | select(.name == $name) | .id' | head -n 1
   }

   P_ACCOUNT_READ=$(perm_id "Account Settings Read")
   P_WORKERS_SCRIPTS=$(perm_id "Workers Scripts Write")
   P_D1=$(perm_id "D1 Write")
   P_R2=$(perm_id "Workers R2 Storage Write")
   P_QUEUES=$(perm_id "Queues Write")
   P_ZONE_READ=$(perm_id "Zone Read")
   P_WORKERS_ROUTES=$(perm_id "Workers Routes Write")

   printf "Zone=%s\nAccountRead=%s\nWorkersScripts=%s\nD1=%s\nR2=%s\nQueues=%s\nZoneRead=%s\nWorkersRoutes=%s\n" \
     "$CF_ZONE_ID" "$P_ACCOUNT_READ" "$P_WORKERS_SCRIPTS" "$P_D1" "$P_R2" "$P_QUEUES" "$P_ZONE_READ" "$P_WORKERS_ROUTES"
   ```

3. Mint the scoped CI token and pipe it straight into `gh secret set` without printing it to stdout.

   ```bash
   PAYLOAD=$(jq -n \
     --arg acct "com.cloudflare.api.account.${CF_ACCOUNT_ID}" \
     --arg zone "com.cloudflare.api.account.zone.${CF_ZONE_ID}" \
     --arg p_acct "$P_ACCOUNT_READ" \
     --arg p_scripts "$P_WORKERS_SCRIPTS" \
     --arg p_d1 "$P_D1" \
     --arg p_r2 "$P_R2" \
     --arg p_queues "$P_QUEUES" \
     --arg p_zone "$P_ZONE_READ" \
     --arg p_routes "$P_WORKERS_ROUTES" \
     '{
       name: "projectz-github-actions-ci",
       policies: [
         {
           effect: "allow",
           resources: { ($acct): "*" },
           permission_groups: [
             { id: $p_acct },
             { id: $p_scripts },
             { id: $p_d1 },
             { id: $p_r2 },
             { id: $p_queues }
           ]
         },
         {
           effect: "allow",
           resources: { ($zone): "*" },
           permission_groups: [
             { id: $p_zone },
             { id: $p_routes }
           ]
         }
       ]
     }')

   gh secret set CLOUDFLARE_ACCOUNT_ID --repo "${GH_REPO}" --body "${CF_ACCOUNT_ID}"

   curl -fsS -X POST "https://api.cloudflare.com/client/v4/user/tokens" \
     -H "Authorization: Bearer ${CF_BOOTSTRAP_TOKEN}" \
     -H "Content-Type: application/json" \
     --data "$PAYLOAD" \
     | jq -er '.result.value' \
     | gh secret set CLOUDFLARE_API_TOKEN --repo "${GH_REPO}"

   unset CF_BOOTSTRAP_TOKEN
   ```

#### Option B. Store a dashboard-created token via `gh`

If you create the token in the Cloudflare dashboard starting from **Edit Cloudflare Workers** (scoped to the `virasak.com` zone plus account permissions for **D1 (Edit)**, **Workers R2 Storage (Edit)**, and **Queues (Edit)**), upload both secrets via `gh`.

```bash
gh secret set CLOUDFLARE_ACCOUNT_ID --repo virasak/projectz --body "19c82e6b19d3d0f0922854af683b4a36"
gh secret set CLOUDFLARE_API_TOKEN --repo virasak/projectz
```

#### Verify secrets and trigger a live CI deploy

```bash
gh secret list --repo virasak/projectz
gh workflow run ci.yml --repo virasak/projectz --ref main
gh run watch --repo virasak/projectz
curl -fsS https://projectz.virasak.com/api/v1/health
```

## Documentation

- [Visual user manual](https://virasak.github.io/projectz/manual/) multi-page interactive guide (12 chapters + 3 compiled Markdown guides, built from `docs/manual/chapters/` via `npm run build:docs`) covering every Web UI view, collapsible sidebar, Get Started checklist, mobile PWA UX & notifications, compact mobile Board and List, state-machine-driven Drag-and-Drop, `specifying` status, UI Project Creation, 5-tab Full-Detail Ticket Page with State Trajectory and token/model/effort usage, 4-cap Quarantine reset, Telemetry with Model & Effort Breakdown, an online-by-default worker roster, and Pause/Resume Workers, Project Settings, Global Admin Role Token Management (`/admin`), Ed25519 QR device approval (`/device`), Builder/Reviewer/PM Daemons (`agy`/`claude`/`codex`/`grok`/`acp`/`custom`), GitHub Releases installer & `projectz-onboard`, annotated Light/Dark screenshots, interactive lifecycle statechart, 26 MCP tools, and troubleshooting matrix.
- [Getting started](docs/getting-started.md) step-by-step setup for local development, Remote MCP agent onboarding, worker/reviewer daemons, and Cloudflare deployment.
- [Onboarding a project](docs/onboarding-project.md) runbook for registering a repository (`github`, `gitlab`, `gitea`, or `forgejo`), provisioning agent tokens, and verifying Remote MCP on a live deployment.
- [Glossary of terms](docs/glossary.md) for human operators and coding agents (14 states, fencing tokens, DAG rules, scopes, review leases, token/model/effort usage events, device auth, worker logs, and error codes).
- [Interactive slide deck](docs/slides/index.html) walking through architecture, 26 MCP tools, worker/reviewer daemons, `/admin` role token management, `/device` approval, PWA mobile UX, and every Web UI view across 16 slides.
- [Changelog](CHANGELOG.md) summarizing release milestones from `v0.0.1` through `v0.17.0`.

## Scripts and repository layout

| Script | Command |
| :--- | :--- |
| `npm run dev` | Runs `wrangler dev` locally |
| `npm run build:docs` | Builds the multi-page docs site into `docs/dist/` |
| `npm run check:docs` | Verifies links, anchors, image assets, and statechart parity in `docs/dist/` (and `web/dist/` if present) |
| `npm run build:web` | Builds the Solid 2 SPA into `web/dist` and builds/copies `manual/` and `slides/` |
| `npm run build:worker` | Builds all four CLI bundles (`worker-client/dist/cli.js`, `reviewer-cli.js`, `triage-cli.js`, and `worker-cli.js`) |
| `npm run package:cli` | Packages `dist/projectz-cli-<version>.tar.gz` and `dist/SHA256SUMS.txt` |
| `npm run worker` | Runs the compiled `projectz-worker` multi-role supervisor CLI (`npm run worker -- ...`) |
| `npm run builder` | Runs the compiled `projectz-builder` CLI (`npm run builder -- ...`) |
| `npm run reviewer` | Runs the compiled `projectz-reviewer` CLI (`npm run reviewer -- ...`) |
| `npm run triage` | Runs the compiled `projectz-triage` backlog/triage daemon CLI (`npm run triage -- ...`) |
| `npm run cf-typegen` | Regenerates `worker-configuration.d.ts` from `wrangler.jsonc` |
| `npm run lint` | Runs Biome linting across the repository (`biome lint .`) |
| `npm run typecheck` | Runs `wrangler types`, Worker/test `tsc --noEmit`, `web`, and `worker-client` typechecks |
| `npm test` | Runs Vitest inside `workerd` via `@cloudflare/vitest-plugin` |
| `npm run test:worker` | Runs the Node worker-client test suite (`vitest.worker.config.ts`) |
| `npm run test:web` | Runs the Solid 2 web component test suite (`vitest.web.config.ts`) |
| `npm run test:coverage` | Runs all three Vitest suites sequentially with V8 coverage reporting |
| `npm run prepare` | Syncs pinned Cloudflare, `node_modules`, and local `skills/projectz-*` skills into `.agents/skills/` and `.claude/skills/` |
| `npm run check` | Runs `lint`, `typecheck`, `test`, `test:worker`, `test:web`, `build:worker`, and `dry-run` in sequence |
| `npm run db:migrate:local` | Applies D1 migrations to local `.wrangler` state |
| `npm run dry-run` | Builds `web/dist` and runs `wrangler deploy --dry-run` |

```text
.
├── .github/workflows/
│   ├── ci.yml
│   ├── preview.yml
│   └── release-cli.yml
├── AGENTS.md                   Project verification gate and architecture invariants
├── CHANGELOG.md                Release history (`v0.0.1` through `v0.17.0`)
├── biome.json                  Biome formatter and lint configuration
├── docs/
│   ├── getting-started.md     Local setup, MCP onboarding, and deployment guide
│   ├── glossary.md            Term definitions for users and coding agents
│   ├── manual/                Offline interactive visual user manual with Light/Dark screenshots
│   ├── onboarding-project.md  Runbook for onboarding repositories onto a live deployment
│   └── slides/                Offline 16-slide feature and UI walkthrough deck
├── migrations/
│   ├── 0001_initial.sql
│   ├── 0002_agent_skills_workflow.sql
│   ├── 0003_project_vcs_providers.sql
│   ├── 0004_multi_git_providers.sql
│   ├── 0005_actor_token_metadata.sql
│   ├── 0006_worker_device_auth.sql
│   ├── 0007_agent_usage_events.sql
│   ├── 0008_composite_indexes.sql
│   ├── 0009_pm_worker_role.sql
│   ├── 0010_review_leases.sql
│   ├── 0011_push_subscriptions.sql
│   ├── 0012_usage_effort.sql
│   ├── 0013_spec_feedback.sql
│   ├── 0014_vcs_reconcile_effects.sql
│   └── 0015_triage_worker_role.sql
├── scripts/
│   ├── build-docs.mjs          Static site builder & link/anchor/statechart parity verifier
│   ├── copy-manual.mjs         Builds/copies multi-page manual and slides into web/dist/
│   ├── coverage-summary.mjs    Generates Markdown coverage summary table for CI
│   ├── install.sh              GitHub Release installer and uninstaller for CLI daemons and skills
│   └── package-cli.sh          Builds release tarball and SHA256SUMS.txt
├── skills/
│   ├── projectz-builder/
│   ├── projectz-onboard/
│   ├── projectz-pm/
│   ├── projectz-review-gate/
│   └── projectz-upload-screenshot/
├── skills-lock.json            Pinned versions for npm-managed Cloudflare and dependency skills
├── templates/
│   └── orchestrate.md
├── src/
│   ├── api/            Hono REST router, public /media/* serving, and artifact streaming
│   ├── auth/           Bearer token, Cloudflare Access JWT, Ed25519 device-auth PoP, and scope guards
│   ├── do/             ProjectCoordinatorDO (leases, fencing, DAG, alarms, workers, worker_logs, review leases, WS)
│   ├── domain/         Types, Zod schemas, roles, state machine, worker protocol, device auth, event lines, notifications, trajectory, DAG, glob, fencing, ULID
│   ├── lib/            AES-256-GCM secret box, parseJsonWithSchema, structured logger, URL and DomainError helpers
│   ├── mcp/            Remote Streamable HTTP MCP server (26 tools)
│   ├── services/       D1 queries, coordination/boot/events, device auth, web-push, push-subscriptions, R2 artifacts & media, webhooks, dev seed
│   ├── vcs/            VCS provider registry, encrypted per-project settings, webhook ingress, and providers/ (github, gitlab, gitea)
│   └── workflows/      PrReconciliationWorkflow and event reconciliation
├── test/               Vitest + workerd unit, integration, guardrail, and concurrent soak suites
├── vitest.web.config.ts
├── vitest.worker.config.ts
├── web/                Solid 2 + Vite human oversight SPA (PWA manifest/sw, Tailwind CSS v4 + XState v6 + Lucide icons)
├── worker-client/      Standalone Node CLI supervisor & daemons (`projectz-worker`, `projectz-builder`, `projectz-reviewer`, `projectz-triage`, XState v6 machines, `CodingAgentAdapter` registry, Ed25519 setup + QR)
└── wrangler.jsonc
```

## License

Released under the [MIT License](LICENSE).
