---
name: verify-projectz
description: Launch, drive, and capture proof for Agent PM Control Plane (projectz) across its Solid SPA, REST API, and Streamable HTTP MCP server using isolated local Wrangler state. Use when proving UI flows, API/DO transitions, or MCP tool behavior against a live Worker instance.
---

# Verify projectz

Agent PM Control Plane serves a Solid 2 SPA from `web/dist` (including the main workspace (tabs `Get Started`, `Board`, `Dependency DAG`, `Approval Inbox`, `Coordination`, `Telemetry`, `Settings`), `/tickets/:idOrKey`, `/admin`, `/device` (alias `/setup/worker`), `/statechart`, and `/manual/`), a Hono REST API under `/api/v1/*`, a Streamable HTTP MCP endpoint at `/mcp`, hibernatable WebSockets at `/ws/projects/:projectId` and `/ws/projects/:projectId/worker`, and project-scoped VCS webhooks at `/webhooks/projects/:projectId/:provider` (for example `/webhooks/projects/:projectId/github` or `/gitlab`). The primary user surface is the Web UI backed by Cloudflare D1, SQLite Durable Objects (`ProjectCoordinatorDO`), R2 (`ARTIFACTS_BUCKET`), Queues, and Workflows.

Each verification run uses its own ephemeral TCP port, inspector port, and `--persist-to` directory under `/tmp/projectz-verify-run/<run-id>/`, with `DEV_BYPASS_AUTH=true` injected via `--var`. Never drive port `8787` or `.wrangler/state` from a developer session.

## Launch

Ensure dependencies are installed (`npm ci` if `node_modules/` is missing). If `web/dist/index.html` is absent or `web/src/` changed since the last build, `verify-env.sh start` builds `web/dist` automatically (`npm run build:web`), applies D1 migrations locally to the isolated state directory, and starts `wrangler dev` in its own POSIX session.

```bash
.agents/skills/verify-projectz/scripts/verify-env.sh start
```

Pass `--run-id <id>` or `--port <port>` if you want a deterministic run identifier or port. The command prints `RUN_ID`, `BASE_URL`, `PORT`, `INSPECTOR_PORT`, `PID`, `PGID`, `STATE_DIR`, `EVIDENCE_DIR`, and `BUILD_REV`. Startup is ready only after `GET $BASE_URL/api/v1/health` returns `{"ok":true,...}` and `GET $BASE_URL/` returns HTTP `200` containing `Agent PM Control Plane`.

To load the baseline `CORE` demo project (1 repository, 5 actors, 8 work items across `done`, `awaiting_human_approval`, `in_review`, `in_progress`, `leased`, `blocked`, and `quarantined`), run the seed helper or click `Load Demo Data` in the UI.

```bash
.agents/skills/verify-projectz/scripts/verify-env.sh seed "$RUN_ID"
```

Always tear down started instances with `verify-env.sh stop "$RUN_ID"`, even after failed runs.

## Doctor

Run the read-only health check before driving any feature and whenever behavior looks unexpected.

```bash
.agents/skills/verify-projectz/scripts/verify-env.sh doctor "$RUN_ID"
```

`doctor` verifies seven facts and exits non-zero if any fails.

1. The recorded `PID` is alive.
2. `lsof` (with `ss` fallback) shows `PORT` listening under the run's `PGID` or `PID`.
3. `GET $BASE_URL/api/v1/health` returns `ok: true`, `service: "agent-pm-control-plane"`, and a non-empty `version` string starting with `v`.
4. `GET $BASE_URL/api/v1/config` returns `devMode: true` and a non-empty `version` string starting with `v`.
5. `GET $BASE_URL/api/v1/me` returns `devBypassAuth: true` with `actor.role == "human"`.
6. `GET $BASE_URL/` returns HTTP `200` with `Agent PM Control Plane` in the HTML body.
7. `BUILD_REV` matches `git rev-parse --short HEAD` in the repo.

## Drive

Drive the Web UI with `browser_subagent` using ARIA roles and accessible names from the components in `web/src/`.

