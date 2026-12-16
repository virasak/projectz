# Worker and reviewer daemons

The worker and reviewer daemon subsystem (`worker-client/`, `/ws/projects/:projectId/worker`, and `review_leases`) registers live builder and reviewer daemons in `ProjectCoordinatorDO`, pushes ready or reviewable items over WebSocket, and prevents non-human self-review.

## Sub-features

- `workers-ws-register` authenticates builder and reviewer clients over `GET /ws/projects/:projectId/worker` and tracks presence in `ProjectCoordinatorDO`.
- `workers-ui-telemetry` updates the header connected-worker badge (with `B/R` breakdown) and the `Connected Worker Clients` table in `Telemetry`.
- `workers-mcp-discovery` exposes live workers via `list_connected_workers` and eligible `in_review` items via `list_review_tasks`.
- `review-lease-lifecycle` claims, renews, and releases exclusive `(workItemId, focus, reviewedSha)` leases via `claim-review`, `renew-review`, and `release-review`, while rejecting builder self-review with `403 ACTOR_SEPARATION_VIOLATION`.

## How to get to it (user POV)

- Run installed `projectz-worker -- ...` / `projectz-reviewer -- ...` (or local `npm run worker -- ...` / `npm run reviewer -- ...`) against `$BASE_URL`.
- Observe the live connected-worker badge in the top header and click it to jump to `Telemetry` -> `Connected Worker Clients`.

## Driving it with curl, WebSocket, and browser_subagent

Preconditions:

- Isolated instance is running, `verify-env.sh doctor "$RUN_ID"` passed, and `CORE` demo data is seeded (`verify-env.sh seed "$RUN_ID"`).
- `npm run build:worker` has built `worker-client/dist/cli.js` and `worker-client/dist/reviewer-cli.js`.

- **Preview CLI `--version` and `--dry-run` for builder and reviewer.**
  ```bash
  PROJECT_ID=$(curl -fsS "$BASE_URL/api/v1/projects" | jq -r '.projects[0].id')
  npm run worker -- --version | tee "$EVIDENCE_DIR/worker-version.txt"
  npm run worker -- --url "$BASE_URL" --project CORE --dev-actor-id builder-alpha --dry-run | tee "$EVIDENCE_DIR/worker-dry-run.txt"
  npm run reviewer -- --url "$BASE_URL" --project CORE --dev-actor-id reviewer-omega --focus code --dry-run | tee "$EVIDENCE_DIR/reviewer-dry-run.txt"
  ```
  Confirm `--dry-run` resolves `--mcp-server` (`projectz-builder` for builders, `projectz-reviewer` for reviewers, overridable via `--mcp-server` or `PROJECTZ_MCP_SERVER`).
- **Verify review lease exclusivity and actor separation.**
  Use `CORE-3` (which is `in_review` in the `CORE` seed and built by `builder-alpha` or inspect `lastBuilderActorId` via `GET /api/v1/work-items/CORE-3`). Call `POST /api/v1/work-items/CORE-3/claim-review` with `X-Dev-Actor-Id: builder-alpha` (or the item's `lastBuilderActorId`) and assert HTTP `403` with `ACTOR_SEPARATION_VIOLATION`. Next call `claim-review` with `X-Dev-Actor-Id: reviewer-omega` (`{"focus":"code","reviewedSha":"deadbeef"}`), verify HTTP `200` and `lease.id`, renew via `renew-review`, and release via `release-review`.
- **Inspect `list_connected_workers` and `list_review_tasks` via REST and MCP.**
  Query `GET $BASE_URL/api/v1/projects/$PROJECT_ID/workers` and `GET $BASE_URL/api/v1/projects/$PROJECT_ID/review-tasks?focus=code` into `$EVIDENCE_DIR/workers-review-tasks.json`.
- **Verify UI presence.** If a WebSocket worker or reviewer client is connected, open `$BASE_URL` with `browser_subagent`, verify the header badge (`Workers`), click it to open `Telemetry`, and confirm `Connected Worker Clients` renders the active rows.

## Gotchas

- `claim-review`, `renew-review`, and `release-review` require `reviews:write` scope and a `headSha` matching the item's latest linked PR or explicit `reviewedSha`.
- `GET /api/v1/projects/:projectId/workers` includes disconnected history only when `includeDisconnected=true`; default queries return connected workers or recent active rows per `includeDisconnected` filter.
- `submit_review_verdict` automatically releases the matching review lease on completion; use `release-review` only when aborting before verdict submission.
