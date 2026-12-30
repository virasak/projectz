# Coordination

The `Coordination` tab (`/?project=<KEY>&tab=coordination`) displays the live project boot report, role/lane filters, work-item status buckets, role-to-role message inbox (`Mark seen` / `Archive`), and ordered lane event tail.

## Sub-features

- `coord-boot-report` renders six status count cards (`Ready`, `Active`, `Awaiting external`, `Pending gates`, `Quarantine`, `Open pull requests`) backed by `GET /api/v1/projects/:projectId/boot-report`.
- `coord-role-inbox` lists role messages filtered by Role and Lane with `Mark seen` and `Archive` actions (`POST /api/v1/role-messages/:id/ack`).
- `coord-event-tail` shows ordered project lane events from `GET /api/v1/projects/:projectId/events`.

## How to get to it (user POV)

- Click tab `Coordination` in `Control plane sections`, or navigate to `$BASE_URL/?project=CORE&tab=coordination`.

## Driving it with browser_subagent

Preconditions: seeded `CORE` project.

- **Inspect the tab.** Open `Coordination`. Confirm the six count cards, `Role inbox`, and `Event tail` sections render without error. Capture `$EVIDENCE_DIR/coordination.png`.
- **Cross-check REST.** Run `curl -fsS "$BASE_URL/api/v1/projects/$PROJECT_ID/boot-report"`, `curl -fsS "$BASE_URL/api/v1/projects/$PROJECT_ID/events"`, and `curl -fsS "$BASE_URL/api/v1/projects/$PROJECT_ID/role-messages"`, saving outputs under `$EVIDENCE_DIR/`.

## Gotchas

- `boot-report` returns keys `activeItems`, `awaitingExternalItems`, `countsByStatus`, `lane`, `latestEventSeq`, `openPullRequests`, `pendingGates`, `projectId`, `quarantinedItems`, `readyItems`, `roleId`, and `unreadMessages`.
- Source: `web/src/views/CoordinationView.tsx`, `web/src/views/coordinationModel.ts`, `src/api/routes.ts`.
