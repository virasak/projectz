# Projectz verification map

This directory is the maintained source for verifying the user-facing behavior of Agent PM Control Plane. Read this index before driving the app, then follow the matching feature recipe.

## Baseline preconditions

- Start an isolated Worker instance with `.agents/skills/verify-projectz/scripts/verify-env.sh start`.
- Capture `RUN_ID`, `BASE_URL`, and `EVIDENCE_DIR` from `start`.
- Run `.agents/skills/verify-projectz/scripts/verify-env.sh doctor "$RUN_ID"` and require all 7 checks to report `PASS`.
- Never drive port `8787` or any instance not started by the current verification run.
- Seed the `CORE` demo project with `verify-env.sh seed "$RUN_ID"` or the `Load Demo Data` button unless a recipe tests empty-state startup first.

## Driving conventions

- Start each recipe from a freshly seeded `CORE` project unless its preconditions say otherwise.
- Prefer ARIA roles, accessible names, and text triggers over CSS selectors or DOM coordinates.
- Drive UI steps with `browser_subagent` (`Model: "flash"`) against `$BASE_URL`.
- Drive REST and `/mcp` steps with `curl`, passing `-fsS` unless asserting an expected `4xx` status.
- Always run `.agents/skills/verify-projectz/scripts/verify-env.sh stop "$RUN_ID"` when done, including after failures.

## Proof and skip reporting

- Capture both the triggering action and the resulting persisted state, not only an initial banner or toast.
- UI proof requires a screenshot saved to `$EVIDENCE_DIR/<feature>.png` (copied from the verified `BROWSER_HOST_FACTS` screenshot path) plus a read-only REST check (`board`, `dag`, `inbox`, `telemetry`, or `work-items/:id`) saved as JSON.
- API and MCP proof requires the exact `curl` command, HTTP status, and parsed JSON or SSE response body saved under `$EVIDENCE_DIR/`.
- Report any unreachable path with the attempted action and unmet precondition. Never claim a skipped entry point passed through another path.

## Feature entry contract

Each feature file starts with an H1 title and one paragraph describing the user-visible behavior, followed by four H2 sections in this order.

1. `Sub-features` lists short IDs with one line per behavior.
2. `How to get to it (user POV)` lists every user entry point.
3. `Driving it with <harness>` starts with `Preconditions:` and pairs each action with an exact interaction or command and observable result.
4. `Gotchas` lists traps that can waste or invalidate a verification run.

## Features

- [Execution board](./execution-board.md) covers empty-state demo seeding, UI project creation, Board/List display modes, status filtering, transition-driven drag-and-drop, live card filtering, creating work items, dialog inspection, and reload persistence.
- [Full-detail ticket page](./ticket-detail-page.md) covers `/tickets/:idOrKey` routing, `Copy Link`, inline `Edit Content`, State Trajectory, Statechart Inspector, grouped review verdicts, and R2 media pairs.
- [Dependency DAG](./dependency-dag.md) covers graph rendering, adding blocking edges, cycle rejection alerts, and removing edges.
- [Approval inbox](./approval-inbox.md) covers master-detail gate and spec-approval review, R2 verification packet tables, gate decisions, and quarantine budget resets.
- [Telemetry dashboard](./telemetry-dashboard.md) covers KPI cards, the online-by-default worker roster, Model & Effort Breakdown, the logs drawer, actor role breakdowns, per-item budget utilization, and REST cross-checks.
- [Project settings](./project-settings.md) covers multi-VCS provider configuration, generated webhook secrets, `Test Connection`, and Connected Repositories CRUD.
- [Admin role tokens](./admin-tokens.md) covers `/admin` role cards, actor/token provisioning, one-time reveal, scope editing, two-step rotation/revocation, activation toggles, and self-lockout protection.
- [Get Started checklist](./get-started.md) covers the onboarding checklist tab.
- [Worker device approval](./device-approval.md) covers `/device` RFC 8628 approvals.
- [Full statechart](./statechart.md) covers `/statechart` (28 nodes, 14 statuses, 58/180 default edges), event family filters, inspector, directory table, and `?status=` deep-links.
- [Coordination](./coordination.md) covers the `Coordination` tab, boot report summary, role inbox, and lane event tail.
- [MCP agent lifecycle](./mcp-agent-lifecycle.md) covers Bearer-token actor provisioning, `/mcp` Streamable HTTP calls for all 26 tools, task leases, checkpoints, review submission, and actor separation.
- [Worker and reviewer daemons](./worker-reviewer-daemons.md) covers `/ws/projects/:projectId/worker` presence, `review_leases`, `list_review_tasks`, and `ACTOR_SEPARATION_VIOLATION` on review claim.
