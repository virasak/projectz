# Worker and reviewer daemons

The worker and reviewer daemon subsystem (`worker-client/`, `/ws/projects/:projectId/worker`, and `review_leases`) registers live `builder`, `reviewer`, and `pm` daemons in `ProjectCoordinatorDO`, pushes ready, reviewable, or backlog items over WebSocket, and prevents non-human self-review.

## Sub-features

- `workers-ws-register` authenticates builder and reviewer clients over `GET /ws/projects/:projectId/worker` and tracks presence in `ProjectCoordinatorDO`.
- `workers-ui-telemetry` updates the sidebar-footer connected-worker badge (with `B/R` or `B/R/T` breakdown) and the `Connected Worker Clients` roster in `Telemetry` (default `Online` tab, with model and effort on the row). Usage reports include tokens, model, and effective effort.
- `workers-mcp-discovery` exposes live workers via `list_connected_workers` and eligible `in_review` items via `list_review_tasks`.
- `review-lease-lifecycle` claims, renews, and releases exclusive `(workItemId, focus, reviewedSha)` leases via `claim-review`, `renew-review`, and `release-review`, while rejecting builder self-review with `403 ACTOR_SEPARATION_VIOLATION`.

## How to get to it (user POV)

- Run installed `projectz-builder -- ...` / `projectz-reviewer -- ...` (or local `npm run builder -- ...` / `npm run reviewer -- ...`) against `$BASE_URL`.
- Observe the live connected-worker badge (`<N> Workers`) in the sidebar footer and click it to jump to `Telemetry` -> `Connected Worker Clients`.

## Driving it with curl, WebSocket, and browser_subagent

Preconditions:

- Isolated instance is running, `verify-env.sh doctor "$RUN_ID"` passed, and `CORE` demo data is seeded (`verify-env.sh seed "$RUN_ID"`).
- `npm run build:worker` has built `worker-client/dist/cli.js` and `worker-client/dist/reviewer-cli.js`.

- **Preview CLI `--version` and `--dry-run` for builder and reviewer.**
  ```bash
  PROJECT_ID=$(curl -fsS "$BASE_URL/api/v1/projects" | jq -r '.projects[] | select(.key == "CORE") | .id')
  npm run builder -- --version | tee "$EVIDENCE_DIR/worker-version.txt"
  npm run builder -- --url "$BASE_URL" --project CORE --dev-actor-id builder-alpha --runtime custom --dry-run --once | tee "$EVIDENCE_DIR/worker-dry-run.txt"
  npm run reviewer -- --url "$BASE_URL" --project CORE --dev-actor-id reviewer-omega --focus code --runtime custom --dry-run --once | tee "$EVIDENCE_DIR/reviewer-dry-run.txt"
  ```
  Confirm `--dry-run` resolves `--mcp-server` (`projectz-builder` for builders, `projectz-reviewer` for reviewers, overridable via `--mcp-server` or `PROJECTZ_MCP_SERVER`).
- **Verify review lease exclusivity and actor separation.**
  Resolve the ULID `ITEM_ID` of `CORE-3` (`in_review` in the seed) from `GET /api/v1/work-items/CORE-3` (`.workItem.id`); the `claim-review`, `renew-review`, and `release-review` routes reject item keys with `404`. Seeded builders (`builder-alpha`, `builder-beta`) lack `reviews:write` and get `403 FORBIDDEN` on `POST /api/v1/work-items/$ITEM_ID/claim-review`. Call `claim-review` with `X-Dev-Actor-Id: reviewer-omega` (`{"focus":"code","reviewedSha":"c300c0re30000003"}`), verify HTTP `200` and top-level `leaseId`, renew via `renew-review` and release via `release-review` (both take `{"leaseId":...}`).
- **Inspect `list_connected_workers` and `list_review_tasks` via REST and MCP.**
  Query `GET $BASE_URL/api/v1/projects/$PROJECT_ID/workers` and `GET $BASE_URL/api/v1/projects/$PROJECT_ID/review-tasks?focus=code` into `$EVIDENCE_DIR/workers-review-tasks.json`.
- **Verify UI presence.** If a WebSocket worker or reviewer client is connected, open `$BASE_URL` with `browser_subagent`, verify the sidebar-footer badge (`<N> Workers`), click it to open `Telemetry`, and confirm `Connected Worker Clients` renders the active rows.

## Gotchas

- Since `v0.7.2`, the builder CLI and skill are `projectz-builder` (`npm run builder`), and default builder `clientId` values start with `bld-`. A leftover `"worker"` config section fails with an `Unrecognized key` error; rename it to `"builder"`.
- Since `v0.8.0`, `--runtime grok` is accepted by the daemons and the control plane. `acp` is also supported (`agy|claude|codex|grok|acp|custom`), speaking JSON-RPC 2.0 over stdio via `--agent-bin` / `--agent-arg`. `config --json` reports `builderRuntime`, `reviewerRuntime`, and `triageRuntime`.
- `WorkerClientRunner.start` runs `validateStartup` even with `--dry-run`, so `--runtime agy|grok|acp|claude|codex --dry-run` fails if the binary is missing from `PATH`. Even with `--agent-bin /bin/true`, `agy`/`grok` fail when a `model` is configured (as `.projectz.json` sets in this repo) because `execFile(bin, ["models"])` returns empty stdout. Use `--runtime custom --dry-run --once` without `--custom-cmd` to preview config and exit cleanly (without `--once`, `builder` and `reviewer` stay connected to the WebSocket indefinitely).
- `claim-review`, `renew-review`, and `release-review` require `reviews:write` scope. Only `claim-review` requires an explicit `reviewedSha` (7–64 chars; not checked against the linked PR `headSha`); `renew-review` takes `{ leaseId, ttlSeconds? }` and `release-review` takes `{ leaseId, reason? }`.
- `GET /api/v1/projects/:projectId/workers` includes disconnected history only when `includeDisconnected=true`; default queries return connected workers only (the Telemetry UI requests `includeDisconnected=true`).
- `submit_review_verdict` automatically releases the matching review lease on completion; use `release-review` only when aborting before verdict submission.
