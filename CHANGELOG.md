# Changelog

All notable changes to Agent PM Control Plane (`projectz`) are recorded here. Release tags use semantic versioning and trigger both the Worker production deployment workflow and the CLI release workflow (`projectz-builder`, `projectz-reviewer`, `projectz-pm`, `projectz-onboard`, and portable skills).

## v0.19.0 (2027-01-02)

Minor release renaming the `pm` worker role to `triage` and adding the unified `projectz-worker` supervisor CLI (1,144/1,144 tests across 68 suites, 14 lifecycle states, 15 D1 migrations, 22 D1 tables, 12 DO SQLite tables, 91 REST routes, 26 MCP tools).

### Added

- **`projectz-worker` supervisor (`#208`).** Standalone `worker-cli.js` supervisor (`worker-client/src/supervisor.ts`) with role selection, pre-flight actor separation, env scrubbing, line-prefixed stdio, backoff restarts, graceful shutdown, and config inspection.

### Changed

- **`pm` worker role renamed to `triage` (`#208`).** Unifies the worker role enum, D1/DO schemas, daemon config, Web UI labels, packaging scripts, and docs on `triage`; the former PM CLI binary is now `projectz-triage`. The `projectz-pm` skill name and product identifiers are unchanged.

### Upgrade Notes

- Apply D1 migration `0015_triage_worker_role.sql` (automated by the `v*` release workflow); it rewrites worker role values to `triage` (15 D1 migrations, 22 D1 tables, 12 DO SQLite tables).
- Re-enroll or update scripts that reference the old PM binary or `npm run pm` to use `projectz-triage`.
- Run `npm run prepare` to refresh synced skills.
- No UI screenshot PNGs under `docs/manual/assets/` or `docs/slides/assets/` were recaptured during this release cut.

## v0.18.0 (2027-01-02)

Minor release adding a command-level lease release endpoint, paginated GitLab merge request note lookup, and Approval Inbox and worker-client reliability fixes (1,118/1,118 tests across 66 suites, 14 lifecycle states, 14 D1 migrations, 22 D1 tables, 12 DO SQLite tables, 91 REST routes, 26 MCP tools).

### Added

- **`POST /api/v1/work-items/:id/release` and `release_lease` command (`#204`, PROJZ-124).** Lets the active lease holder (`tasks:claim` scope, fencing token required) return a `leased` item to `ready` via the new `RELEASE_LEASE` state-machine event and `ProjectCoordinatorDO.releaseLease`, so stopping builders no longer strand a lease.

### Fixed

- **Release builder lease when stopping during claim (`#204`, PROJZ-124).** `worker-client` now releases the lease if it is stopped mid-claim.
- **Start builder worktrees from an up-to-date base or ticket branch (`#201`, PROJZ-123).**
- **Retry agent usage reports after transient failures (`#202`, PROJZ-126).**
- **Paginate GitLab merge request note lookup (`#200`).**
- **Keep Approval Inbox reading pane in step with the visible page (`#203`, PROJZ-125)** and **load Approval Inbox details only for the selected item (`#205`, PROJZ-128).**

### Docs

- Maintained the `verify-projectz` skill and synced manual docs (`#199`).

### Upgrade Notes

- No new D1 or `ProjectCoordinatorDO` migrations since `v0.17.0` (14 D1 migrations, 22 D1 tables, 12 DO SQLite tables).
- Run `npm run prepare` to refresh synced skills.
- No UI screenshot PNGs under `docs/manual/assets/` or `docs/slides/assets/` were recaptured during this release cut.

## v0.17.0 (2027-01-02)

Minor release adding Web UI PR merging, work-item ordering by priority and update time, a screenshot lightbox dialog, reference image uploads when creating work items, and pagination across Board, DAG, Telemetry, and Inbox (1,073/1,073 tests across 66 suites, 14 lifecycle states, 14 D1 migrations, 22 D1 tables, 12 DO SQLite tables, 90 REST routes, 26 MCP tools).

### Added

- **Merge PR from Web UI (`#193`, PROJZ-118).** Adds `POST /api/v1/work-items/:id/merge-pr` backed by `src/domain/merge.ts`, VCS error sanitization (`sanitizeVcsErrorMessage` in `src/lib/errors.ts`), and the `TicketMergePrSection` / `MergePrConfirmDialog` Web UI components on ticket detail pages.
- **Work-item ordering by priority and update time (`#194`, PROJZ-119).** Adds server- and client-side ordering support across work-item listings (`src/services/work-items.ts`, `web/src/lib/boardItems.ts`, `web/src/views/BoardView.tsx`).
- **Screenshot lightbox viewer (`#195`, PROJZ-120).** Adds `MediaLightboxDialog` and `mediaViewer.ts` so attached screenshots on tickets can be viewed full-size (`web/src/components/ticket/MediaLightboxDialog.tsx`, `web/src/components/ticket/TicketMediaSection.tsx`).
- **Reference images when creating work items (`#196`, PROJZ-121).** Adds `WorkItemImagePicker` to `NewWorkItemDialog` and `QuickWorkItemDialog`, extends `src/services/artifacts.ts`, and updates `skills/projectz-builder/SKILL.md`, `skills/projectz-pm/SKILL.md`, `skills/projectz-review-gate/SKILL.md`, and `worker-client/src/prompts.ts`.
- **Pagination across Board, DAG, Telemetry, and Inbox (`#197`, PROJZ-122).** Adds `PaginationBar`, `web/src/lib/pagination.ts`, and `web/src/lib/inboxItems.ts` to paginate work items across `BoardView`, `DagView`, `TelemetryView`, and `InboxView`.

### Upgrade Notes

- No new D1 or `ProjectCoordinatorDO` migrations since `v0.16.0` (remains at 14 D1 migrations, 22 D1 tables, and 12 DO SQLite tables).
- No UI screenshot PNGs under `docs/manual/assets/` or `docs/slides/assets/` were recaptured during this release cut.

## v0.16.0 (2027-01-02)

Minor release adding command-level backlog lease endpoints for `projectz-pm`, improving ACP runtime resilience and usage accounting, enabling `fetch_redirect_error` for VCS fetch calls, and fixing Approval Inbox and Settings state bugs (995/995 tests across 58 suites, 14 lifecycle states, 14 D1 migrations, 22 D1 tables, 12 DO SQLite tables, 89 REST routes, 26 MCP tools).

### Added

- **Command-level backlog lease endpoints for `projectz-pm` (`#188`).** Adds `POST /api/v1/work-items/:id/claim-backlog`, `POST /api/v1/work-items/:id/renew-backlog`, and `POST /api/v1/work-items/:id/release-backlog` (`tasks:write` scope) backed by `ProjectCoordinatorDO` (`claimBacklog`, `renewBacklog`, `releaseBacklog`) and shared Zod schemas (`ClaimBacklog*`, `RenewBacklog*`, `ReleaseBacklog*`) in `src/domain/worker-protocol.ts`, updating `worker-client/src/api-client.ts` to use them.

### Changed

- **Removed `leaseTtlSeconds` from `PATCH /api/v1/work-items/:id` and `update_work_item` (`#188`).** Backlog lease TTLs are now managed strictly through the dedicated backlog lease endpoints instead of generic work-item updates (`src/domain/schemas.ts`, `src/domain/commands.ts`, `src/mcp/server.ts`, `src/api/routes.ts`).

### Fixed

- **Guard `FORCE_STOP` during usage reporting and wire `REPORT_USAGE` (`#191`, PROJZ-103).** Updates `worker-client/src/machines/workerJobMachine.ts` and `worker-client/src/runner.ts` so `FORCE_STOP` is properly guarded while usage reporting runs and `REPORT_USAGE` events are wired through the job machine.
- **Reset `VcsSyncHealthSection` reconcile state on project switch (`#189`, PROJZ-106).** Clears stale reconcile results and prevents out-of-order responses from leaking across projects in `web/src/components/settings/VcsSyncHealthSection.tsx`.
- **Use `applyFinalSummary` for ACP `promptResult` usage (`#190`, PROJZ-100).** Avoids double-counting ACP token usage and cost totals in `worker-client/src/agents/acp.ts`.
- **Tolerate ACP `session/set_model` method-not-found (`#148`, PROJZ-85).** Logs a non-fatal warning and continues with the server/default model when an ACP server does not implement `session/set_model`, and defaults ACP command construction to `opencode acp`.
- **Enable `fetch_redirect_error` compatibility flag (`#187`).** Adds `fetch_redirect_error` in `wrangler.jsonc` for VCS fetch calls.
- **Show spec-approval detail errors in Approval Inbox (`#186`, PROJZ-108).** Surfaces failed ticket-detail loads on spec-approval cards, hides **Approve spec** until blockers are known, and guards `requestSpecChanges` and `approveSpec` with `canDecideSpecs` in `web/src/views/InboxView.tsx`.

