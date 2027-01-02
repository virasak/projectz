# Getting started

This guide walks human operators and coding agents through running Agent PM Control Plane locally, creating projects and agent tokens, connecting an MCP client to `/mcp`, and deploying to Cloudflare Workers.

For shared vocabulary and state-machine rules, see the [Glossary of terms](glossary.md). To onboard another repository onto a live deployment, see [Onboarding a project](onboarding-project.md). For annotated Light/Dark UI walkthroughs, an interactive lifecycle statechart, and troubleshooting tables, open the [Visual user manual](https://virasak.github.io/projectz/manual/) (also hosted at `/manual/` when running the Worker and built from `docs/manual/chapters/` via `npm run build:docs`). For a compact overview deck, open the [Interactive slide deck](https://virasak.github.io/projectz/slides/) (also hosted at `/slides/` on the Worker).

## Prerequisites

- **Node.js 24 or newer** and `npm` for local development and testing.
- **Cloudflare account** with Wrangler authenticated (`npx wrangler login`) when deploying to production.
- **VCS provider credentials** (GitHub App or PAT, GitLab Cloud/self-hosted token, Gitea token, or Forgejo token) with repository access when enabling live PR/MR (`PR #N` / `MR !N`) and CI webhook reconciliation.

## Run locally in 5 minutes

1. Install dependencies (which also runs `npm run prepare` to sync Cloudflare, `node_modules`, and local `skills/projectz-*` skills) and copy the local environment template. The template sets `DEV_BYPASS_AUTH=true` so you can browse the UI and run dev seeds without Cloudflare Access.

   ```bash
   npm install
   cp .dev.vars.example .dev.vars
   ```

2. Apply the D1 migration to your local SQLite state and build the Solid 2 SPA bundle.

   ```bash
   npm run db:migrate:local
   npm run build:web
   ```

3. Start the local Worker dev server on port `8787`.

   ```bash
   npm run dev
   ```

4. Confirm the Worker and local D1 binding respond cleanly.

   ```bash
   curl http://localhost:8787/api/v1/health
   ```

   Expect a JSON payload shaped like `{"ok":true,"service":"agent-pm-control-plane","version":"v0.17.0","timestamp":"..."}`. `version` is the deployed release.

5. Seed the demo workspace by opening `http://localhost:8787` and clicking **Load Demo Data**, or call the dev seed endpoint directly.

   ```bash
   curl -X POST http://localhost:8787/api/v1/dev/seed
   ```

   Seeding is idempotent. It creates the `CORE` project, links a sample repository (`acme/agent-pm`), registers 5 actors (`human-admin`, `builder-alpha`, `builder-beta`, `reviewer-omega`, `triage-bot`), and populates 8 work items spanning `done`, `awaiting_human_approval`, `in_review`, `in_progress`, `leased`, `blocked`, and `quarantined`.

## Explore the human oversight UI

Open `http://localhost:8787` in your browser to create projects with **+ New Project**, navigate through the left project sidebar (an expanded labeled column or a collapsed icon rail on desktop, or the mobile drawer plus bottom nav on portrait screens), switch across the workspace tabs (including the guided **Get Started** checklist), open full-page ticket permalinks, manage role tokens on `/admin`, and approve worker devices on `/device`.

- **Installable PWA & Responsive Shell.** Ships a web app manifest (`web/public/manifest.webmanifest` with shortcuts for Board, Approval Inbox, and Telemetry), icons, and service worker (`web/public/sw.js`, cache `agent-pm-shell-v5` with offline 503 fallback, `SKIP_WAITING` support, and Web Push / `notificationclick` handlers). Desktop uses a left `ProjectSidebar` that is either an expanded labeled column or a collapsed icon rail (the header toggle is the only control; collapsed destinations stay one click away). Its footer houses account identity, connected-worker badge, **Notifications** dialog, **Admin**, **Manual** (opens `/manual/` in a new tab), and theme controls. Mobile viewports keep a fully hidden drawer plus `MobileBottomNav` (5 core tabs: Board, DAG, Inbox, Stats, Settings), swipe-to-dismiss, an offline banner, bottom-sheet dialogs, and foreground `RESUME_SYNC` reconnect recovery.
- **Get Started (`/?project=<KEY>&tab=get-started`).** Persistent sidebar onboarding checklist with a live completion badge (`0/5`–`5/5`) computed from workspace state with zero extra API calls. Auto-opens after creating a project with **+ New Project**, shows copyable project ID, webhook URL, `install.sh`, `/projectz-onboard`, `projectz-onboard configure-mcp --harness all`, `projectz-onboard smoke-mcp --harness all`, `projectz-builder setup`, `projectz-reviewer setup`, and `projectz-triage setup` commands, a collapsible Remote MCP & manual tokens snippet (placeholder tokens only), links to `/admin` and `/device`, and deep links to **Settings** and **+ New Work Item**. The checklist badge is complete only when all five workspace steps are done. The agent-connected step completes when any builder, reviewer, or triage daemon is connected. `projectz-onboard smoke-mcp --harness all` must exit 0 before `projectz-triage` MCP is ready. On mobile, open **Get Started** from the sidebar drawer.
- **Execution Board.** Supports both **Board** (seven Kanban columns in a single full-width row on desktop, scroll-snap with a Column Jump Strip on mobile, synchronized over `/ws/projects/:projectId`) and **List** (`/?project=<KEY>&tab=board&view=list`, sortable table for Key, Title, Status, Priority, Lane, Type, Verdicts, Lease / Agent, and Budget) display modes. Below 640px, cards and List rows compact to key, priority, status, and a two-line title. Includes live search (`Filter by key, title, agent, lane, or label…`), lane filter, **Status filter** (`All statuses`, `Open only`, and all 14 lifecycle statuses including `specifying` and `awaiting_spec_approval` with live counts), transition-driven card drag-and-drop backed by `getWorkItemCapabilities` and `getAllowedUpdateStatuses` (guarding `specifying -> ready` on non-empty `specMarkdown` and `acceptanceCriteria`, ignoring touch pointers during pointer drag, active-lease locking, and confirmation for terminal moves), token/model/effort readouts on desktop cards and rows, work-item inspection drawers with a state-machine-driven **Move Status** control, checkpoints, and verification packets, **Open full page** links to `/tickets/:itemKey`, and the **+ New Work Item** dialog.
- **Dependency DAG.** Visualizes upstream and downstream blocking edges with Fit/100% zoom controls, highlights the critical path, displays `Unlocks N` impact badges, and lets operators add or remove edges.
- **Approval Inbox.** Lists pending `trust_boundary`, `budget_override`, `production_action`, and `pr_merge` gates alongside `quarantined` items waiting for a human budget reset. From the `lg` breakpoint up, the work-item list is on the left and the selected item is in the reading pane on the right. Narrower viewports show the list, then the selected item.
- **Telemetry & Budget.** Tracks per-project and per-actor turn consumption, USD spend against each item's `WorkItemBudget` limits, and input/output/cached tokens with `model` and effective `effort` in **Model & Effort Breakdown**. **Connected Worker Clients** (linked from the sidebar footer's connected-worker badge) opens on **Online**; **Offline** and **All** are separate filters, and the connected-worker totals stay project-wide. **All Logs** or a row's **Logs** action opens **Worker Activity & Logs** in a right-hand drawer (`WorkerLogsPanel`) with worker, category (`All activity`, `Important Events`, `Agent Output`, `Daemon Logs`), and level filters. The drawer loads logs only while it is open. Writers (`projects:write`) also get a per-job **Stop** action beside active jobs on connected workers to confirm and force-stop a running agent without crashing the daemon.
- **Settings.** Configures the project's VCS integration (select `none`, `github`, `gitlab`, `gitea`, or `forgejo`, generate or set the webhook secret, configure GitHub App/PAT or GitLab/Gitea/Forgejo API token credentials, and run **Test Connection**) and manages connected repositories (`provider`, `owner`, `repo`, `defaultBranch`, `installationId`, `autoMergeEnabled`).
- **Full-Detail Ticket Page (`/tickets/:itemKey`).** Permanent link view that shares a 5-tab layout with the work-item inspector: **Overview**, **Reviews**, **Media**, **Activity**, and **State**. Includes inline **Edit Content** (title, specification, acceptance criteria; returns to **Overview**), **Copy Link**, a Tokens Used summary on **Overview**, per-run token/model/effort history on **Activity**, chronological **State Trajectory** and the XState **Statechart Inspector** on **State**, grouped review verdicts and findings, and R2 media pairs.
- **Admin — Role Token Management (`/admin`).** Global view (`/admin` or `/admin/tokens`, requiring `actors:read` to inspect and `actors:write` to mutate) displaying five **Control-Plane Roles** overview cards, pending device-enrollment badges linking to `/device`, role/status/text filters, **New Role Token** (`ActorTokenDialog`), one-time token reveal (`TokenRevealDialog`) retaining only `tokenPrefix`, two-step **Rotate** and **Revoke** actions, and **Activate / Deactivate** toggles with self-lockout protection.
- **Device Authorization Approval (`/device`).** Approves or denies pending RFC 8628 + Ed25519 worker enrollment requests opened from a terminal QR code or `/device?code=XXXX-XXXX` link (`/setup/worker` also routes here). Displays device metadata, hostname, requested role/project/lane/runtime, and Ed25519 public key fingerprint before minting a scoped actor token.

