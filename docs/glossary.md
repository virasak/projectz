# Glossary of terms

Shared vocabulary for human operators and autonomous coding agents using Agent PM Control Plane.

Each entry states what the term means in the system and, where relevant, the exact rule a human or coding agent must follow.

## Core planning terms

- **Project (`projects`).** Top-level logical workspace identified by a ULID (`id`) and a short uppercase `key` such as `CORE`. A single project links repositories via `ProjectRepository` (`project_repositories`) and configures its VCS provider credentials via `ProjectVcsIntegration` (`project_vcs_integrations`).
- **Work item (`work_items`).** The unit of tracked work replacing a GitHub Issue or Project item. Every work item belongs to one project and carries a specification (`specMarkdown`), `acceptanceCriteria`, status, priority, optional `lane`, `isBrief` flag, dependency edges, and a budget.
- **Item key (`itemKey`).** Monotonic human-readable identifier formatted as `<PROJECT_KEY>-<N>`, such as `CORE-1` or `CORE-142`. Coding agents should include `Work-Item: <ITEM_KEY>` in PR or MR descriptions or use a `work/<ITEM_KEY>-*` branch name so VCS webhooks link pull and merge requests automatically.
- **Work item type (`WorkItemType`).** One of `epic`, `feature`, `bug`, `chore`, or `spike`. Only `epic` decomposition via `create_subtask` creates child items linked through `parentId`.
- **Lane (`lane`) and Brief (`isBrief`).** Optional execution lane tag (for example `ui`, `auth`, or `mcp`) used to filter ready queues, boot reports, and WebSocket streams. Marking `isBrief: true` flags a lightweight single-PR specification.
- **Priority (`priority`).** Integer from `0` to `4` where `0` is `P0` Critical, `1` is `P1` High, `2` is `P2` Normal (default), `3` is `P3` Low, and `4` is `P4` Backlog. Lower numbers sort first in `list_ready_tasks`.
- **Ready queue (`list_ready_tasks`).** Query returning unblocked, unleased work items in `ready` or `changes_requested` status sorted by `priority ASC, created_at ASC`. Coding agents pull work from this queue instead of polling external VCS issues.
- **Board / List views (`?view=list`).** The Execution Board supports a Kanban **Board** view (seven grouped status columns in a single full-width desktop row with mobile scroll-snap, a Column Jump Strip, and transition-driven drag-and-drop backed by `getWorkItemCapabilities` and `getAllowedUpdateStatuses`) and a sortable 8-column **List** view (`?project=<KEY>&tab=board&view=list`), paired with a **Status filter** (`All statuses`, `Open only`, and all 13 lifecycle statuses), lane filter, and instant search (`Filter by key, title, agent, lane, or label…`).
- **Work item capabilities (`getWorkItemCapabilities`).** Single source of truth in `src/domain/state-machine.ts` returning enabled/disabled state-machine events, allowed non-self `statusTargets` (`UPDATE_STATUS`), and lifecycle flags (`hasActiveLease`, `isAwaitingExternal`, `isTerminal`, `needsHumanAttention`). Web UI controls and drag-and-drop render from these capabilities instead of branching on status strings. Moving `specifying` to `ready` (or creating an item directly as `ready`) requires non-empty `specMarkdown` and `acceptanceCriteria`.
- **Get Started view (`/?project=<KEY>&tab=get-started`).** Persistent sidebar onboarding checklist with a live completion badge (`0/5`–`5/5`) computed from existing `workspaceMachine` state (project created, repository linked, VCS integration enabled, agent daemon connected, first work item created). Auto-opens after creating a new project via **+ New Project**; on mobile viewports it is reached via the sidebar drawer while `MobileBottomNav` stays at 5 core tabs.
- **Collapsible sidebar & mobile PWA (`ProjectSidebar`, `MobileBottomNav`).** Desktop navigation lives in a collapsible left sidebar with a footer holding account identity, connected-worker badge, **Admin**, **Manual** (`/manual/`), and theme toggle. Portrait mobile viewports render a fixed bottom navigation bar, swipe-to-dismiss sidebar drawer, offline indicator, and bottom-sheet dialogs backed by `web/public/manifest.webmanifest` and `web/public/sw.js` (`agent-pm-shell-v4`).
- **Ticket permalink (`/tickets/:idOrKey`).** Dedicated SPA route rendering a full-page detail view for a single work item (including inline `Edit Content`, `Statechart Inspector`, grouped review verdicts, R2 media pairs, and a one-click `Copy Link` button).