### Upgrade Notes

- No new D1 or `ProjectCoordinatorDO` migrations since `v0.15.1` (remains at 14 D1 migrations, 22 D1 tables, and 12 DO SQLite tables).
- No UI screenshot PNGs under `docs/manual/assets/` or `docs/slides/assets/` were recaptured during this release cut.

## v0.15.1 (2027-01-01)

Patch release deduplicating VCS reconciliation side effects, displaying the control-plane app version in the sidebar footer, and cleaning up Board drag-and-drop and worker-client edge cases (981/981 tests across 58 suites, 14 lifecycle states, 14 D1 migrations, 22 D1 tables, 12 DO SQLite tables, 86 REST routes, 26 MCP tools).

### Added

- **Sidebar footer app version (`#183`).** Displays the current control-plane release version in `AppSidebarFooter` (`web/src/components/app/AppSidebarFooter.tsx`, `web/src/App.tsx`).

### Fixed

- **VCS reconciliation effect deduplication (`#184`).** Adds `migrations/0014_vcs_reconcile_effects.sql` (`vcs_reconcile_effects` table; 14 D1 migrations, 22 D1 tables) and updates `src/workflows/reconcile.ts` so webhook reconciliation events are deduplicated and VCS side effects run best-effort without failing state convergence.
- **BoardView unmount timer cleanup (`#176`).** Clears pending `suppressClick` timeouts when `BoardView` unmounts (`web/src/views/BoardView.tsx`).
- **Worker-client JSON parsing and stop_job cleanup (`#174`).** Reuses `parseJsonWithSchema` across `worker-client/src/*` and drops redundant `stop_job` checks.

### Upgrade Notes

- Apply D1 migration `0014_vcs_reconcile_effects.sql` (automated by the `v*` release workflow). It adds the `vcs_reconcile_effects` table (`(project_id, provider, effect_key)` primary key), bringing D1 to 22 tables across 14 migrations (`ProjectCoordinatorDO` SQLite remains at 12 tables).

## v0.15.0 (2027-01-01)

Minor release adding automatic backend PR merging after a clean review pass and green CI, manual `workflow_dispatch` preview deployments, Markdown rendering in the Approval Inbox detail pane, and sticky collapsed desktop sidebar layout fixes (969/969 tests across 58 suites, 14 lifecycle states, 13 D1 migrations, 21 D1 tables, 12 DO SQLite tables, 86 REST routes, 26 MCP tools).

### Added

- **Backend PR merge after review pass and green CI (`#181`).** Adds `mergePullRequest` across the GitHub, GitLab, and Gitea/Forgejo VCS clients (`src/vcs/providers/*/client.ts`) and triggers backend PR merge via the `in_review.unclaimed` XState entry effect and `ReconcileWorkflow` (`src/workflows/reconcile.ts`, `src/do/ProjectCoordinatorDO.ts`, `src/do/reviews.ts`, `src/do/approval-gates.ts`, `src/domain/commands.ts`, `src/do/commands.ts`) once required reviews pass and CI checks are green.

### Changed

- **Manual preview deployment workflow (`#180`).** Moves preview Worker deployment out of `ci.yml` into `.github/workflows/preview.yml` triggered manually via `workflow_dispatch`.

### Fixed

- **Markdown rendering in Approval Inbox (`#178`).** Renders Markdown in the Approval Inbox detail pane (`InboxView`, `MarkdownView`).
- **Sticky collapsed desktop sidebar (`#177`).** Uses `overflow-x-clip` in `ProjectSidebar` so the collapsed desktop sidebar icon rail stays sticky while scrolling.

### Upgrade notes

- No new D1 or `ProjectCoordinatorDO` migrations since `v0.14.0` (remains at 13 D1 migrations, 21 D1 tables, and 12 DO SQLite tables).
- No UI screenshot PNGs under `docs/manual/assets/` or `docs/slides/assets/` were recaptured during this release cut.

## v0.14.0 (2026-12-31)

Minor release introducing the redesigned email-style Approval Inbox, collapsed desktop sidebar icon rail, optional reason dialog for direct status changes, `d1_sync_outbox_dead_letter` isolation, atomic CI review-finding inserts, and timeout/security hardening across the Worker, Web SPA, and `worker-client` daemons (965/965 tests across 58 suites, 14 lifecycle states, 13 D1 migrations, 21 D1 tables, 12 DO SQLite tables, 86 REST routes, 26 MCP tools).

### Changed

- **Email-layout Approval Inbox (`#159`, PROJZ-113).** Refreshes `InboxView` into a split-pane email-style approval inbox for reviewing pending human gates and spec approvals.
- **Desktop icon rail for collapsed sidebar (`#160`, PROJZ-114).** Keeps a compact icon rail visible when the desktop sidebar is collapsed (`ProjectSidebar`, `AppSidebarFooter`, `AppHeader`).
- **Optional reason prompt on direct status moves (`#162`, PROJZ-115).** Adds `StatusMoveDialog` to collect an optional reason before executing a direct status change from the board or ticket detail views.
- **Shared Web and VCS helpers (`#164`, PROJZ-109; `#173`, PROJZ-96).** Shares `isAbortError` and `formatTimestamp` across Web UI views/components and switches `src/vcs/settings.ts` to the shared `parseJsonWithSchema` validator.

### Fixed

- **DO outbox dead-letter isolation (`#166`).** Adds the `d1_sync_outbox_dead_letter` SQLite table in `ProjectCoordinatorDO` (12 DO SQLite tables total) so malformed `d1_sync_outbox` rows are quarantined instead of starving alarms.
- **Atomic CI review findings on webhook transitions (`#168`).** Inserts CI review findings atomically with webhook-driven state transitions inside `ProjectCoordinatorDO`.
- **Monotonic role cursor `seq` under concurrent polls (`#167`, PROJZ-93).** Keeps role cursor sequence numbers monotonic when concurrent `poll_lane_events` requests race.
- **SQL `LIKE` wildcard escaping in `searchWorkItems` (`#172`, PROJZ-95).** Escapes SQL `LIKE` wildcards when searching work items in `src/services/work-items.ts`.
- **Cloudflare Access JWKS refetch cooldown (`#165`, PROJZ-92).** Adds a cooldown on Cloudflare Access JWKS refetches in `src/auth/cf-access.ts`.
- **Stale response guards in Admin and Device views (`#171`, PROJZ-107).** Ignores out-of-order stale loader responses in `AdminTokensView` and `DeviceApprovalView`.
- **Worker-client timeouts and safety fixes (`#158`, PROJZ-97; `#161`, PROJZ-102; `#163`, PROJZ-98; `#169`, PROJZ-99; `#170`, PROJZ-101).** Waits for ACP child exit before settling, times out ACP JSON-RPC handshake calls and `ProjectzApiClient` requests (`worker-client/test/api-client-timeout.test.ts`), rejects dot segments in worktree directory names, and stops the runner when PM dry-run listing fails.

### Upgrade notes

- No new D1 migrations since `v0.13.0` (remains at 13 D1 migrations and 21 D1 tables).
- `ProjectCoordinatorDO` SQLite grows from 11 to 12 tables with `d1_sync_outbox_dead_letter` (created automatically via `CREATE TABLE IF NOT EXISTS` on DO initialization).
- Upgrade CLIs together with the control plane to pick up `ProjectzApiClient` and ACP handshake timeouts, worktree path hardening, and PM dry-run failure handling.
- No UI screenshot PNGs under `docs/manual/assets/` or `docs/slides/assets/` were recaptured during this release cut.

## v0.13.0 (2026-12-31)

Minor release driving work-item state transitions through typed command endpoints, supporting direct creation of items in `awaiting_spec_approval`, and hardening multipart media upload and VCS webhook body size limits (922/922 tests across 56 suites, 14 lifecycle states, 13 D1 migrations, 21 D1 tables, 11 DO SQLite tables, 86 REST routes, 26 MCP tools).

### Added