## Create a project, repository, and work item

Admins with `projects:write` scope can click **+ New Project** in the top header (`Create Project` dialog) to create a project directly in the Web UI, or use the REST API below to create a project, attach a repository (`github`, `gitlab`, `gitea`, or `forgejo`), and add your first `ready` work item.

1. Create a project with an uppercase `key` and default guardrails.

   ```bash
   curl -X POST http://localhost:8787/api/v1/projects \
     -H "Content-Type: application/json" \
     -d '{
       "key": "APP",
       "name": "Application Platform",
       "description": "Control-plane workspace for core application tasks",
       "trustBoundaryGlobs": ["src/auth/**", "migrations/**"],
       "defaultBudget": {
         "maxAttempts": 3,
         "maxFixRounds": 3,
         "maxAgentTurns": 100,
         "maxCostUsd": 5.0
       }
     }'
   ```

   Save `project.id` from the JSON response as `<PROJECT_ID>`.

2. Link a target repository to the project (`provider`: `"github"`, `"gitlab"`, `"gitea"`, or `"forgejo"`; GitLab nested subgroups use `"owner": "org/group/subgroup"`).

   ```bash
   curl -X POST http://localhost:8787/api/v1/projects/<PROJECT_ID>/repositories \
     -H "Content-Type: application/json" \
     -d '{
       "provider": "github",
       "owner": "your-org",
       "repo": "your-repo",
       "defaultBranch": "main",
       "installationId": 123456,
       "autoMergeEnabled": false
     }'
   ```

   Save `repository.id` as `<REPO_ID>`. You can also manage connected repositories in the **Settings** tab or update them via `PATCH` and `DELETE /api/v1/projects/<PROJECT_ID>/repositories/<REPO_ID>`.