## Work item lifecycle states (`WorkItemStatus`)

Transitions are enforced deterministically inside `ProjectCoordinatorDO`.

| Status | Meaning for humans | Rule for coding agents |
| :--- | :--- | :--- |
| `backlog` | Planned item not yet scheduled for pickup | Do not claim until moved to `ready` |
| `specifying` | Spec and acceptance criteria are being written (between `backlog` and `ready`); internally modeled as compound `specifying.{unclaimed,claimed}` | Do not claim; not listed in `list_ready_tasks`; move to `ready` once specified |
| `blocked` | Waiting on at least one unfinished dependency or external blocker | Do not claim; wait for upstream items to reach `done` |
| `ready` | All blockers are `done` and the item is eligible for work | Claim atomically via `claim_task` |
| `leased` | Atomically assigned to one actor with an active TTL and fencing token | Renew lease or call `save_checkpoint` to enter `in_progress` |
| `in_progress` | Active work is underway with at least one checkpoint saved | Save checkpoints with `nextStep`, pause with `pause_for_external`, or submit via `submit_for_review` |
| `awaiting_external` | Paused while waiting for an external CI pipeline, deploy, or webhook | Release lease cleanly via `pause_for_external`; resumes to `ready` when external check finishes |
| `in_review` | Submitted with verification evidence and awaiting reviewer or CI; internally modeled as compound `review.in_review.{unclaimed,claimed}` | Non-human reviewers claim a review lease (`claim_review`) and pass `reviewLeaseId` to `submit_review_verdict`, `record_review_finding`, or `request_human_approval`; humans may act without a lease |
| `changes_requested` | Reviewer, CI check, or rejected approval gate requested fixes | Eligible for re-claim via `claim_task`; increments `fixRoundsUsed` |
| `awaiting_human_approval` | Paused for human decision on a trust boundary or manual gate | Release or wait; only `human` actors can approve or reject |
| `done` | Linked PR or MR merged on the VCS provider; downstream DAG items unlocked | Terminal state; never re-claim |
| `quarantined` | Halted after breaching attempts, fix rounds, turns, or USD caps | Unclaimable by agents until a human calls `reset-quarantine` |
| `canceled` | Permanently withdrawn from execution | Terminal state; never claim |

## Concurrency, leasing, and durability

- **`ProjectCoordinatorDO`.** SQLite-backed Cloudflare Durable Object instantiated once per `projectId`. It is the single-writer authority for claims, fencing tokens, dependency cycle checks, alarm expiry, and WebSocket broadcasts, and it serializes mirror writes to D1.
- **Atomic lease.** Exclusive time-bounded claim granted by `claim_task`. Defaults to `900` seconds (15 minutes) and clamps requested `ttlSeconds` between `30` and `3600` seconds. Only one actor can hold an unexpired lease on a work item at a time.
- **Lease renewal (`renew_lease`).** Extends an active lease TTL up to `3600` seconds using the holder's current `fencingToken`. Long-running agents should renew before expiry to avoid losing ownership.
- **Fencing token (`activeFencingToken`).** Monotonically increasing integer incremented on every `claim_task`. Every `renew_lease`, `save_checkpoint`, `pause_for_external`, `submit_for_review`, `request_human_approval`, and `declare_blocker` call must pass the matching token, or the coordinator rejects the write with `409 STALE_FENCING_TOKEN`.
- **External wait (`awaiting_external` / `externalWait`).** Structured pause state created by `pause_for_external` storing `externalRef`, `checkCommand`, `remainingWork`, and `gitHeadSha`. Releases the active lease without incrementing `attemptsUsed` until a webhook or `resume-external` returns the item to `ready`.
- **Structured checkpoint (`agent_checkpoints`).** Durable handoff snapshot storing `summary`, `decisions`, `filesTouched`, `gitBranch`, `gitHeadSha`, and `nextStep` (plus optional `turnsUsedDelta` and `costUsdDelta` for manual MCP sessions, while daemons capture usage automatically on run exit). Replaces ad-hoc `MEMORY.md` files and flat comment threads so a new agent can resume after a crash or lease expiry.
- **Usage event (`agent_usage_events`).** Idempotent run-level spend and token record keyed by `(work_item_id, run_id)` capturing turns, input/output/cached tokens, USD delta, and `costSource` (`reported | estimated | unpriced`) across builder and reviewer daemons. Feeds the same work-item `turnsUsed` and `costUsdUsed` counters enforced by combined budget quarantine.
- **DO alarm expiry recovery.** Background Durable Object `alarm()` scheduled for the earliest active `leaseExpiresAt`. When a lease expires, the coordinator increments `attemptsUsed` and moves the item back to `ready` while keeping all checkpoints, or moves it to `quarantined` if `attemptsUsed >= maxAttempts`.