- **Typed work-item command bus (`#156`, PROJZ-112).** Introduces `src/domain/commands.ts` and `src/do/commands.ts` along with `POST /api/v1/projects/:projectId/commands` and `POST /api/v1/work-items/:id/commands` (86 REST routes total) so the control plane, `ProjectCoordinatorDO`, and Web UI (`web/src/api.ts`, `ticketPageMachine`, `workItemDialogMachine`, `BoardView`, `DagView`, `InboxView`, and `TicketDetailView`) drive work-item state transitions through typed, authorized commands while rejecting internal-only commands with `403 FORBIDDEN`. Includes `change_status` reason forwarding, explicit spec approve/request-changes commands, and 1,500+ lines of unit and coordinator tests in `test/commands.test.ts`.
- **Create work items directly in `awaiting_spec_approval` (`#153`, PROJZ-111).** Allows creating work items directly in `awaiting_spec_approval` from the API and Web UI (`NewWorkItemDialog`, `QuickWorkItemDialog`), with matching board/lifecycle support, notifications, and updated `docs/manual/chapters/03-board.html` and `skills/projectz-pm/SKILL.md`.

### Fixed

- **Bounded multipart media uploads (`#155`).** Extracts shared streaming byte-limit helpers into `src/lib/http.ts` and bounds multipart upload request bodies before calling `formData()` in `src/api/routes.ts` so oversized uploads are rejected with `413` before unbounded buffering (`test/media-upload-limit.test.ts`).
- **Bounded VCS webhook payload buffering (`#152`).** Enforces the body size limit before buffering incoming webhook payloads in `src/vcs/webhook.ts` (`test/vcs-webhook-limit.test.ts`).
- **`WorkItemDialog` busy guard (`#154`).** Includes `requestingSpecChanges` in the `WorkItemDialog` `actionBusy` guard so concurrent actions cannot fire while a spec change request is in flight.

### Upgrade notes

- No new D1 or `ProjectCoordinatorDO` migrations since `v0.12.0` (remains at 13 D1 migrations, 21 D1 tables, and 11 DO SQLite tables).
- REST route count increases from 84 to 86 with `POST /api/v1/projects/:projectId/commands` and `POST /api/v1/work-items/:id/commands`.
- No UI screenshot PNGs under `docs/manual/assets/` or `docs/slides/assets/` were recaptured during this release cut.

## v0.12.0 (2026-12-31)

Minor release adding human approval of autonomous PM specs (`awaiting_spec_approval`), force-stopping active agent jobs from the Telemetry UI, the interactive `/statechart` view for `workItemMachine`, and CLI usage docs for running supported coding agents (881/881 tests across 54 suites, 14 lifecycle states, 13 D1 migrations, 21 D1 tables, 11 DO SQLite tables, 84 REST routes, 26 MCP tools).

### Added

- **Human spec approval (`#146`, PROJZ-83).** Adds lifecycle status `awaiting_spec_approval` (14 states total) between `specifying` and `ready`. A non-human PM submits a finished spec for human approval. A human with `tasks:write` approves it to `ready` or requests changes back to `backlog` with one `specFeedback` note (`migrations/0013_spec_feedback.sql`). The status shares the existing Awaiting Approval column and Approval Inbox. MCP tool count stays 26. D1 table count stays 21.
- **Force stop active agent job from Telemetry UI (`#149`).** Adds `POST /api/v1/projects/:projectId/worker-jobs/stop` (84 REST routes total), the `worker_job_stops` DO SQLite table (11 DO tables total), worker stop-command protocol frames, and **Force Stop** controls in `TelemetryView` so operators can terminate a running agent job from the control plane.
- **Interactive `/statechart` page (`#150`).** Adds `src/domain/statechart-graph.ts`, `web/src/components/statechart/layout.ts`, `StatechartDetailPanel.tsx`, and `StatechartView.tsx` at `/statechart` to visualize the full `workItemMachine` statechart with interactive node/transition inspection, reachable from the sidebar footer.

### Changed

- **CLI coding agent documentation (`#147`, PROJZ-84).** Adds a Projectz CLI section to `README.md` and updates `docs/manual/chapters/11-daemons.html` documenting how to run supported coding agents (`agy`, `claude`, `codex`, `grok`, `acp`, and `custom`).

### Upgrade notes

- Apply D1 migration `0013_spec_feedback.sql` (automated by the `v*` release workflow). It adds nullable `spec_feedback` on `work_items`. D1 table count stays at 21 across 13 migrations; `ProjectCoordinatorDO` SQLite grows to 11 tables with `worker_job_stops`.
- Upgrade CLIs together with the control plane so daemons handle remote job force-stop frames and PM workers submit specs through `awaiting_spec_approval`.
- No UI screenshot PNGs under `docs/manual/assets/` or `docs/slides/assets/` were recaptured during this release cut.

## v0.11.0 (2026-12-31)

Minor release adding the Agent Client Protocol (`acp`) coding agent runtime, standardizing `spawnProcess` across all agent adapters, extracting prompt builders into `worker-client/src/prompts.ts`, passing the resolved CLI version to `WorkerClientRunner`, and syncing the `verify-projectz` skill (846/846 tests across 52 suites, 12 D1 migrations, 21 D1 tables, 10 DO SQLite tables, 83 REST routes, 26 MCP tools).

### Added

- **ACP coding agent runtime (`#143`).** Adds `acp` to `WorkerAgentRuntimeSchema` (`agy|claude|codex|grok|acp|custom`) and implements `worker-client/src/agents/acp.ts`, speaking JSON-RPC 2.0 over stdio via `--agent-bin`/`--agent-arg`. Exports ACP helpers (`ACP_PROTOCOL_VERSION`, `acpAdapter`, `buildAcpMcpServers`, `mapAcpStopReasonToExitCode`, `selectPermissionOptionId`) and adds `worker-client/test/acp-agent.test.ts` and `worker-client/test/agents.test.ts`.

### Changed

- **Standardized agent spawning (`#143`).** Standardizes `spawnProcess` across all coding agent adapters (`agy`, `claude`, `codex`, `grok`, `acp`, and `custom`) and removes duplicated spawn boilerplate in `worker-client/src/spawner.ts`.
- **Extracted prompt builders (`#142`).** Moves prompt construction helpers from `worker-client/src/spawner.ts` into `worker-client/src/prompts.ts` and exports them from `worker-client/src/index.ts`.
- **Verification skill sync (`#144`).** Updates `.agents/skills/verify-projectz/` (adding `features/coordination.md` and updating feature checklists and `scripts/verify-env.sh`) to match the current app and ACP runtime.

### Fixed

- **CLI version reporting (`#141`).** Passes the resolved CLI package version from `worker-client/src/cli.ts` to `WorkerClientRunner` so daemon handshakes and version-skew checks report the actual installed CLI release.

### Upgrade notes

- No new D1 migrations since `v0.10.0` (remains at 12 migrations, 21 D1 tables, and 10 DO SQLite tables).
- Upgrade CLIs together with the control plane so daemons report the resolved CLI version accurately and gain `--runtime acp` support.
- No UI screenshot PNGs under `docs/manual/assets/` or `docs/slides/assets/` were recaptured during this release cut because this release only changes `worker-client/` and verification docs.

## v0.10.0 (2026-12-30)

Minor release adding MCP `resume_from_external`, leased builder `declare_blocker`, the Coordination workspace tab, Settings VCS sync and webhook delivery health, control-plane/CLI version skew warnings, startup runtime/model/effort validation, CI Checking status for active same-SHA checks, PM setup/MCP smoke guidance on Get Started, and refreshed Telemetry screenshots (832/832 tests across 51 suites, 12 D1 migrations, 21 D1 tables, 10 DO SQLite tables, 83 REST routes, 26 MCP tools).

### Added

