# Approval inbox

The Approval Inbox uses a master-detail layout (`Listbox` `Approval inbox` on the left, selected item reading pane on the right) so a human operator can review pending trust-boundary or manual approval gates with R2 verification packets, autonomous PM spec approvals (`awaitingSpecApprovalItems`), and quarantined work items.

## Sub-features

- `inbox-gate-render` displays pending approval gates with trust-boundary file matches, PR metadata, R2 `Commands Executed`, `Acceptance Criteria Verification`, `Latest Reviewer Verdicts`, and `Review Findings`.
- `inbox-gate-decide` approves a gate or requests changes with an optional `Decision Note`.
- `inbox-spec-approval` displays autonomous PM spec approvals (`Approve spec` / `Request changes`, gated by `canDecideSpecs` = `human` with `tasks:write`).
- `inbox-quarantine-render` displays quarantined items with budget meters, `Latest Reviewer Verdicts`, and `Checkpoint Runaway History`.
- `inbox-quarantine-reset` updates attempts/fix-round/turn/cost limits (with breach-aware defaults and blank-to-reset counters) and requeues a quarantined item to `ready`.
- `inbox-clear` displays the `Inbox Clear` empty state once all gates, spec approvals, and quarantines are resolved.

## How to get to it (user POV)

- Click the `Approval Inbox` tab in `Control plane sections` (shows a numeric badge when items need human action).
- Select an item in `listbox` `Approval inbox` (on narrow viewports `< lg`, click the item to open the reading pane and `Back to inbox` to return to the list).
- Click `Open ticket` in the reading pane header to open `WorkItemDialog`.
- Fill `Decision Note` and click `Approve Gate` or `Request Changes` on a pending gate card.
- Edit `New Max Attempts`, `New Max Fix Rounds`, `New Max Agent Turns`, or `New Max Cost USD` and click `Reset Quarantine Budget` on a quarantined card.

## Driving it with browser_subagent and curl

Preconditions:

- Isolated instance is running, `doctor` passed, and `CORE` demo data is seeded (`verify-env.sh seed "$RUN_ID"`).
- `Approval Inbox` badge starts at `2` (`CORE-2` pending `trust_boundary` gate and `CORE-8` `quarantined`).

- **Inspect trust-boundary gate (`CORE-2`).** Click tab `Approval Inbox`. Confirm heading `Human Review & Approval Inbox` shows `1 pending approval gate(s) · 0 spec approval(s) · 1 quarantined item(s)`. In `listbox` `Approval inbox`, `CORE-2` is selected by default (click it on `< lg` viewports to open the reading pane). Verify `trust_boundary` badge, matched file pills under `Trust-Boundary Matched Files` (`src/auth/jwt.ts`, `src/auth/cf-access.ts`, `src/auth/middleware.ts`), `Open PR #101 Diff`, `Open ticket`, `Verification Packet Summary`, `Commands Executed (3)`, `Acceptance Criteria Verification (3)`, and `Review Findings (1)`.
- **Approve the gate.** Fill `Decision Note` on `CORE-2` with `Verified RS256 JWKS handling and test receipts.` and click `Approve Gate`. Confirm banner `Approved gate for CORE-2`, the card leaves `Approval Inbox`, `CORE-8` auto-selects, and the `Approval Inbox` badge drops to `1`.
- **Inspect and reset quarantined item (`CORE-8`).** On `CORE-8`, verify `Checkpoint Runaway History (2)` and budget meters (`33 / 30` turns, `$2.30 / $2.00` spend). Defaults pre-fill `New Max Agent Turns` to `73` and `New Max Cost USD` to `5.30` (attempts `3`, fix rounds `3`). Keep or adjust `New Max Agent Turns` (`80`) and `New Max Cost USD` (`6.00`), then click `Reset Quarantine Budget`. Confirm banner `Reset quarantine budget and requeued CORE-8`.
- **Confirm clear inbox and Board state.** Confirm `Approval Inbox` now shows heading `Inbox Clear`. Switch to tab `Board` and confirm `CORE-2` moved to `In Review` and `CORE-8` moved to `Ready` (`Ready: 1`).
- **Cross-check REST state and capture proof.** Save the verified screenshot to `$EVIDENCE_DIR/approval-inbox.png` and query the inbox and board endpoints.
  ```bash
  PROJECT_ID=$(curl -fsS "$BASE_URL/api/v1/projects" | jq -r '.projects[] | select(.key == "CORE") | .id')
  curl -fsS "$BASE_URL/api/v1/projects/$PROJECT_ID/inbox" | tee "$EVIDENCE_DIR/inbox-after.json"
  curl -fsS "$BASE_URL/api/v1/projects/$PROJECT_ID/board" | tee "$EVIDENCE_DIR/board-after-inbox.json"
  ```
  Confirm `inbox-after.json` has `pendingGates: []`, `awaitingSpecApprovalItems: []`, and `quarantinedItems: []`.

## Gotchas

- Approving a `trust_boundary` gate moves `CORE-2` from `awaiting_human_approval` to `in_review` (ready for PR merge), not `done`.
- Clicking `Approve Gate` or `Request Changes` requires a `human` actor with `approvals:decide` scope; `DEV_BYPASS_AUTH=true` provides `Local Developer (human)` with `["*"]`.
- `InboxView` fetches R2 verification packets asynchronously from `GET /api/v1/artifacts/*`; wait for `Commands Executed` to render before screenshotting `CORE-2`.