3. Optionally configure per-project VCS settings (`github`, `gitlab`, `gitea`, or `forgejo`) for webhook verification and outbound PR/MR comments/auto-merge via the **Settings** tab or `PUT /api/v1/projects/<PROJECT_ID>/vcs`.

   ```bash
   curl -X PUT http://localhost:8787/api/v1/projects/<PROJECT_ID>/vcs \
     -H "Content-Type: application/json" \
     -d '{
       "provider": "github",
       "enabled": true,
       "config": {
         "apiBaseUrl": "https://api.github.com",
         "appId": "123456",
         "defaultInstallationId": 123456
       },
       "secrets": {
         "webhookSecret": "your-webhook-secret",
         "privateKeyPem": "-----BEGIN PRIVATE KEY-----\n..."
       }
     }'
   ```

   For GitHub PATs or GitLab/Gitea/Forgejo integrations, pass `secrets.accessToken` instead of GitHub App keys (the response exposes `secretsStatus.hasAccessToken`), and optionally pass `"generateWebhookSecret": true` to have the server generate `generatedWebhookSecret`. The response returns the project's webhook ingress URL at `/webhooks/projects/<PROJECT_ID>/<provider>` alongside `secretsStatus` boolean flags. Click **Test Connection** in the **Settings** tab (or call `POST /api/v1/projects/<PROJECT_ID>/vcs/test`) to verify outbound API credentials.