- **MCP `resume_from_external` tool (`#138`, PROJZ-80).** Registers `resume_from_external` (26 MCP tools total) with `tasks:write` scope, delegating to `ProjectCoordinatorDO.resumeFromExternal` with no fencing token to match `POST /api/v1/work-items/:id/resume-external`.
- **Coordination workspace tab (`#137`, PROJZ-81).** Adds the **Coordination** tab (`web/src/views/CoordinationView.tsx`, 7 workspace tabs / 10 UI views) displaying the boot report, role inbox, and lane event tail without marking mail seen or advancing a role cursor. Ack still requires `tasks:write`; gate decisions stay in Approval Inbox. Scopes role/lane draft preferences and event-tail resets per project and lane.
- **Leased builder runtime blocker declaration (`#136`, PROJZ-79).** Adds `declare_blocker` MCP tool and the **Declare blocker** control in `TicketDetailView` and `WorkItemDialog` so a lease holder can stop with a required reason when a decision, credential, or asset is missing. Releases the lease without incrementing `attempts_used` and stamps `cause: "declare_blocker"` so only declared transitions display the reason.
- **VCS reconcile and webhook delivery health in Settings (`#135`, PROJZ-78).** Adds `GET /api/v1/projects/:projectId/vcs/webhook-deliveries` (83 REST routes total) and `VcsSyncHealthSection` in Project Settings to dry-run or confirm a live reconcile of open PR/MR links (`minAgeSeconds: 0`, `limit: 50`) and inspect accepted webhook dedupe deliveries.
- **Control plane / CLI version skew warnings (`#133`, PROJZ-76).** Publishes the normalized package version on unauthenticated `/api/v1/health` and `/api/v1/config`. Telemetry, pending device enrollment, daemon startup, and `projectz-onboard check` emit non-blocking warnings when a client release is older than the control plane.
- **Daemon startup runtime, model, and effort validation (`#131`, PROJZ-74).** Fails daemon start before project resolution when the coding-agent executable is missing, an `agy` or `grok` model is absent from `models`, an `agy` effort is outside `none|low|medium|high|xhigh|max`, or a `grok` effort is outside `low|medium|high|xhigh`. Config inspection stays offline and only warns.

### Changed

- **Telemetry manual and slide figures (`#139`, PROJZ-82).** Recaptured `docs/manual/assets/telemetry-light.png`, `docs/manual/assets/telemetry-dark.png`, and `docs/slides/assets/telemetry-dashboard.png` so Figure 8.1 and slide 11 show the Online roster and the Worker Activity & Logs drawer.
- **PM setup and MCP smoke on Get Started (`#134`, PROJZ-77).** Surfaces `projectz-pm setup`, `configure-mcp`, and `smoke-mcp` guidance on Get Started while keeping the `0/5`–`5/5` badge tied strictly to workspace state.
- **CI Checking state for running same-SHA checks (`#132`, PROJZ-75).** Non-completed check runs for a link's current head SHA set `ci_status` back to `pending` and refresh `last_synced_at` without changing work-item status, findings, fix rounds, or auto-merge. Ticket Detail, `WorkItemDialog`, and Inbox render `pending` as **CI: Checking**.

### Upgrade notes

- No new D1 migrations since `v0.9.0` (remains at 12 migrations, 21 D1 tables, and 10 DO SQLite tables).
- Upgrade CLIs together with the control plane so daemons pick up startup validation, `declare_blocker`, and clean version-skew status. If you run `agy` or `grok`, ensure the executable is on `PATH` and any configured `model`/`effort` is valid before starting the daemon.
- Telemetry PNGs under `docs/manual/assets/` and `docs/slides/assets/` were recaptured in PROJZ-82 (`#139`); no additional screenshots were recaptured during this release cut.

## v0.9.0 (2026-12-30)

Minor release recording used tokens, model, and effective effort end-to-end, compacting Board and List on mobile, unifying detail views on five tabs, publishing the multi-page manual, and defaulting the Telemetry roster to online workers (756/756 tests across 47 suites, 12 D1 migrations, 21 D1 tables, 10 DO SQLite tables, 82 REST routes, 24 MCP tools).

### Added

- **Token, model, and effort telemetry (`#125`, PROJZ-68).** Records used input, output, and cached tokens, `model`, and effective `effort` on `agent_usage_events` and worker presence. `migrations/0012_usage_effort.sql` adds nullable `effort` and `idx_agent_usage_events_project_model` (12 migrations, 21 D1 tables). `ProjectCoordinatorDO` stores `effort` on `agent_usage_events` and `model` / `effort` on `worker_clients` (10 DO SQLite tables). Daemons (`agy`, `claude`, `codex`, `grok`, and `custom`) send them on the WebSocket handshake and `POST /api/v1/work-items/:id/usage` (82 REST routes). The Web UI shows them on desktop Board cards and List rows, in the work-item inspector and Ticket Detail, and in Telemetry's **Model & Effort Breakdown**.

### Changed

- **Compact Board and List on mobile (`#126`, PROJZ-69).** Below 640px, Kanban cards keep the item key, priority, status, and a two-line title, and List rows (`data-mobile-compact-list`) keep the same essentials while hiding lane, type, verdicts, lease, and budget. Desktop layout is unchanged. The stretched card and row targets keep the coarse-pointer 44px minimum.
- **Unified 5-tab detail views (`#127`, PROJZ-70).** `WorkItemDialog` and `TicketDetailView` share **Overview**, **Reviews**, **Media**, **Activity**, and **State**. **Overview** keeps the Tokens Used summary. **Activity** holds per-run token, model, and effort history. **State** holds State Trajectory (ticket page) and the Statechart Inspector. Switching items resets to Overview, and **Edit Content** on the ticket page returns to Overview.
- **Multi-page manual (`#128`, PROJZ-71).** The user manual is built from `docs/manual/chapters/` by `npm run build:docs` and checked by `npm run check:docs`, including the compiled getting-started, onboarding, and glossary pages.
- **Telemetry roster defaults to online workers (`#129`, PROJZ-72).** **Online**, **Offline**, and **All** filter the worker client list in the browser, and the roster opens on **Online**. Connected-worker totals stay project-wide. Worker logs open in a right-hand drawer and load only while that drawer is open.

### Upgrade notes

- Apply D1 migration `0012_usage_effort.sql` (automated by the `v*` release workflow). It adds nullable `effort` on `agent_usage_events` and `idx_agent_usage_events_project_model`. Tag deploy applies remote D1 migrations. Table counts stay at 21 D1 tables and 10 DO SQLite tables.
- Upgrade CLIs together with the control plane so daemons record and display tokens, model, and effort. Older daemons omit `effort`; the column is nullable.
- UI screenshot PNGs under `docs/manual/assets/` and `docs/slides/assets/` were recaptured in PROJZ-71. The release audit found the Telemetry figures still show the pre-PROJZ-72 inline logs panel; those PNGs were left as captured in PROJZ-71, and the chapter and slide text describe the Online roster and logs drawer.

## v0.8.0 (2026-12-30)

Minor release adding the Grok CLI as a daemon runtime and onboarding harness, cross-runtime config isolation, and per-role runtime reporting (723/723 tests across 46 suites, 11 D1 migrations, 21 D1 tables, 10 DO SQLite tables, 82 REST routes, 24 MCP tools).

### Added

- **Grok CLI runtime (`#123`, PROJZ-66).** Adds `"grok"` to `WorkerAgentRuntimeSchema` (`src/domain/worker-protocol.ts`) and `grokAdapter` (`worker-client/src/agents/grok.ts`). `--runtime grok` runs `grok -p <prompt> --always-approve --output-format stream-json`, honors `--model` and `--agent-bin`, maps `--effort` to `--reasoning-effort`, and defers to matching overrides passed through `--agent-arg`. Usage parsing reads Grok `stream-json` frames, including `cacheReadTokens`.
- **Grok harness support (`#123`, PROJZ-66).** `scripts/install.sh` and `projectz-onboard` (`link-skills`, `configure-mcp`, `smoke-mcp`) accept `--harness grok` and include Grok in `--harness all`. Skills are linked into `~/.grok/skills/`, and per-role MCP entries are written to `~/.grok/config.toml` with mode `0600`.
- **Per-role runtime reporting (`#123`, PROJZ-66).** `projectz-builder|projectz-reviewer|projectz-pm config [--json]` and `projectz-onboard show-config [--json]` report `builderRuntime`, `reviewerRuntime`, and `pmRuntime` alongside `runtime`.

### Changed

- **Cross-runtime config isolation (`#123`, PROJZ-66).** `worker-client/src/project-config.ts` no longer carries `model`, `effort`, `agentBin`, `agentArgs`, and `customCmd` across different runtimes when a per-role section, a higher-priority config file, `PROJECTZ_RUNTIME`, or `--runtime` selects another runtime.

### Upgrade notes