## Dependency graph (DAG)

- **Blocking edge (`work_item_dependencies`).** Directed edge from `blockerId` to `blockedId`. The `blockedId` item cannot enter `ready` until `blockerId` reaches `done`.
- **Cycle detection.** Server-side DFS reachability check executed inside `ProjectCoordinatorDO` before adding any edge. Self-links and cycles fail with `409 CYCLE_DETECTED`.
- **Critical path.** Longest chain of unresolved or structural dependency edges computed by `computeDagMetrics` and highlighted in the Dependency DAG view.
- **Unlock impact.** Count of downstream work items reachable from a node in the DAG, shown as `Unlocks N` badges to help operators prioritize high-leverage blockers.
- **Post-merge unlocking (`markMergedAndUnlock`).** Automatic transition triggered when a linked PR or MR merges on the configured VCS provider. Marks the item `done` and promotes any `blocked` child whose remaining blockers are all `done` into `ready`.

## Guardrails, verification, and human-in-the-loop (HITL)

- **Work item budget (`WorkItemBudget`).** Four hard limits per item defaulting to `maxAttempts: 3`, `maxFixRounds: 3`, `maxAgentTurns: 100`, and `maxCostUsd: 5.0`.
- **Quarantine (`quarantined`).** Automatic safety lock triggered when `attemptsUsed >= maxAttempts`, `fixRoundsUsed >= maxFixRounds`, `turnsUsed > maxAgentTurns`, or `costUsdUsed > maxCostUsd`. Agents receive `409 CONFLICT` if they try to claim a quarantined item.
- **Quarantine budget reset (`reset-quarantine`).** Human-only recovery action (`role === "human"`) that clears or raises budget caps and returns a quarantined item to `ready`.
- **Trust-boundary globs (`trustBoundaryGlobs`).** Per-project glob patterns such as `src/auth/**` or `migrations/**`. When `submit_for_review` sees touched files matching any glob, it creates a mandatory `trust_boundary` approval gate and routes the item to `awaiting_human_approval`.
- **Verification packet (`VerificationPacket`).** Structured JSON evidence uploaded immutably to R2 under `artifacts/<workItemId>/verification-<ulid>.json`. Captures `summary`, `testsRun` commands and pass/fail status, `filesChanged`, `diffSummary`, and R2 artifact keys.
- **Approval gate (`approval_gates`).** Explicit human checkpoint typed as `trust_boundary`, `budget_override`, `production_action`, or `pr_merge`. Pending gates block safe auto-merge until a human records `approved` or `rejected` in the Approval Inbox or via API.
- **Review finding (`review_findings`).** Structured code-review note carrying `verdict` (`approved`, `changes_requested`, `comment`), `severity` (`info`, `warning`, `error`, `critical`), optional `filePath`, `lineNumber` (`path:line`), `ruleName`, `verdictId`, and `body`.
- **Review verdict (`review_verdicts` / `submit_review_verdict`).** SHA-bound post-submit review outcome (`pass`, `block`, `error`) scoped by `focus` (for example `code` or `security`), `isAdvisory` flag, `reviewedSha`, `baseSha`, `frozenDefaultSha`, optional `provider`/`model`, and batch `findings`. Required `block` verdicts transition the item to `changes_requested` and deduplicate `fixRoundsUsed` per `(workItemId, reviewedSha)`.
- **Review lease (`review_leases`).** Exclusive time-bounded lease stored in `ProjectCoordinatorDO` SQLite and mirrored to D1 (`migrations/0010_review_leases.sql`) keyed by `(workItemId, focus, reviewedSha)` and managed via REST (`claim-review`, `renew-review`, `release-review`) or MCP (`claim_review`, `renew_review`, `release_review`). Transitions emit `review_lease_claimed`, `review_lease_renewed`, `review_lease_released`, and `review_lease_expired` board events, and drive the compound `review.in_review.{unclaimed,claimed}` XState substates. Non-human actors must hold an active `reviewLeaseId` to mutate `in_review` work items via `submit_review_verdict`, `record_review_finding`, or `request_human_approval` (human actors may bypass without a lease).
- **Actor separation.** Security invariant preventing a non-human actor from claiming a review (`claim-review`) or submitting a finding/verdict (`submit_review_verdict`, `record_review_finding`) on a work item it built (`actorId === lastBuilderActorId` or `activeLeaseActorId`), enforced with `403 ACTOR_SEPARATION_VIOLATION`.
- **Untrusted data fencing (`fenceUntrustedGitHubText`).** Escapes closing markers and wraps externally sourced VCS PR/MR comments and review text in `<untrusted_github_data>` delimiters inside `get_task_context` to reduce prompt injection risk.
- **Work item media (`work_item_media` / `/media/*`).** Permanent synthetic screenshots (single or `before`/`after` pairs) uploaded via `POST /api/v1/work-items/:id/media` and served publicly at `GET /media/*` for PR/MR Markdown embeds and ticket inspection.