4. Create a ready work item linked to that repository.

   ```bash
   curl -X POST http://localhost:8787/api/v1/projects/<PROJECT_ID>/work-items \
     -H "Content-Type: application/json" \
     -d '{
       "type": "feature",
       "title": "Add health metrics endpoint",
       "specMarkdown": "Expose Worker latency counters at GET /api/v1/metrics.",
       "acceptanceCriteria": [
         "Endpoint validates actor token scope",
         "Unit tests cover authenticated and unauthenticated callers"
       ],
       "status": "ready",
       "priority": 1,
       "targetRepoId": "<REPO_ID>",
       "labels": ["api", "observability"]
     }'
   ```

## Provision actor tokens for coding agents

Builder and reviewer agents must run under separate actor identities. If the same non-human actor attempts to review a work item it previously built or leased, the coordinator rejects the call with `403 ACTOR_SEPARATION_VIOLATION`.

1. Create a `builder_agent` actor.

   ```bash
   curl -X POST http://localhost:8787/api/v1/actors \
     -H "Content-Type: application/json" \
     -d '{
       "displayName": "Builder Agent",
       "role": "builder_agent",
       "scopes": [
         "projects:read",
         "tasks:read",
         "tasks:create",
         "tasks:claim",
         "tasks:write",
         "artifacts:read",
         "approvals:request"
       ]
     }'
   ```

2. Create a separate `reviewer_agent` actor.

   ```bash
   curl -X POST http://localhost:8787/api/v1/actors \
     -H "Content-Type: application/json" \
     -d '{
       "displayName": "Reviewer Agent",
       "role": "reviewer_agent",
       "scopes": [
         "projects:read",
         "tasks:read",
         "reviews:write",
         "artifacts:read"
       ]
     }'
   ```

3. Create a separate `triage_agent` actor for PM sessions.

   ```bash
   curl -X POST http://localhost:8787/api/v1/actors \
     -H "Content-Type: application/json" \
     -d '{
       "displayName": "Triage Agent",
       "role": "triage_agent",
       "scopes": [
         "projects:read",
         "tasks:read",
         "tasks:create",
         "tasks:write",
         "artifacts:read"
       ]
     }'
   ```

Store each returned `token` immediately. The server hashes bearer tokens with SHA-256 into `actors.token_hash` (storing only `tokenPrefix` and `tokenRotatedAt` metadata) and never returns the raw token again. Admins with `actors:write` can also create, edit scopes, rotate, revoke, and activate/deactivate role tokens visually on **`/admin`** (`Admin — Role Token Management`) or via `PATCH /api/v1/actors/:actorId`, `POST /api/v1/actors/:actorId/rotate-token`, and `POST /api/v1/actors/:actorId/revoke-token`.

During local development with `DEV_BYPASS_AUTH=true`, HTTP callers without an `Authorization` header default to `dev-human` or can pass `X-Dev-Actor-Id: builder-alpha` to test role behavior. Bearer tokens take precedence whenever an `Authorization` header is present.

## Connect a coding agent via Remote MCP

Coding agents connect over Streamable HTTP at `http://localhost:8787/mcp` locally or `https://<worker-domain>/mcp` in production.

Configure three role-specific MCP server entries pointing to the same `/mcp` URL, each with its own scoped Bearer token (`projectz-triage`, `projectz-builder`, and `projectz-reviewer`), or generate them automatically with `bash skills/projectz-onboard/onboard-helper.sh configure-mcp --harness all --slug <slug>`.

```json
{
  "mcpServers": {
    "projectz-triage": {
      "type": "http",
      "url": "http://localhost:8787/mcp",
      "headers": {
        "Authorization": "Bearer <TRIAGE_TOKEN>"
      }
    },
    "projectz-builder": {
      "type": "http",
      "url": "http://localhost:8787/mcp",
      "headers": {
        "Authorization": "Bearer <BUILDER_TOKEN>"
      }
    },
    "projectz-reviewer": {
      "type": "http",
      "url": "http://localhost:8787/mcp",
      "headers": {
        "Authorization": "Bearer <REVIEWER_TOKEN>"
      }
    }
  }
}
```

A standard agent execution loop uses these MCP tools in order.