- No new D1 migrations since `v0.7.2` (remains at 11 migrations / 21 D1 tables).
- Upgrade the control plane to `v0.8.0` before connecting a daemon with `--runtime grok`, because older control planes reject that runtime. Upgrade all CLIs before adding `grok` to shared config, since older CLIs reject it.
- If you override the runtime and relied on `model`, `effort`, `agentBin`, `agentArgs`, or `customCmd` inherited from a lower layer tied to a different runtime, those values are now dropped. Lower layers with no runtime set count as `agy`. Move the values you need to the overriding layer or above it, and check the result with `config --json`.
- `--harness all` now includes Grok. On existing setups, re-run `projectz-onboard configure-mcp --harness all` (and `link-skills --harness all`) before `projectz-onboard smoke-mcp --harness all`, which otherwise fails because `~/.grok/config.toml` has no projectz entries.
- Reinstall via `scripts/install.sh`, or run `npm run build:worker` and `npm run prepare` in a local checkout.
- UI screenshot PNGs under `docs/manual/assets/` and `docs/slides/assets/` were not recaptured for this release because the UI did not change.

## v0.7.2 (2026-12-30)

Patch release renaming the builder CLI and skill from `projectz-worker` to `projectz-builder` so the builder role is distinct from the generic "worker" term used for all role daemons (712/712 tests across 46 suites, 11 D1 migrations, 21 D1 tables, 10 DO SQLite tables, 82 REST routes, 24 MCP tools).

### Breaking changes

- **Rename `projectz-worker` to `projectz-builder` (`#121`, PROJZ-65).** Renames the builder CLI binary, portable skill (`skills/projectz-builder/`, `/projectz-builder`), and npm script (`npm run worker` -> `npm run builder`). The config section key changes from `"worker"` to `"builder"` (including `builder.token` and `builder.actor`) across `worker-client/src/project-config.ts`, `skills/projectz-onboard/onboard-helper.sh`, and `skills/projectz-upload-screenshot/upload-screenshot.sh`, and the default builder `clientId` prefix changes from `wrk-` to `bld-`. No legacy alias is kept, and the daemons and `projectz-onboard` reject a leftover `"worker"` key as unrecognized. `scripts/install.sh`, `scripts/package-cli.sh`, Web UI setup and connect commands, and documentation use the new name. Generic names such as `worker-client/`, `npm run build:worker`, `npm run test:worker`, `/ws/projects/:projectId/worker`, and `PROJECTZ_WORKER_NAME` are unchanged.

### Upgrade notes

- No new D1 migrations since `v0.7.1` (remains at 11 migrations / 21 D1 tables).
- Manually remove stale `projectz-worker` binary and skill symlinks (for example `~/.local/bin/projectz-worker` and `~/.claude/skills/projectz-worker`), because the `v0.7.2` installer leaves them in place. Then reinstall via `scripts/install.sh`. In a local checkout, run `npm run build:worker` and `npm run prepare`, and remove stale `.agents/skills/projectz-worker` and `.claude/skills/projectz-worker` entries.
- In `~/.config/projectz/config.json` (including `projects` entries), any `--config` file, and repository `.projectz.json` / `.agent/projectz.json` files, rename `"worker"` to `"builder"` and change `"skill": "projectz-worker"` to `"projectz-builder"`. Update any `PROJECTZ_SKILL` / `PROJECTZ_SKILL_PATH` values, `.agent/orchestrate.md` references, and scripts or service units that call `projectz-worker`.
- Upgrade `projectz-builder`, `projectz-reviewer`, `projectz-pm`, and `projectz-onboard` together, since older CLIs reject the new `"builder"` key.
- UI screenshot PNGs under `docs/manual/assets/` and `docs/slides/assets/` were not recaptured for this release.

## v0.7.1 (2026-12-30)

Patch release adding hybrid Web Push and foreground toast notifications, chronological State Trajectory visualization on the Ticket Detail View, and duplicate-notification suppression fixes for status edits and dependency unlocks (711/711 tests across 46 suites, 11 D1 migrations, 21 D1 tables, 10 DO SQLite tables, 82 REST routes, 24 MCP tools).

### Added

- **Web Push and foreground toast notifications (`#114`, PROJZ-60).** Adds shared notification contracts and classifier (`src/domain/notifications.ts`), `migrations/0011_push_subscriptions.sql` (11 migrations, 21 D1 tables), zero-dependency RFC 8292 VAPID ES256 / RFC 8291 `aes128gcm` Web Push (`src/services/web-push.ts`, `src/services/push-subscriptions.ts`) with SSRF endpoint validation and `404`/`410` cleanup, 6 notification REST endpoints under `/api/v1/notifications/*` (82 REST routes total), non-blocking `ProjectCoordinatorDO` push dispatch via `ctx.waitUntil()`, `web/public/sw.js` (`agent-pm-shell-v5`) `push` and `notificationclick` handling with foreground suppression, and the **Notifications** dialog (`web/src/components/NotificationsDialog.tsx`) in `AppSidebarFooter` with deduplicated foreground WebSocket + Service Worker toast alerts.
- **Work item State Trajectory on Ticket Detail View (`#116`, PROJZ-63).** Adds pure shared trajectory builder (`src/domain/trajectory.ts`), lifecycle-only `trajectoryEvents` query (`ORDER BY seq ASC LIMIT 200`) in `src/services/work-items.ts`, `work_item_transitioned` emissions for status updates and dependency unlocks in `ProjectCoordinatorDO`, and the accessible directional **State Trajectory** flow diagram (`web/src/components/ticket/StateTrajectory.tsx`) rendered above history and gates on `/tickets/:idOrKey` with rework-loop visit counters and per-visit contextual details.

### Fixed

- **Duplicate notifications for status edits and dependency unlocks (`#119`).** Marks companion `work_item_transitioned` events emitted for status edits and dependency unlocks with `suppressNotification: true` so Web Push and foreground toasts fire once while preserving full state trajectory reconstruction, and makes DO push notification tests deterministic with unlock and in-app coverage.

### Upgrade notes

- Apply D1 migration `0011_push_subscriptions.sql` (automated by `.github/workflows/ci.yml` on `v*` release tags).
- Optional: configure `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY`, and `VAPID_SUBJECT` (plus optional `PUSH_ALLOWED_HOSTS`) as Wrangler secrets to enable background W3C Web Push; when unset, the Worker falls back gracefully (`webPushConfigured: false`) while foreground WebSocket toasts continue to work.
- CLI daemons (`projectz-worker`, `projectz-reviewer`, `projectz-pm`) have no behavioral changes from `v0.7.0`, and `v0.7.1` CLI release assets are published with the updated version stamp.
- UI screenshot PNGs under `docs/manual/assets/` and `docs/slides/assets/` were not recaptured for this release.

## v0.7.0 (2026-12-30)

Minor release adding XState v6 worker daemon/job state machines, 4-field Web UI quarantine budget reset controls, `CodingAgentAdapter` runtime registry, and `agy` `stream-json` envelope parsing and token-counter logging fixes (656/656 tests across 43 suites, 10 D1 migrations, 20 D1 tables, 10 DO SQLite tables, 76 REST routes, 24 MCP tools).

### Added

- **XState v6 worker daemon and job state machines (`#117`, PROJZ-64).** Adds `worker-client/src/machines/workerRunnerMachine.ts` and `worker-client/src/machines/workerJobMachine.ts` modeling explicit daemon lifecycle, role-specific queues/cooldowns, concurrency, lease renewal backoff and permanent loss handling, and shutdown escalation; refactors `worker-client/src/runner.ts` into an imperative I/O shell driving both machines; adds 25 deterministic unit tests in `worker-client/test/worker-machines.test.ts`.
- **Four-field quarantine budget reset controls in Web UI (`#113`, PROJZ-62).** Exposes `New Max Attempts` (`maxAttempts`) and `New Max Fix Rounds` (`maxFixRounds`) alongside `New Max Agent Turns` and `New Max Cost USD` via shared `web/src/components/QuarantineBudgetFields.tsx` and `web/src/lib/budgetReset.ts` across Approval Inbox, Ticket Sidebar / Detail View, and WorkItemDialog with breach-aware defaults, Zod-backed partial override validation, and blank-to-reset counter support.

### Changed

- **`CodingAgentAdapter` interface and runtime registry (`#112`, PROJZ-59).** Extracts runtime-specific command construction, config validation, dry-run placeholders, and NDJSON usage parsing for `agy`, `claude`, `codex`, and `custom` into `worker-client/src/agents/{types,helpers,registry,agy,claude,codex,custom}.ts`, removing hardcoded runtime switches from `spawner.ts`, `usage-parser.ts`, `config.ts`, and `runner.ts`.