- **Empty state and seed.** Click button `Load Demo Data`. Wait for `CORE — Agent PM Core` in the `Project` combobox, `Live WS` in the top header, and the seven Kanban columns on `Execution Board`. Click `New Project` in the top header to open `Create Project` when creating a new project from the UI.
- **Navigation tabs and global Admin.** Inside `tablist` `Control plane sections`, switch between tabs `Get Started`, `Board`, `Dependency DAG`, `Approval Inbox`, `Coordination`, `Telemetry`, and `Settings`. Open the `Notifications` dialog from the sidebar footer to manage Web Push subscriptions and foreground toasts. Click the `Admin` link in the sidebar footer (or navigate to `/admin` / `/admin/tokens`) to open `Admin — Role Token Management`, or `Statechart` (`/statechart`) for the full interactive `workItemMachine` diagram. Navigate to `/device` (or `/setup/worker`) for RFC 8628 worker device approvals.
- **Project Settings.** On `Settings`, configure the per-project VCS provider (`None (Disabled)`, `GitHub`, `GitLab`, `Gitea`, or `Forgejo`), copy the project webhook URL (`/webhooks/projects/:projectId/<provider>`), generate or manage encrypted webhook and API credentials, run `Test Connection` (after saving a non-`none` provider), use `VCS sync` (`Dry run`, `Reconcile now`, `Refresh deliveries`) to reconcile PRs/MRs and inspect accepted webhook deliveries, and add, update (`autoMergeEnabled`), or remove connected repositories (`provider`, `owner`, `repo`, `defaultBranch`, `installationId`).
- **Board filtering, List view, drag-and-drop, and creation.** Toggle `Board` or `List` inside `Board display mode` (`/?project=CORE&tab=board&view=list`), filter by `Filter by lane` or `Filter by status` (`All statuses`, `Open only`, or any of the 14 statuses including `specifying` and `awaiting_spec_approval`), or fill the `searchbox` (placeholder `Filter by key, title, agent, lane, or label…`) to filter cards. Below 640px, Board cards and List rows compact to key, priority, status, and a two-line title (`data-mobile-compact-list` on the List table). Drag unleased, non-terminal cards across valid drop zones (every drop opens `StatusMoveDialog` for confirmation with an optional reason; `specifying -> ready` requires non-empty spec and acceptance criteria). Click `New Work Item` to open the creation menu (`Bug`, `Feature`, `Improvement` quick `backlog` brief dialogs, or `Full form…` to open `Create Work Item` with required fields `Title *` and `Specification Markdown *`, plus optional `Acceptance Criteria (one per line)`, `Labels (comma-separated)`, `Type`, `Priority`, `Initial Status`, and `Target Repository`).
- **Admin Role Token Management (`/admin`).** Filter actors by role (`Control-Plane Roles` cards or role filter buttons), token status (`All Statuses`, `Active`, `Inactive`, `No Token`), or search (`Filter by actor ID, display name, role, or scope…`). Provision tokens with `New Role Token` -> `Create Role Token`, capture the one-time secret in `Role Token Created` (`TokenRevealDialog`), edit scopes via `Edit <id>`, run two-step `Rotate Token` -> `Confirm Rotate` or `Revoke Token` -> `Confirm Revoke`, and toggle `Activate` / `Deactivate` (subject to self-lockout protection).
- **Work item inspection and ticket page.** Click any card button or table row button to open `WorkItemDialog`. The dialog and `/tickets/:idOrKey` share five tabs: `Overview`, `Reviews`, `Media`, `Activity`, and `State`. `Overview` shows `Specification`, `Acceptance Criteria`, `Budget Utilization`, and `Tokens Used` (input, output, cached, model, and effort). `Activity` holds the checkpoint timeline and per-run usage. `State` holds `State Trajectory` on the ticket page and `Statechart Inspector`. Click `Open full page` (or navigate directly to `/tickets/:idOrKey`) for `Copy Link` and inline `Edit Content` (which returns to `Overview`).
- **Connected workers and Telemetry.** Click the connected-worker badge (`<N> Workers`) in the sidebar footer (showing `B/R` or `B/R/P` counts) or switch to `Telemetry` to inspect the `Connected Workers` KPI card, dispatch pause/resume controls (`Pause Workers` / `Resume Workers`), CLI version-skew banners, the `Model & Effort Breakdown` table, and `Connected Worker Clients`. The roster opens on the `Online` tab (`Offline` and `All` are separate filters; connected totals stay project-wide). `All Logs` opens `Worker Activity & Logs` in a right-hand drawer (a row `Logs` button titles the drawer `Worker Logs — <clientName>` with inner `aria-label="Worker Activity & Logs"`).
- **Dependency DAG.** On `Dependency DAG`, pick options in `Blocker (must finish first)` and `Blocked Item`, click `Add Dependency`, and verify the edge appears in `Topological dependency table`. Remove an edge with button `Remove blocker <BLOCKER_KEY> from <BLOCKED_KEY>`.
- **Approval Inbox.** On `Approval Inbox` (master-detail `Listbox` `Approval inbox` on the left, selected item reading pane on the right), inspect R2 `Verification Packet Summary` and `Commands Executed` tables, fill `Decision Note`, and click `Approve Gate` or `Request Changes` (or `Approve spec` / `Request changes` on autonomous PM spec approvals). On quarantined items, edit `New Max Attempts`, `New Max Fix Rounds`, `New Max Agent Turns`, and `New Max Cost USD` (breach-aware defaults; blank resets exhausted counters) and click `Reset Quarantine Budget`. Click `Open ticket` to open `WorkItemDialog`.
- **REST API and MCP.** Drive `/api/v1/*` and `/mcp` with `curl`. Always pass `Accept: application/json, text/event-stream` and `Content-Type: application/json` to `/mcp`, plus `Authorization: Bearer <token>` for scoped actors created via `POST /api/v1/actors`.