1. For PM sessions, call `get_boot_report` with `projectId`, `roleId`, and optional `lane` to inspect board state, open PRs, pending gates, and unread role messages, then call `search_work_items`, `create_work_item`, or `update_work_item` as choices settle.
2. For worker sessions, call `list_ready_tasks` with `{"projectId": "<PROJECT_ID>"}` (and optional `lane`) to fetch unblocked, unleased `ready` or `changes_requested` items ordered by priority.
3. Call `get_task_context` with `{"workItemId": "<WORK_ITEM_ID>"}` to read the compact spec, acceptance criteria, latest 3 checkpoints, PR links, `lastReviewedSha`, `openBlockers`, `media`, R2 artifact URIs, and `<untrusted_github_data>`-fenced external comments.
4. Call `claim_task` with `{"workItemId": "<WORK_ITEM_ID>"}` (and optional `ttlSeconds` between `30` and `3600`, defaulting to `900`). Record `fencingToken` and `recommendedBranch`.
5. Write code locally and call `save_checkpoint` regularly with your current `fencingToken`, `summary`, `nextStep`, `turnsUsedDelta`, and `costUsdDelta`. For long runs, call `renew_lease` with the same `fencingToken` before `expiresAt`. If you must wait on an external CI run or deploy, commit, push, and call `pause_for_external`. A `tasks:write` actor clears a stuck wait with `resume_from_external` (`workItemId`, optional `outcome` and `reason`). If you hold the lease and cannot continue because a human decision, credential, or asset is missing and there is no check command, call `declare_blocker` with the current `fencingToken` and a reason, then stop. Do not call `update_work_item` to force `blocked`.
6. Push your branch (`feat/<slug>`, `fix/<slug>`, `chore/<slug>`, or `work/<ITEM_KEY>-<slug>`) and open a Pull Request (`PR #N` on GitHub/Gitea/Forgejo) or Merge Request (`MR !N` on GitLab) with `Work-Item: <ITEM_KEY>` in the description. For UI changes, upload synthetic screenshots via `POST /api/v1/work-items/<WORK_ITEM_ID>/media` (or `skills/projectz-upload-screenshot/upload-screenshot.sh`) and paste the returned `/media/*` Markdown links into the PR/MR description.
7. Call `submit_for_review` with `fencingToken`, `summary`, `filesChanged`, `verificationPacket`, and `pullRequest` metadata. If any changed file matches `trustBoundaryGlobs`, the coordinator creates a `trust_boundary` approval gate and transitions the item to `awaiting_human_approval`. Otherwise the item enters `in_review`, where a separate `reviewer_agent` discovers it via `list_review_tasks` (or a `review_ready` WebSocket push) and submits a SHA-bound verdict via `submit_review_verdict` (`pass`, `block`, or `error`, with `reviewedSha`, `focus`, and batch findings) or `record_review_finding`.

## Run worker and reviewer daemons

Instead of polling `/mcp` manually, you can run the standalone builder, reviewer, and triage backlog daemons (`projectz-builder`, `projectz-reviewer`, `projectz-triage`) — or supervise them together with `projectz-worker` — against a project WebSocket stream (`/ws/projects/:projectId/worker`).

1. Install the prebuilt CLI daemons (`projectz-worker`, `projectz-builder`, `projectz-reviewer`, `projectz-triage`, `projectz-onboard`) and all five portable skills from GitHub Releases (requires Node.js 22+, `curl`, `tar`, and `sha256sum` or `shasum`):

   ```bash
   curl -fsSL https://raw.githubusercontent.com/virasak/projectz/main/scripts/install.sh | bash
   ```

   Pass `--version <vX.Y.Z>`, `--harness <antigravity|claude|codex|grok|all|none>`, `--bin-dir <dir>`, `--install-dir <dir>`, or `--uninstall` after `bash -s --` to customize installation.

   > **Breaking changes:** In `v0.7.2`, the builder CLI was renamed from `projectz-worker` to `projectz-builder` with `builder` config and `bld-` `clientId` prefix (leftover `"worker"` config keys are still rejected as unrecognized). In `PROJZ-129`, the former PM CLI binary was renamed to `projectz-triage` (`triage-cli.js`, `npm run triage`, `PROJECTZ_ROLE=triage`), the `"pm"` config block was renamed to `"triage"` with no legacy alias (keep `"skill": "projectz-pm"`), and a new `projectz-worker` (`worker-cli.js`, `npm run worker`) multi-role supervisor CLI was added. Remove stale `~/.local/bin/projectz-pm` symlinks and re-run the installer.