### Fixed

- **`agy` `stream-json` event envelope parsing and token-counter logging (`#115`, PROJZ-61).** Parses `agy` v1.6.4 `step_update` and `result` event envelopes (including `cache_read_tokens` and future USD cost fields without double-counting) and preserves finite numeric values for the 9-key token-usage counter allowlist in `worker-client/src/logger.ts` while continuing to redact secret `*token*` fields.

### Upgrade notes

- No new D1 migrations since `v0.6.1` (remains at 10 migrations / 20 D1 tables).
- Upgrade `projectz-worker`, `projectz-reviewer`, and `projectz-pm` together with the Worker to pick up the XState v6 daemon state machines, `CodingAgentAdapter` registry, and `agy` `stream-json` parsing/logging fixes.
- UI screenshot PNGs under `docs/manual/assets/` and `docs/slides/assets/` were not recaptured for this release.

## v0.6.1 (2026-12-29)

Patch release unifying `specifying` and `in_review` claiming under compound XState v6 substates with a D1 `review_leases` mirror, formatting console worker logs for human readability, fixing review blockers from `PROJZ-56`, and updating repository onboarding config (583/583 tests across 40 suites, 10 D1 migrations, 20 D1 tables, 10 DO SQLite tables, 76 REST routes, 24 MCP tools).

### Added

- **Compound specifying and review-lease substates with D1 mirror (`#108`, PROJZ-56).** Models `running.lifecycle.specifying.{unclaimed,claimed}` and `running.lifecycle.review.in_review.{unclaimed,claimed}` (with `hasActiveLease` tag) while preserving the 13 flat `WorkItemStatus` values; adds `CLAIM_SPECIFYING`, `RENEW_SPECIFYING_LEASE`, `CLAIM_REVIEW`, `RENEW_REVIEW`, `RELEASE_REVIEW`, and `REVIEW_LEASE_EXPIRED` events; adds `migrations/0010_review_leases.sql` (10 migrations, 20 D1 tables) mirrored via `d1_sync_outbox`; emits `review_lease_{claimed,renewed,released,expired}` board events; attaches active review leases across board, detail, inbox, and telemetry projections; and renders `LeaseCountdown` / `ReviewLeaseBadge` in the web UI.
- **Human-readable console worker logs (`#109`, PROJZ-57).** Replaces JSON serialization in `createConsoleWorkerLogger()` and adds `formatConsoleLogLine` in `worker-client/src/logger.ts` (re-exported in `worker-client/src/index.ts`) with local `HH:MM:SS` timestamps, padded level/stream tags, optional redacted `itemKey` prefix, ordered key/value metadata, indented error/stack frames, full secret redaction, and ANSI colors respecting `NO_COLOR`, `FORCE_COLOR`, and TTY flags.

### Fixed

- **PROJZ-56 review-blocker fixes (`#110`, PROJZ-58).** Makes `claimReview` rollback concurrent-safe by deleting only the inserted lease and re-hydrating live DO SQLite state, trims `reviewedSha` once across `submitReviewVerdict`, attaches unexpired DO SQLite `review_leases` inside `updateWorkItem` for both D1 read-back and fallback responses, and forwards the reactive `nowMs` clock from `createNowClock` into `StatechartInspector`, `TicketSidebar`, `TicketDetailView`, and `WorkItemDialog`.

### Changed

- **Repository onboarding config update (`#107`).** Adds non-secret `.projectz.json` (with `agy` runtime and role models) and syncs `.agent/orchestrate.md` and `.agent/review-checklist.md` with `v0.6.0`.

### Upgrade notes

- Apply D1 migration `0010_review_leases.sql` (automated by `.github/workflows/ci.yml` on `v*` release tags).
- Upgrade `projectz-worker`, `projectz-reviewer`, and `projectz-pm` together with the Worker to pick up human-readable ANSI console logging.
- UI screenshot PNGs under `docs/manual/assets/` and `docs/slides/assets/` were not recaptured for this release.

## v0.6.0 (2026-12-29)

Minor release adding project-wide worker dispatch pause/resume, stale open PR reconciliation against VCS state, config-file worker setup and inspection (`--config` / `config [--json]`), Vitest V8 coverage reporting with CI thresholds, structured error logging, and DO/Web modular refactors (563/563 tests across 40 suites, 9 D1 migrations, 10 DO SQLite tables, 76 REST routes, 24 MCP tools).

### Added

- **Project-wide worker dispatch pause and resume (`#99`, PROJZ-49).** Adds `worker_dispatch_state` in `ProjectCoordinatorDO` (10 DO SQLite tables total), `POST /api/v1/projects/:projectId/workers/pause` and `POST /api/v1/projects/:projectId/workers/resume` (`projects:write`), `worker_dispatch_updated` WebSocket broadcasts, empty/refreshed snapshot pushes for legacy CLIs without requiring a CLI upgrade, `409 CONFLICT` claim gating while active jobs drain, and **Pause Workers** / **Resume Workers** controls with a **Dispatch Paused** banner in `TelemetryView` and the sidebar worker badge.
- **Config-file worker configuration and `config` inspection subcommand (`#104`, PROJZ-55).** Adds `--config <path>` (`PROJECTZ_CONFIG_FILE`), `config [--json]` across `projectz-worker`, `projectz-reviewer`, and `projectz-pm`, `{model}` template placeholder in `--custom-cmd`, full `pm` section parity across `.projectz.json`, `config.json`, and `skills/projectz-onboard/onboard-helper.sh`, shared `worker-client/src/logger.ts`, and config resolution/parity test suites.
- **Vitest V8 coverage reporting and CI thresholds (`#105`, PROJZ-54).** Adds `@vitest/coverage-v8` across all three suites (`npm run test:coverage`), `scripts/coverage-summary.mjs`, CI summary/artifact upload in `.github/workflows/ci.yml`, and enforced coverage thresholds for `src/domain/**` and `src/services/**` in `vitest.config.ts`.

### Fixed

- **Stale open PR link reconciliation (`#100`, PROJZ-50).** Adds hourly Cron Trigger reconciliation (`0 * * * *` in `wrangler.jsonc` and `src/index.ts`), on-demand `POST /api/v1/projects/:projectId/vcs/reconcile-prs`, and GitHub/GitLab/Gitea stale open PR/MR reconciliation in `src/workflows/reconcile.ts` so missed webhooks do not leave merged or closed PR links stale.
- **Structured error logging for swallowed catch blocks (`#103`, PROJZ-53).** Replaces silent catch blocks across `ProjectCoordinatorDO` modules and auth (`src/auth/cf-access.ts`, `src/auth/device-auth.ts`, `src/auth/middleware.ts`) with structured error logging.

### Changed

- **Durable Object modularization (`#101`, PROJZ-51).** Splits `src/do/ProjectCoordinatorDO.ts` into cohesive modules (`schema.ts`, `types.ts`, `d1-outbox.ts`, `approval-gates.ts`, `reviews.ts`, `retention.ts`, `worker-registry.ts`, `ws-broadcast.ts`).
- **Web SPA component decomposition (`#102`).** Decomposes `App.tsx`, `TicketDetailView.tsx`, and `DeviceApprovalView.tsx` into modular feature components under `web/src/components/{app,ticket,device}/` and shared `web/src/lib/format.ts`, adding component and helper test coverage.

### Upgrade notes

- No new D1 migrations since `v0.5.0`.
- `ProjectCoordinatorDO` automatically creates the `worker_dispatch_state` SQLite table on startup.
- After deploying, operators with historically stale open PR links can trigger a one-time backfill via `POST /api/v1/projects/:projectId/vcs/reconcile-prs` with `{"minAgeSeconds": 0}` (the hourly Cron Trigger handles ongoing reconciliation automatically).
- Upgrade `projectz-worker`, `projectz-reviewer`, and `projectz-pm` together with the Worker to pick up `--config`, `config [--json]`, `{model}` support, and `pm` config parity.
- UI screenshot PNGs under `docs/manual/assets/` and `docs/slides/assets/` were not recaptured for this release.

## v0.5.0 (2026-12-26)

Minor release adding the quick-create work item dialog with `NewWorkItemMenu` and accurate PM worker counts/display across the Solid 2 web app (489/489 tests across 35 suites, 9 D1 migrations, 73 REST routes, 24 MCP tools).