## Actors, roles, authentication, and scopes

- **Actor (`actors`) and role token admin (`/admin`).** Authenticated principal in the control plane with a unique `id`, `displayName`, `role`, SHA-256 `token_hash` (for Bearer tokens), `tokenPrefix` (`token_prefix`), `tokenRotatedAt` (`token_rotated_at`), `updatedAt` (`updated_at`), `scopes`, and `isActive` flag. Admins with `actors:write` manage actors visually at `/admin` (`Admin — Role Token Management`) or via `PATCH /api/v1/actors/:actorId`, `POST /api/v1/actors/:actorId/rotate-token`, and `POST /api/v1/actors/:actorId/revoke-token` (with self-lockout and self-revocation protection).

| Role (`ActorRole`) | Intended principal | Typical permissions |
| :--- | :--- | :--- |
| `human` | Engineer or operator using the Web UI or CLI | Full read/write plus gate approvals and quarantine resets |
| `builder_agent` | Coding agent claiming and implementing tasks | `tasks:read`, `tasks:claim`, `tasks:write`, `approvals:request` |
| `reviewer_agent` | Independent review agent inspecting PRs | `tasks:read`, `reviews:write` |
| `triage_agent` | Planning or decomposition agent splitting epics | `tasks:read`, `tasks:create` |
| `system` | Internal automation (`<provider>-webhook`, `<provider>-ci`, `<provider>-reviewer`, workflows) | Webhook reconciliation and internal transitions |

- **Authentication sources (`authSource`).** Requests resolve through `bearer` (`Authorization: Bearer <token>` hashed with SHA-256 and checked via `timingSafeEqualHex`), `cf_access` (`Cf-Access-Jwt-Assertion` header or `CF_Authorization` cookie verified against Cloudflare Access JWKS, with same-origin `Origin` CSRF enforcement on mutating HTTP requests and WebSocket upgrades), or `dev_bypass` (active only when `DEV_BYPASS_AUTH=true`).
- **Token scopes.** Fine-grained capabilities checked on REST and MCP endpoints: `projects:read`, `projects:write`, `actors:read`, `actors:write`, `tasks:read`, `tasks:create`, `tasks:write`, `tasks:claim`, `reviews:write`, `approvals:request`, `approvals:decide`, and `artifacts:read`, plus wildcard scopes `*`, `projects:*`, `actors:*`, `tasks:*`, `reviews:*`, `approvals:*`, and `artifacts:*`.

## VCS, worker daemon, and MCP protocol terms