## Evidence

Store all proof artifacts under `/tmp/projectz-verify-evidence/<run-id>/` (printed as `EVIDENCE_DIR` by `start`).

- Exercise the real user path (UI dialog, tab action, REST endpoint, or `/mcp` JSON-RPC call), not test-only setters or direct SQLite writes.
- Capture both the action and the resulting persisted state, including a page reload or a read-only second view (`GET /api/v1/projects/:projectId/board`, `dag`, `inbox`, `telemetry`, or `GET /api/v1/work-items/:id`).
- Save UI screenshots (`*.png`) alongside JSON/stdout captures (`doctor.txt`, `board-after.json`, `mcp-transcript.txt`).
- When verifying packaging with `npm run dry-run`, observe that `web/dist` builds and `wrangler deploy --dry-run` succeeds without network publish side effects.

## Cleanup

Tear down the isolated Worker and scratch state directory with `stop`.

```bash
.agents/skills/verify-projectz/scripts/verify-env.sh stop "$RUN_ID"
```

`stop` kills only the started process group (`-$PGID`) and `$PID` via `SIGTERM` then `SIGKILL` after 5 seconds. It never kills processes by name (`pkill` or `killall`). It confirms `$PORT` is free, deletes `/tmp/projectz-verify-run/<run-id>`, and preserves `/tmp/projectz-verify-evidence/<run-id>/` untouched.

## Helpers

The executable helper lives at [verify-env.sh](./scripts/verify-env.sh).

- Start an isolated instance. `.agents/skills/verify-projectz/scripts/verify-env.sh start [--run-id <id>] [--port <port>]`
- Check liveness, port ownership, auth mode, HTML root, and commit match. `.agents/skills/verify-projectz/scripts/verify-env.sh doctor <run-id>`
- Seed the `CORE` demo dataset. `.agents/skills/verify-projectz/scripts/verify-env.sh seed <run-id>`
- Stop the started process group and clean scratch state while preserving evidence. `.agents/skills/verify-projectz/scripts/verify-env.sh stop <run-id>`

## Feature map

Read the index first, then follow the matching feature recipe in [features/README.md](./features/README.md).

- [Execution board](./features/execution-board.md) covers demo seeding, UI project creation, Board/List modes, status filtering, transition-driven drag-and-drop, live search filtering, work-item creation, dialog inspection, and reload persistence.
- [Full-detail ticket page](./features/ticket-detail-page.md) covers `/tickets/:idOrKey` routing, `Copy Link`, inline content editing, State Trajectory, Statechart Inspector, and grouped review verdicts.
- [Dependency DAG](./features/dependency-dag.md) covers graph rendering, adding blocking edges, cycle rejection alerts, and edge removal.
- [Approval inbox](./features/approval-inbox.md) covers trust-boundary gate review, R2 verification packet inspection, gate decisions, and quarantine budget resets.
- [Telemetry dashboard](./features/telemetry-dashboard.md) covers KPI cards, the online-by-default worker roster, Model & Effort Breakdown, the logs drawer, actor role breakdowns, per-item budget tables, and cross-checking REST totals.
- [Project settings](./features/project-settings.md) covers multi-VCS provider selection, generated webhook secrets, encrypted credentials, Test Connection, and Connected Repositories CRUD.
- [Admin role tokens](./features/admin-tokens.md) covers `/admin` role overview cards, token creation, one-time reveal, scope editing, two-step rotation/revocation, activation toggles, and self-lockout rules.
- [Get Started checklist](./features/get-started.md) covers the five-step onboarding checklist tab.
- [Worker device approval](./features/device-approval.md) covers `/device` (alias `/setup/worker`) RFC 8628 approvals and version-skew warnings.
- [Full statechart](./features/statechart.md) covers `/statechart` (28 nodes, 14 statuses, 57/179 default edges), event family filters, inspector, directory table, and `?status=` deep-links.
- [Coordination](./features/coordination.md) covers the `Coordination` tab, boot report buckets, role inbox, and lane event tail.
- [MCP agent lifecycle](./features/mcp-agent-lifecycle.md) covers Bearer-token actor creation, `/mcp` Streamable HTTP handshake across all 26 tools, task claim, checkpoints, review submission, and actor separation enforcement.
- [Worker and reviewer daemons](./features/worker-reviewer-daemons.md) covers `/ws/projects/:projectId/worker` registration, `builder`/`reviewer`/`pm` roles, runtimes (`agy|claude|codex|grok|acp|custom`), `list_review_tasks`, `review_leases`, `ACTOR_SEPARATION_VIOLATION`, and Telemetry UI presence.