### Added

- **Quick-create work item dialog & `NewWorkItemMenu` (`#97`).** Adds `QuickWorkItemDialog` and `NewWorkItemMenu` to `web/src/components/`, wired into `App.tsx`, `BoardView`, and `GetStartedView` so operators can capture backlog items quickly or open the full creation dialog.

### Fixed

- **PM worker display across web UI surfaces (`#96`).** Adds `web/src/lib/workerCounts.ts` and updates `TelemetryView`, `onboardingProgress`, and `workspaceMachine` so connected `pm` daemons are counted and rendered accurately alongside builder and reviewer workers.

### Upgrade notes

- No new D1 migrations since `v0.4.0`.

## v0.4.0 (2026-12-26)

Minor release adding the autonomous `projectz-pm` backlog worker daemon, a GitHub Pages documentation site, release-tag-gated production deploys, and `verify-projectz` feature-map updates (481/481 tests across 35 suites, 9 D1 migrations, 73 REST routes, 24 MCP tools).

### Added

- **Autonomous `projectz-pm` backlog worker daemon (`#94`).** Adds `worker-client/dist/pm-cli.js` (`projectz-pm` / `npm run pm -- ...`) with `backlog_ready` and `backlog_snapshot` WebSocket events, `GET /api/v1/projects/:projectId/backlog-tasks` (73 REST routes total), atomic `expectedStatus` CAS transitions, `specifying` lease TTL/renewal/DO alarm expiry, `POST /api/v1/work-items/:id/usage` support for `triage_agent`, `migrations/0009_pm_worker_role.sql` (9 migrations, 19 D1 tables), `DeviceApprovalView` `pm` -> `triage_agent` mapping, and `PROJECTZ_TRIAGE_TOKEN` preservation when running `codex`.
- **GitHub Pages docs site (`#90`, `#91`).** Adds a landing page at `docs/index.html` and `.github/workflows/pages.yml`, which publishes the landing page, the visual manual, and the feature walkthrough to https://virasak.github.io/projectz/ on `docs/**` changes to `main`.

### Changed

- **Release-only production deploys (`#92`).** Updates CI so production deployments run only on `v*` release tags instead of every push to `main`.
- **`verify-projectz` documentation sync (`#93`).** Fixes feature-map drift and adds Get Started and device approval coverage.

### Upgrade notes

- Apply D1 migration `0009_pm_worker_role.sql` (automated by `.github/workflows/ci.yml` on `v*` release tags).
- Production deployments now trigger only on `v*` release tags (`#92`).
- Upgrade `projectz-worker`, `projectz-reviewer`, and `projectz-pm` together with the Worker.

## v0.3.0 (2026-12-26)

Minor release completing the post-`v0.2.0` hardening, performance, security, UX, and developer-experience sweep across the Worker, Durable Object, D1 schema, CI pipeline, worker/reviewer CLIs, portable skills, and Solid 2 web app (454/454 tests across 34 suites).

### Security & reliability

- **Bounded media upload limits (`#75`, PROJZ-16).** Adds `PAYLOAD_TOO_LARGE` (`413`, 11 domain error codes total) and rejects oversized raw and multipart media uploads via early `Content-Length` checks and a streaming byte-cap reader before buffering the full payload.
- **Secret redaction in logs and errors (`#69`, PROJZ-35).** Redacts secret key/value tokens in streamed agent logs and serialized error payloads in `worker-client`.
- **Hardened `upload-screenshot.sh` (`#73`, PROJZ-34).** Fixes env parsing, avoids passing bearer tokens on CLI argv, and properly URL-encodes request segments.
- **Hardened device auth (`#77`, PROJZ-39).** Tightens existing `configDir` permissions to `0700` on write and retries transient network, HTTP `5xx`, and HTTP `429` polling errors with bounded backoff until approval or expiry.
- **Queue, DO & MCP edge-case hardening (`#87`, PROJZ-20).** Acks Zod-invalid queue payloads immediately, guards malformed `%`-encoding and trailing slashes on DO WebSocket paths with `replay_truncated` markers past 200 events, verifies `status === "in_review"` in `renewReview`, and replaces wildcard MCP `allowedOriginHostnames: "*"` with same-origin / `APP_BASE_URL` hostnames.
- **Worker WebSocket liveness (`#74`, PROJZ-36).** Adds pong liveness watchdog and resets reconnect backoff on `worker_registered`.
- **Contiguous lane cursors (`#72`, PROJZ-15).** Keeps `pollLaneEvents` cursors contiguous across lanes and chunks large `role_messages` `IN` queries.
- **Consistent scope gating (`#88`, PROJZ-26).** Threads `ActorScope` checks across `DagView`, `InboxView`, `ProjectSettingsView`, `TicketDetailView`, and `WorkItemDialog`, unifying action gating on server `allowedActions`.

### Performance & CI

- **D1 composite indexes & bounded boot reports (`#81`, PROJZ-17).** Adds `migrations/0008_composite_indexes.sql` (8 migrations, 19 D1 tables), drops duplicate `idx_worker_device_enrollments_user_code`, and replaces unbounded `listWorkItems` scans in `buildBootReport` with `GROUP BY status` and bounded summary queries.
- **DO alarm coalescing & retention sweep (`#84`, PROJZ-18).** Coalesces heartbeat alarm rescheduling, throttles `worker_logs` pruning, and adds an hourly retention sweep for old disconnected `worker_clients`, `vcs_webhook_deliveries`, and terminal `worker_device_enrollments`.
- **Full `npm run check` in CI (`#78`, PROJZ-19).** Runs the full check suite in GitHub Actions, scopes `pull-requests: write` to preview/cleanup jobs only, and serializes production deploys with `concurrency: production-deploy`.
- **Orphaned guardrail test enabled (`#80`, PROJZ-30).** Includes `web/src/**/*.test.ts` in `vitest.web.config.ts` so `noStatusBranching.test.ts` runs in `npm run check`.

### Web UX & CLI DX

- **Mobile sidebar accessibility (`#71`, PROJZ-25).** Adds focus trap, `ToastRegion` inertness, and focus restoration to the mobile project drawer.
- **`WorkerLogsPanel` reliability (`#76`, PROJZ-29).** Fetches `warn` and `error` in parallel for `warn_error`, aborts superseded requests, scrolls to tail after DOM commit, pauses follow on scroll-up with a **Jump to latest** button.
- **`InboxView` resilience (`#83`, PROJZ-28).** Uses `Promise.allSettled` with per-card inline errors, aborts stale fetches on refresh/unmount, and clears submitted gate notes.
- **Routing consolidation (`#85`, PROJZ-27).** Keeps a single `popstate` listener in `createAppRouter()`, pushes history entries on user navigation, and removes duplicate `document.title` writes.
- **CLI & installer polish (`#79`, `#82`, `#86`; PROJZ-37, PROJZ-38, PROJZ-40).** Fixes `--version` after boolean setup flags, preserves full resolved config on `setup --connect`, defaults headless `codex` to `--full-auto` and warns on unsupported `--effort`, adds `curl` timeouts and visible `link-skills` output in `scripts/install.sh`, aligns `leaseTtlSeconds` / review lease `ttlSeconds` min bound to `30..3600`, and adds cross-resolver config parity tests.

### Upgrade notes

- Apply D1 migration `0008_composite_indexes.sql` (automated by `.github/workflows/ci.yml` on `main` and `v*` tags).
- Oversized media uploads (> 5 MiB) now return HTTP `413` (`PAYLOAD_TOO_LARGE`).
- Browser-initiated cross-origin requests to `/mcp` are restricted to the Worker hostname and configured `APP_BASE_URL` (non-browser MCP clients without `Origin` are unaffected).
- Headless `codex` runs now default to `--full-auto` unless explicit sandbox/approval flags are passed via `--agent-arg`.
- Upgrade `projectz-worker` and `projectz-reviewer` together with the Worker to pick up `leaseTtlSeconds` (`30..3600`) alignment, WS watchdog, secret redaction, and `setup --connect` config fixes.
- UI screenshot PNGs under `docs/manual/assets/` and `docs/slides/assets/` were not recaptured for this release.

## v0.2.0 (2026-12-26)

Minor release adding end-to-end agent spend and token telemetry, a mandatory review-lease protocol for `in_review` mutations (bringing the MCP server to 24 tools), a self-hosted manual at `/manual/`, and a broad security and reliability hardening sweep across auth, governance, VCS reconciliation, the worker client, the Durable Object, and the web app.