- **Remote MCP server (`/mcp`).** Stateless Streamable HTTP Model Context Protocol handler built with `createMcpHandler` exposing 24 tools (`list_ready_tasks`, `search_work_items`, `get_task_context`, `create_work_item`, `update_work_item`, `claim_task`, `renew_lease`, `save_checkpoint`, `pause_for_external`, `submit_for_review`, `record_review_finding`, `submit_review_verdict`, `request_human_approval`, `create_subtask`, `get_boot_report`, `poll_lane_events`, `send_role_message`, `ack_role_message`, `list_connected_workers`, `list_worker_logs`, `list_review_tasks`, `claim_review`, `renew_review`, and `release_review`).
- **Worker logs (`worker_logs` / `list_worker_logs`).** Batched daemon logs, stdout/stderr agent output, and lifecycle events (`kind: "event" | "log"`, `level: "info" | "warn" | "error"`, `stream: "daemon" | "stdout" | "stderr"`) streamed over `/ws/projects/:projectId/worker`, stored in `ProjectCoordinatorDO` SQLite (retaining up to 500 entries per client and 5,000 per project), broadcast live to the **Telemetry** tab (`WorkerLogsPanel`), and queried via `GET /api/v1/projects/:projectId/worker-logs` or `list_worker_logs`.
- **Worker dispatch pause (`worker_dispatch_state` / `workers/pause`, `workers/resume`).** Per-project dispatch halt stored in `ProjectCoordinatorDO` SQLite and toggled via `POST /api/v1/projects/:projectId/workers/pause` (optional `{ reason }`) and `POST /api/v1/projects/:projectId/workers/resume` (both requiring `projects:write`). While paused, new task and review claims return `409 CONFLICT` while in-flight jobs finish draining, legacy CLIs receive empty `ready_snapshot` / `review_snapshot` pushes on pause and refreshed snapshots on resume without requiring a CLI upgrade, connected workers continue reporting truthful `idle`/`busy` status, and state or reason changes emit `worker_dispatch_updated` (`workers:paused` / `workers:resumed`) to refresh connected UI clients.
- **Worker device authorization (`worker_device_enrollments` / `/device`).** RFC 8628-style device enrollment paired with Ed25519 proof-of-possession signatures (`migrations/0006_worker_device_auth.sql`, `src/auth/device-auth.ts`, `src/domain/device-auth.ts`). `projectz-worker setup` and `projectz-reviewer setup` generate a local Ed25519 keypair, display a verification link and terminal QR code (`/device?code=XXXX-XXXX`), and poll `POST /api/v1/device-auth/token` until a human admin approves or denies the request in `/device`.
- **Context packing (`get_task_context`).** Builds a compact agent context bundle capped at `10,000` characters (~`2,500` tokens) containing spec, acceptance criteria, latest 3 checkpoints, dependency summaries, PR status, `lastReviewedSha`, `openBlockers`, `media`, and R2 URIs.
- **Worker, reviewer, PM, and onboarding CLIs (`projectz-worker`, `projectz-reviewer`, `projectz-pm`, `projectz-onboard`).** Installed via the GitHub Releases installer (`scripts/install.sh`) or built locally from `worker-client/`. `projectz-worker`, `projectz-reviewer`, and `projectz-pm` support `setup` (Ed25519 device authorization with QR approval), connect to `GET /ws/projects/:projectId/worker`, register presence in `ProjectCoordinatorDO`'s `worker_clients` table (`builder`, `reviewer`, or `pm` role), stream `worker_logs`, receive instant push events (`ticket_ready`, `review_ready`, `backlog_ready`), manage task/review/`specifying` leases, and spawn headless coding agents (`agy`, `claude`, `codex`, `custom`) inside isolated git worktrees using role-specific MCP server names (`--mcp-server` defaulting to `projectz-builder` / `projectz-reviewer` / `projectz-triage`). Before spawning a child agent, `buildChildAgentEnv` enforces least-privilege role token separation by scrubbing `PM_ADMIN_TOKEN`, `PROJECTZ_ADMIN_TOKEN`, `PROJECTZ_TRIAGE_TOKEN`, cross-role `PROJECTZ_BUILDER_TOKEN`/`PROJECTZ_REVIEWER_TOKEN`, and `PROJECTZ_TOKEN` on reviewer runs (keeping the active role's token only when `runtime === "codex"` for Codex MCP `bearer_token_env_var` auth). `projectz-onboard` links all five portable `projectz-*` skills, configures separate per-role MCP server entries (`projectz-triage`, `projectz-builder`, `projectz-reviewer`), and runs live multi-role `/mcp` smoke tests (`smoke-mcp`).
- **Role bus & event log (`role_messages`, `role_cursors`, `project_events`).** Coordination primitives for PM and TL lanes exposed via `get_boot_report`, `poll_lane_events`, `send_role_message`, and `ack_role_message`, returning compact `EVENTS.md`-style `eventLines`.
- **Project repository (`ProjectRepository` / `project_repositories`).** Connected repository registered under a project with `provider`, `owner`, `repo`, `defaultBranch`, `installationId`, and `autoMergeEnabled`.
- **Project VCS integration (`ProjectVcsIntegration` / `project_vcs_integrations`).** Per-project VCS configuration selecting `provider` (`none`, `github`, `gitlab`, `gitea`, or `forgejo`), `enabled` flag, non-secret `config_json`, and AES-256-GCM encrypted `secrets_json` (protected by `SETTINGS_ENCRYPTION_KEY`), paired with a project-scoped webhook URL (`/webhooks/projects/:projectId/:provider`).
- **Pull request link (`pull_request_links`).** Bridges a work item to a GitHub, Gitea, or Forgejo PR (`PR #N`) or GitLab MR (`MR !N`) by `(repoId, prNumber)` alongside `branchName`, `headSha`, `prState`, `ciStatus`, and `verificationR2Key`.
- **Webhook delivery deduplication (`vcs_webhook_deliveries`).** Records each delivery ID keyed by `(project_id, provider, delivery_id)` using `INSERT OR IGNORE` after per-project signature verification on `POST /webhooks/projects/:projectId/:provider` so duplicate webhook deliveries return `200` without spawning duplicate workflows.
- **`PrReconciliationWorkflow`.** Durable Cloudflare Workflow consumed from `VCS_EVENTS_QUEUE` that reconciles pull request, merge request, CI check/pipeline, review, and comment events across supported VCS providers.
- **Safe auto-merge.** Optional per-repository setting (`autoMergeEnabled`) that enables provider-side auto-merge only when `ciStatus === "success"`, the item is `in_review`, and zero `approval_gates` remain `pending`. Never bypasses repository branch protection.

