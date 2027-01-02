# MCP agent lifecycle

The Remote Streamable HTTP MCP server at `/mcp` authenticates scoped Bearer tokens and enforces lease fencing, checkpoint budgeting, R2 verification packets, and actor separation between builders and reviewers.

## Sub-features

- `mcp-auth` rejects invalid Bearer tokens with HTTP `401` and resolves valid actor tokens from `actors.token_hash`.
- `mcp-handshake` handles JSON-RPC `initialize` and `tools/list`, returning all 26 registered tools.
- `mcp-work-loop` executes `list_ready_tasks`, `claim_task`, `get_task_context`, `save_checkpoint`, `pause_for_external`, `resume_from_external`, and `submit_for_review` with a valid `fencingToken` (resume takes no fencing token).
- `mcp-review-and-workers` verifies `list_review_tasks`, `list_connected_workers`, and `submit_review_verdict` for post-submit review.
- `mcp-actor-separation` rejects self-review via `record_review_finding` and `submit_review_verdict` with `ACTOR_SEPARATION_VIOLATION` and accepts review from a distinct `reviewer_agent` actor.

## How to get to it (user POV)

- Provision agent actors via `POST /api/v1/actors` to obtain one-time plaintext Bearer tokens.
- Send JSON-RPC `POST` requests to `$BASE_URL/mcp` with `Authorization: Bearer <token>`, `Content-Type: application/json`, and `Accept: application/json, text/event-stream`.
- Observe the updated card, checkpoint timeline, and review findings in the Web UI (`Board` tab -> `WorkItemDialog`).

## Driving it with browser_subagent and curl

Preconditions:

- Isolated instance is running, `doctor` passed, and `CORE` demo data is seeded (`verify-env.sh seed "$RUN_ID"`).
- Create a fresh `ready` work item (`CORE-9`) and capture `PROJECT_ID` and `WORK_ITEM_ID` so the builder can claim it.

- **Provision scoped actors and create a ready task.**
  ```bash
  PROJECT_ID=$(curl -fsS "$BASE_URL/api/v1/projects" | jq -r '.projects[] | select(.key == "CORE") | .id')
  BUILDER_JSON=$(curl -fsS -X POST "$BASE_URL/api/v1/actors" \
    -H "Content-Type: application/json" \
    -d '{"displayName":"Verify Builder","role":"builder_agent","scopes":["projects:read","tasks:read","tasks:create","tasks:claim","tasks:write","artifacts:read","approvals:request"]}')
  BUILDER_TOKEN=$(printf '%s' "$BUILDER_JSON" | jq -r '.token')
  REVIEWER_JSON=$(curl -fsS -X POST "$BASE_URL/api/v1/actors" \
    -H "Content-Type: application/json" \
    -d '{"displayName":"Verify Reviewer","role":"reviewer_agent","scopes":["projects:read","tasks:read","reviews:write","artifacts:read"]}')
  REVIEWER_TOKEN=$(printf '%s' "$REVIEWER_JSON" | jq -r '.token')
  ITEM_JSON=$(curl -fsS -X POST "$BASE_URL/api/v1/projects/$PROJECT_ID/work-items" \
    -H "Content-Type: application/json" \
    -d '{"type":"feature","title":"MCP lifecycle smoke task","specMarkdown":"Verify /mcp lifecycle","acceptanceCriteria":["Claim, checkpoint, submit, review"],"status":"ready","priority":1}')
  WORK_ITEM_ID=$(printf '%s' "$ITEM_JSON" | jq -r '.workItem.id')
  ```
- **Verify auth rejection on `/mcp`.**
  ```bash
  STATUS=$(curl -sS -o /dev/null -w '%{http_code}' -X POST "$BASE_URL/mcp" \
    -H "Content-Type: application/json" \
    -H "Accept: application/json, text/event-stream" \
    -H "Authorization: Bearer invalid-token" \
    -d '{"jsonrpc":"2.0","id":0,"method":"tools/list","params":{}}')
  test "$STATUS" = "401"
  ```
