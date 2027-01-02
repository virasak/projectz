# Coordination

The `Coordination` tab (`/?project=<KEY>&tab=coordination`) displays the live project boot report, role/lane filters, work-item status buckets, role-to-role message inbox (`Mark seen` / `Archive`), and ordered lane event tail.

## Sub-features

- `coord-boot-report` renders six status count cards (`Ready`, `Active`, `Awaiting external`, `Gates`, `Quarantine`, and `Unread` — `Unread` comes from `role-messages?status=unread`) plus seven lower bucket/list sections (`Ready`, `Active`, `Awaiting external`, `Pending gates`, `Spec approvals`, `Quarantine`, `Open pull requests`) backed by `GET /api/v1/projects/:projectId/boot-report`.
- `coord-role-inbox` lists role messages filtered by Role and Lane with `Mark seen` and `Archive` actions (`POST /api/v1/role-messages/:id/ack`).
- `coord-event-tail` shows ordered project lane events from `GET /api/v1/projects/:projectId/events`.

## How to get to it (user POV)

- Click tab `Coordination` in `Control plane sections`, or navigate to `$BASE_URL/?project=CORE&tab=coordination`.

## Driving it with browser_subagent

Preconditions: seeded `CORE` project.

- **Inspect the tab.** Open `Coordination`. Confirm the six count cards, `Role inbox`, and `Event tail` sections render without error. Capture `$EVIDENCE_DIR/coordination.png`.
- **Cross-check REST (non-mutating).** Run:
  ```bash
  curl -fsS "$BASE_URL/api/v1/projects/$PROJECT_ID/boot-report?roleId=pm-product&markSeen=false"
  curl -fsS "$BASE_URL/api/v1/projects/$PROJECT_ID/events?roleId=pm-product&afterSeq=0&limit=100&advanceCursor=false&includeHandledBus=true"
  curl -fsS "$BASE_URL/api/v1/projects/$PROJECT_ID/role-messages?toRole=pm-product&status=unread&limit=100"
  ```
  Always pass `markSeen=false` and `advanceCursor=false` so the read-only check does not mark unread mail as seen or advance `role_cursors`. Save outputs under `$EVIDENCE_DIR/`.

## Gotchas

- `boot-report` returns 13 keys: `activeItems`, `awaitingExternalItems`, `awaitingSpecApprovalItems`, `countsByStatus`, `lane`, `latestEventSeq`, `openPullRequests`, `pendingGates`, `projectId`, `quarantinedItems`, `readyItems`, `roleId`, and `unreadMessages`.
- Source: `web/src/views/CoordinationView.tsx`, `web/src/views/coordinationModel.ts`, `src/api/routes.ts`.