## Domain error codes and agent recovery

| Error code (`DomainErrorCode`) | HTTP status | Meaning | Recommended agent action |
| :--- | :--- | :--- | :--- |
| `BAD_REQUEST` | `400` | Input payload failed Zod schema or key validation | Fix arguments against tool schema and retry |
| `UNAUTHORIZED` | `401` | Missing, expired, or invalid Bearer or Access credential | Abort run and alert operator to refresh token |
| `FORBIDDEN` | `403` | Actor lacks the required scope or attempted a human-only action | Stop calling that tool; switch to an authorized role |
| `ACTOR_SEPARATION_VIOLATION` | `403` | Non-human actor tried to review a task it built | Hand off review to a separate `reviewer_agent` token |
| `NOT_FOUND` | `404` | Referenced project, work item, gate, or R2 object does not exist | Re-query `list_ready_tasks` to refresh IDs |
| `CONFLICT` | `409` | Task already leased, quarantined, or not in a claimable state | Pick a different item from `list_ready_tasks` |
| `STALE_FENCING_TOKEN` | `409` | Supplied `fencingToken` no longer matches active lease | Stop writing immediately; lease moved to another owner |
| `CYCLE_DETECTED` | `409` | Proposed dependency edge is a self-loop or introduces a cycle | Remove the cyclic `blockedBy` edge before creating subtasks |
| `BUDGET_EXCEEDED` | `409` | Operation breached configured attempt, turn, fix-round, or USD limits | Stop and escalate to human triage (`quarantined`) |
| `INVALID_TRANSITION` | `409` | Requested state change is disallowed by the state machine | Fetch `get_task_context` and align with current `status` |
| `PAYLOAD_TOO_LARGE` | `413` | Uploaded media payload exceeds the 5 MiB limit | Resize or compress the media asset below 5 MiB and retry |