- **Initialize and list all 26 tools.** Parse either JSON or SSE `data:` frames when calling `/mcp`.
  ```bash
  curl -fsS -X POST "$BASE_URL/mcp" \
    -H "Content-Type: application/json" \
    -H "Accept: application/json, text/event-stream" \
    -H "Authorization: Bearer $BUILDER_TOKEN" \
    -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-11-25","capabilities":{},"clientInfo":{"name":"verify-curl","version":"1.0.0"}}}' \
    | tee "$EVIDENCE_DIR/mcp-init.txt"

  curl -fsS -X POST "$BASE_URL/mcp" \
    -H "Content-Type: application/json" \
    -H "Accept: application/json, text/event-stream" \
    -H "Authorization: Bearer $BUILDER_TOKEN" \
    -d '{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}' \
    | tee "$EVIDENCE_DIR/mcp-tools.txt"
  ```
  Confirm all 26 tools appear: `list_ready_tasks`, `search_work_items`, `get_task_context`, `create_work_item`, `update_work_item`, `claim_task`, `renew_lease`, `save_checkpoint`, `pause_for_external`, `resume_from_external`, `declare_blocker`, `submit_for_review`, `record_review_finding`, `submit_review_verdict`, `request_human_approval`, `create_subtask`, `get_boot_report`, `poll_lane_events`, `send_role_message`, `ack_role_message`, `list_connected_workers`, `list_worker_logs`, `list_review_tasks`, `claim_review`, `renew_review`, and `release_review`.
- **Drive claim, checkpoint, external wait, and submit for review.**
  Call `tools/call` for `list_ready_tasks` (`{"projectId":"$PROJECT_ID"}`), `claim_task` (`{"workItemId":"$WORK_ITEM_ID"}`) to capture `fencingToken`, `get_task_context` (`{"workItemId":"$WORK_ITEM_ID"}`), `save_checkpoint` (with `fencingToken`, `gitHeadSha: "abc1234"` so `list_review_tasks` includes the item, `summary`, `nextStep`, `filesTouched: ["src/api/routes.ts"]`), and `submit_for_review` (with `fencingToken`, `summary`, `filesChanged: ["src/api/routes.ts"]`, and `verificationPacket`). On a second leased item, call `pause_for_external`, then `resume_from_external` on that `workItemId` with no fencing token, and confirm `GET /api/v1/work-items/:id` returns `workItem.status == "ready"` and `workItem.externalWait == null`. Optionally call `list_connected_workers` (`{"projectId":"$PROJECT_ID"}`). Save outputs to `$EVIDENCE_DIR/mcp-lifecycle.txt`.
- **Verify actor separation and independent review.**
  Call `record_review_finding` and `submit_review_verdict` with `$BUILDER_TOKEN` (expect `isError: true` or `FORBIDDEN` due to missing `reviews:write`, or test a builder with `reviews:write` to observe `ACTOR_SEPARATION_VIOLATION`). Next call `list_review_tasks` (`{"projectId":"$PROJECT_ID","focus":"code"}`) with `$REVIEWER_TOKEN` to confirm `$WORK_ITEM_ID` is listed, call `claim_review` (`{"workItemId":"$WORK_ITEM_ID","focus":"code","reviewedSha":"abc1234"}`) to capture `leaseId`, then call `record_review_finding` (`reviewLeaseId: "$LEASE_ID"`, `verdict: "approved"`, `severity: "info"`, `body: "Verified via MCP."`) **before** `submit_review_verdict` (`reviewLeaseId: "$LEASE_ID"`, `focus: "code"`, `isAdvisory: false`, `verdict: "pass"`, `reviewedSha: "abc1234"`, `summary: "Verified via MCP."`), because `submit_review_verdict` consumes the review lease.
- **Verify UI and REST side effects.**
  Query `GET $BASE_URL/api/v1/work-items/$WORK_ITEM_ID` into `$EVIDENCE_DIR/mcp-work-item.json`, confirm `workItem.status == "in_review"`, `checkpoints` has 1 entry, `reviewFindings` has 1 entry, `reviewVerdicts` has 1 entry, and `artifactUris` includes the R2 `verification-` key. Open `$BASE_URL` with `browser_subagent`, click `MCP lifecycle smoke task` in `In Review`, and confirm the checkpoint, review finding, and `in_review` badge render.

## Gotchas

- `/mcp` requires `Accept: application/json, text/event-stream` on every `POST` request and may return `text/event-stream` (`event: message` + `data: {...}`) rather than plain `application/json`.
- `POST /api/v1/actors` returns the plaintext Bearer `token` once in the creation response; it cannot be recovered later because only `token_hash` (SHA-256) is stored.
- `filesChanged` matching `trustBoundaryGlobs` (`src/auth/**`, `migrations/**`) routes `submit_for_review` to `awaiting_human_approval` instead of `in_review`. Keep test `filesChanged` outside those globs when verifying `in_review` directly.