2. Pair the machine with an Ed25519 device keypair and approve it in `/device` (or skip directly to step 3 if you already have tokens configured by `projectz-onboard`):

   ```bash
   projectz-builder setup --url https://projectz.virasak.com --project CORE
   projectz-reviewer setup --url https://projectz.virasak.com --project CORE
   projectz-triage setup --url https://projectz.virasak.com --project CORE
   ```

   Pass `--no-qr`, `--no-wait` (resume later with `--resume`), `--connect`, `--new-key`, or `--expires-in <seconds>` as needed. A connected daemon does not finish harness MCP. Run `projectz-onboard configure-mcp --harness all`, then `projectz-onboard smoke-mcp --harness all`, and require that smoke to exit 0 before treating `projectz-triage` as ready.

3. Inside an onboarded repository (`.projectz.json`, `.agent/projectz.json`, or `.agent/orchestrate.md` paired with `~/.config/projectz/<slug>-tokens.json` or `~/.config/projectz/config.json`), start both daemons without connection flags:

   ```bash
   # Auto-resolves URL, project, and builder_agent / reviewer_agent tokens
   projectz-builder
   projectz-reviewer
   ```

   Pass explicit flags to override any resolved value or target a local `DEV_BYPASS_AUTH=true` instance (`--dev-actor-id` instead of `--token`):

   ```bash
   # Builder daemon using isolated per-ticket git worktrees
   projectz-builder \
     --url http://localhost:8787 \
     --project CORE \
     --dev-actor-id builder-alpha \
     --worktree-dir ../projectz-worktrees

   # Separate post-submit reviewer daemon watching code focus
   projectz-reviewer \
     --url http://localhost:8787 \
     --project CORE \
     --dev-actor-id reviewer-omega \
     --focus code
   ```

   > **Contributor fallback (local repo checkout):** Run `npm run build:worker`, then launch via `npm run worker`, `npm run builder`, `npm run reviewer`, or `npm run triage` (with zero arguments inside an onboarded repo, or `-- ...` to pass flags).