### Added

- **Review-lease enforcement (`#68`, PROJZ-46).** Non-human actors must hold an active review lease (`reviewLeaseId`) to call `record_review_finding`, `request_human_approval`, and `submit_review_verdict` on `in_review` items. Adds the `claim_review`, `renew_review`, and `release_review` MCP tools (24 total).
- **End-to-end spend and token telemetry (`#51`).** Tracks turns, input/output/cached tokens, and USD cost across runtimes through the `agent_usage_events` D1 table (`migrations/0007_agent_usage_events.sql`) and `POST /api/v1/work-items/:id/usage`, with usage parsers in `worker-client`.
- **Review verdict summaries (`#50`).** Surfaces the latest review verdict summaries in the Approval Inbox and Board.
- **Guided Get Started page (`#49`).** Adds a project onboarding walkthrough in the Web UI.
- **Self-hosted manual (`#53`).** Serves the visual manual at `/manual/` and exposes UI links.
- **Repo-internal `projectz-release` skill (`#52`) and MIT license (`#62`).**

### Security and reliability

- Strictly validates the Cloudflare Access JWT `iss` claim (`#55`); scrubs privileged parent tokens from spawned agent environments (`#56`).
- Enforces `actorRole` on privileged `UPDATE_STATUS` transitions (`#54`); fails closed on unmapped reviewers approving `pr_merge` gates (`#60`); derives role-bus `fromRole` from the authenticated actor for non-human roles (`#67`).
- Guards VCS reconciliation against stale CI SHAs and merged regressions (`#57`).
- Fixes DO/D1/WebSocket/R2 ordering and adds a durable outbox retry (`#63`).
- Worker client: retries transient lease renewals and terminates on lease loss (`#58`); isolates POSIX process groups and escalates to SIGKILL on shutdown (`#61`).
- Web: gates service worker updates and handles offline asset failures (`#59`); exposes `DagView` nodes via `role=group` with a distinct focus ring and scoped marker IDs (`#64`); applies consistent URL safety checks and R2 key encoding (`#65`); resyncs on WebSocket reconnect, coalesces in-flight loads, and surfaces boot errors (`#66`).

### Upgrade notes

- Apply D1 migration `0007_agent_usage_events.sql` (automated by `.github/workflows/ci.yml` on `main` and `v*` tags).
- Reviewer agents calling `record_review_finding`, `request_human_approval`, or `submit_review_verdict` on `in_review` items must first call `claim_review` and pass `reviewLeaseId`; upgrade `projectz-reviewer` together with the Worker.
- UI screenshot PNGs under `docs/manual/assets/` and `docs/slides/assets/` were not recaptured for this release.

## v0.1.0 (2026-12-25)

Minor release adding RFC 8628 + Ed25519 worker device authorization, live worker log streaming, the `specifying` lifecycle state with state-machine-driven UI controls, installable PWA and mobile navigation, collapsible sidebar navigation, npm-managed skills, and upgraded dependencies.

### Added

- **RFC 8628 + Ed25519 worker device authorization (`#47`).** Adds `projectz-worker setup` and `projectz-reviewer setup` with Ed25519 proof-of-possession keys, terminal QR code rendering, `--new-key`, `--no-qr`, `--no-wait`, `--resume`, `--connect`, and `--expires-in`. Adds D1 migration `migrations/0006_worker_device_auth.sql` (`worker_device_enrollments` table and actor public key columns), `/api/v1/device-auth/*` endpoints, the `/device` approval UI (`DeviceApprovalView`, also routed at `/setup/worker`), and pending device request badges in `/admin`.
- **Worker log and lifecycle event streaming (`#44`).** Streams batched daemon logs, stdout/stderr agent output, and lifecycle events over `/ws/projects/:projectId/worker` into `ProjectCoordinatorDO`'s `worker_logs` SQLite table (retaining up to 500 entries per client and 5,000 per project). Adds `GET /api/v1/projects/:projectId/worker-logs`, the `list_worker_logs` MCP tool (bringing the server to 21 tools), and the live **Worker Logs** panel (`WorkerLogsPanel`) in **Telemetry**.
- **Installable PWA and mobile responsive UX (`#42`, `#43`).** Adds `web/public/manifest.webmanifest` (with Board, Approval Inbox, and Telemetry shortcuts), app icons, and service worker `web/public/sw.js` (`agent-pm-shell-v2` with offline 503 fallback and `SKIP_WAITING`). Adds `MobileBottomNav` with Inbox badge, swipe-to-dismiss sidebar drawer, offline banner, bottom-sheet dialogs, mobile Kanban scroll-snap with Column Jump Strip, `DagView` Fit/100% zoom, `WorkItemDialog` Move Status control, touch-drag guards, and `RESUME_SYNC` reconnect handling.
- **`specifying` lifecycle status (`#39`).** Adds `specifying` between `backlog` and `ready` (13 total states, 7 Kanban columns), guarding `specifying -> ready` and `ready` creation on non-empty `specMarkdown` and `acceptanceCriteria`. Updates `skills/projectz-pm/SKILL.md` and `docs/glossary.md`.
- **State-machine-driven UI controls (`#40`).** Adds `getWorkItemCapabilities` in `src/domain/state-machine.ts` so Board drag-and-drop, `WorkItemDialog`, and `TicketDetailView` render actions and status targets from XState capabilities instead of branching on status strings.
- **Collapsible project sidebar and footer (`#37`, `#38`).** Moves project switching and workspace navigation into a collapsible left `ProjectSidebar`, and consolidates account identity, connected-worker badge, **Admin**, and theme controls into the sidebar footer.

### Changed

- **Full-width Kanban layout (`#41`).** Displays all seven Kanban columns in a single full-width row on desktop viewports.
- **npm-managed skills (`#45`).** Adds the `skills` CLI devDependency, pins 8 Cloudflare skills in `package.json`, commits `skills-lock.json`, and chains `skills sync` and `skills add ./skills` inside `npm run prepare`. Documents fresh-worktree setup in `AGENTS.md`.
- **Dependency upgrades and TypeScript 7 (`#46`).** Upgrades `@modelcontextprotocol/server` (`^2.6.0`), `@solidjs/web` (`^2.0.6`), `solid-js` (`^2.0.6`), `agents` (`^0.38.1`), `hono` (`^5.0.5`), `xstate` (`6.0.0-beta.15`), `typescript` (`^7.1.2`), `vitest` (`^5.1.2`), `vite` (`^8.4.6`), `jsdom` (`^31.3.0`), and `wrangler` (`^4.177.0`), fixing TS 7 typecheck issues.
- **Documentation sync.** Updates `README.md`, `docs/getting-started.md`, `docs/glossary.md`, `docs/onboarding-project.md`, `docs/manual/index.html`, `docs/slides/index.html`, and `.agents/skills/verify-projectz/` for all features through `#47`.

### Upgrade notes

- Apply D1 migration `0006_worker_device_auth.sql` before serving device authorization traffic (automated by `.github/workflows/ci.yml` on `main` and `v*` tags).
- On a fresh checkout or git worktree, run `npm ci` (or `npm run prepare` if `node_modules/` exists) to populate gitignored skills under `.agents/skills/` and `.claude/skills/`.

## v0.0.2 (2026-12-17)

- Automatic project and global config resolution across `projectz-worker`, `projectz-reviewer`, and `projectz-onboard` (`#36`).
- Documentation, visual manual, slide deck, and verification recipe updates with refreshed Light/Dark screenshots (`#35`).
- Markdown specification rendering in `WorkItemDialog` (`#34`).
- Solid 2 frontend migration and store-based state simplification (`#31`, `#33`).

## v0.0.1 (2026-12-14)

- Initial GitHub Releases packaging and installer (`scripts/package-cli.sh`, `scripts/install.sh`, `.github/workflows/release-cli.yml`) for `projectz-worker`, `projectz-reviewer`, `projectz-onboard`, and the five portable `projectz-*` skills (`#30`).
- Per-role MCP configuration (`#29`), global `/admin` role token management (`#28`), Board List view and drag-and-drop (`#26`, `#27`), portable `projectz-onboard` skill (`#25`), Cloudflare Access cookie fallback (`#24`), UI project creation (`#22`), reviewer daemon and `review_leases` (`#20`), and worker client daemon (`#19`).