4. Use `--config <path>` (or `PROJECTZ_CONFIG_FILE`) to load an explicit config JSON file instead of `~/.config/projectz/config.json` without falling back (relative paths inside it resolve against the file's directory). Inspect resolved settings, sources, redacted secret flags (`hasToken`), per-role runtimes (`builderRuntime`, `reviewerRuntime`, `triageRuntime`), and runtime warnings with:

   ```bash
   projectz-worker config --json
   projectz-builder config --json
   projectz-reviewer config --json
   projectz-triage config --json
   ```

   Daemon start rejects a missing runtime executable, an agy model that `agy models` does not list, a grok model that `grok models` does not list, an agy effort outside `none`, `low`, `medium`, `high`, `xhigh`, and `max`, and a grok effort outside `low`, `medium`, `high`, and `xhigh`. `config` stays offline and only warns about the executable and those effort values. It does not run `agy models` or `grok models`.

   `--runtime` accepts `agy` (default), `claude`, `codex`, `grok`, `acp`, and `custom`. `grok` runs `grok -p <prompt> --always-approve --output-format stream-json` by default. `acp` defaults to `opencode acp` and speaks JSON-RPC 2.0 over stdio. A `session/set_model` method-not-found response is a non-fatal warning and the run continues with the server/default model. `--effort` applies to `agy` and `grok` (passed to `grok` as `--reasoning-effort`). When a higher-precedence layer (a per-role section, a higher-priority config file, `PROJECTZ_RUNTIME`, or `--runtime`) selects a different runtime, `model`, `effort`, `agentBin`, `agentArgs`, and `customCmd` from lower layers tied to another runtime are ignored. Lower layers with no runtime set count as `agy`, so set those options in the same layer as the override or above it.

   For `--runtime custom`, `--custom-cmd` supports the `{model}` placeholder alongside `{prompt}`, `{workItemId}`, `{itemKey}`, `{projectId}`, `{projectKey}`, `{branch}`, `{repoDir}`, and `{fencingToken}`.

   A repository `.projectz.json` can configure `builder`, `reviewer`, and `triage` sections (never put `token`, `builder.token`, `reviewer.token`, or `triage.token` in repo configs; store credentials in `~/.config/projectz/<slug>-tokens.json` or `~/.config/projectz/config.json`):

   ```json
   {
     "url": "https://projectz.virasak.com",
     "projectKey": "CORE",
     "slug": "core",
     "builder": {
       "runtime": "agy",
       "model": "gemini-2.5-pro",
       "effort": "high",
       "lane": "backend",
       "maxConcurrency": 2,
       "actor": "core-builder"
     },
     "reviewer": {
       "runtime": "claude",
       "model": "claude-sonnet-4-6",
       "reviewFocus": "code",
       "isAdvisory": false,
       "actor": "core-reviewer"
     },
     "triage": {
       "runtime": "custom",
       "model": "gpt-5",
       "customCmd": "my-agent --model {model} --prompt {prompt}",
       "lane": "triage",
       "actor": "core-triage"
     }
   }
   ```

5. Use `--advisory` on a reviewer daemon for non-blocking checks (such as `security` or `docs` advisory runs), `--dry-run` to preview eligible items without claiming leases, `--once` to execute a single task and exit, and `--version` to print the installed release version. Live builder and reviewer status and streamed logs (`worker_logs` over WebSocket, queried via `GET /api/v1/projects/:projectId/worker-logs` or `list_worker_logs`) appear in the sidebar footer badge and **Telemetry** tab.

## Install portable skills

The one-line GitHub Release installer above extracts all five `projectz` workflow skills (`projectz-onboard`, `projectz-pm`, `projectz-builder`, `projectz-review-gate`, and `projectz-upload-screenshot`) into `~/.local/share/projectz/skills/` and links them into Antigravity, Claude Code, Codex, and Grok (`~/.grok/skills/`) automatically. You can re-link skills anytime with `projectz-onboard link-skills --harness all` (or, from a local `projectz` repo checkout, `bash skills/projectz-onboard/onboard-helper.sh link-skills --harness all`), then run `/projectz-onboard` (or copy [templates/orchestrate.md](../templates/orchestrate.md) to `.agent/orchestrate.md`) in your target repository.

## Connect a VCS provider and deploy to Cloudflare Workers

1. Configure your VCS provider credentials and permissions:
   - **GitHub (`github`).** Create a GitHub App (`Contents` read-only, `Pull requests` read/write, `Checks` and `Commit statuses` read-only, `Metadata` read-only, zero access to `Issues` and `Projects`) or use a Personal Access Token (`accessToken`). Subscribe to `pull_request`, `check_suite`, `check_run`, `pull_request_review`, and `issue_comment`.
   - **GitLab (`gitlab`).** Use a GitLab Cloud or self-hosted API token (`accessToken`) and subscribe to `Merge request events`, `Pipeline events`, and `Comments`.
   - **Gitea & Forgejo (`gitea`, `forgejo`).** Use an API token (`accessToken`) and subscribe to `Pull request`, `Pull request review`, `Issue comment`, and `Commit status` / `Status`.

2. Point the provider webhook URL for a project at `https://<worker-domain>/webhooks/projects/<PROJECT_ID>/<provider>` (copied from the **Settings** tab or `GET /api/v1/projects/<PROJECT_ID>/vcs`) and configure a strong webhook secret (or generate one with `generateWebhookSecret: true`). Incoming `PR #N` (GitHub, Gitea, Forgejo) and `MR !N` (GitLab) events reconcile work items via `PrReconciliationWorkflow`.

3. Provision the required Cloudflare resources and paste the resulting `database_id` into `wrangler.jsonc`.

   ```bash
   npx wrangler d1 create agent-pm-db
   npx wrangler r2 bucket create agent-pm-artifacts
   npx wrangler queues create github-events-q
   npx wrangler queues create github-events-dlq
   ```

4. Apply the D1 schema remotely and upload production secrets. Set `SETTINGS_ENCRYPTION_KEY` so the Worker can encrypt per-project VCS credentials in D1, and leave `DEV_BYPASS_AUTH` unset in production so all requests enforce Bearer tokens or Cloudflare Access JWTs (`Cf-Access-Jwt-Assertion` header or `CF_Authorization` cookie fallback).

   ```bash
   npx wrangler d1 migrations apply agent-pm-db --remote
   npx wrangler secret put SETTINGS_ENCRYPTION_KEY
   npx wrangler secret put CF_ACCESS_TEAM_DOMAIN
   npx wrangler secret put CF_ACCESS_AUD
   ```

   Configure Cloudflare Access with a path split on your Worker hostname:
   - **Protect `/` (Web UI)** with your Cloudflare Access policy so human operators sign in through Access and receive the `CF_Authorization` session cookie.
   - **Add Bypass policies for `/api/v1/*`, `/ws/*`, `/mcp`, `/webhooks/*`, and `/media/*`** so Bearer-token daemons (`projectz-builder`, `projectz-reviewer`), CLI tools (`upload-screenshot.sh`, `curl`), Remote MCP clients, VCS webhooks, and public `/media/*` assets reach the Worker directly without `302` Access login redirects. Browser Web UI sessions automatically send the `CF_Authorization` cookie on same-origin `/api/v1/*` and `/ws/*` calls, and the Worker verifies its RS256 JWKS signature and enforces same-origin `Origin` checks on mutating HTTP methods and WebSocket upgrades.

   Then configure each project's VCS provider (`github`, `gitlab`, `gitea`, or `forgejo`), credentials, and webhook secret in the Web UI **Settings** tab or via `PUT /api/v1/projects/<PROJECT_ID>/vcs`, and click **Test Connection** (or call `POST /api/v1/projects/<PROJECT_ID>/vcs/test`) to verify outbound API access.

   Optionally set `APP_BASE_URL`, `R2_PUBLIC_HOST`, `ALERT_WEBHOOK_URL`, and `READY_TASK_WEBHOOK_URL` as Worker variables or secrets for outbound PR verification links, custom `/media/*` hosts, and event alerts.

   To enable background W3C Web Push notifications for the PWA, also configure `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY`, and `VAPID_SUBJECT` as Worker secrets (with optional `PUSH_ALLOWED_HOSTS` to add custom push-service host suffixes on top of the built-in defaults). When any required VAPID variable is unset, the Worker falls back gracefully with `webPushConfigured: false` while foreground WebSocket toast notifications continue to work.

5. Build the SPA and deploy the Worker.

   ```bash
   npm run build:web
   npx wrangler deploy
   ```

## Run tests and verification locally

Run Biome linting, TypeScript checks across Worker, test, web, and worker-client configs, the `workerd`, Node worker-client, and Solid 2 web test suites, and packaging verification.

```bash
npm run check
```

## Troubleshooting common issues

| Symptom or error | Cause | Resolution |
| :--- | :--- | :--- |
| `404` on `POST /api/v1/dev/seed` | `DEV_BYPASS_AUTH` is not set to `"true"` | Set `DEV_BYPASS_AUTH=true` in local `.dev.vars` and restart `npm run dev` |
| `401 UNAUTHORIZED` | Missing, malformed, or inactive Bearer token or invalid/missing Cloudflare Access JWT (`Cf-Access-Jwt-Assertion` or `CF_Authorization`) | Verify `Authorization: Bearer <token>` or configure `CF_ACCESS_TEAM_DOMAIN` and `CF_ACCESS_AUD` |
| `403 FORBIDDEN` (cookie auth) | Mutating HTTP request (`POST`, `PUT`, `PATCH`, `DELETE`) or WebSocket upgrade authenticated via `CF_Authorization` cookie without a matching same-origin `Origin` header | Send requests from the same origin as the Worker, or authenticate CLI/daemon calls with `Authorization: Bearer <token>` |
| `409 STALE_FENCING_TOKEN` | Active lease expired or another actor claimed the work item | Stop modifying the task, call `get_task_context`, and re-claim only if the item returned to `ready` |
| `403 ACTOR_SEPARATION_VIOLATION` | Same non-human actor tried to claim or review a task it built or previously leased | Switch to a distinct `reviewer_agent` token with `reviews:write` scope |
| `SETTINGS_ENCRYPTION_KEY` error or failed VCS test | Missing encryption key secret or invalid provider credentials | Set `SETTINGS_ENCRYPTION_KEY` in `.dev.vars` or Wrangler secrets and run **Test Connection** in **Settings** |
| `409 BUDGET_EXCEEDED` or claim `409 CONFLICT` on quarantined item | Attempts, fix rounds, turns, or USD cost exceeded `WorkItemBudget` | Have a `human` actor reset or raise limits in **Approval Inbox** or via `POST /api/v1/work-items/:id/reset-quarantine` |
