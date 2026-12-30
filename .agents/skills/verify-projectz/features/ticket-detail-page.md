# Full-detail ticket page

The Full-Detail Ticket Page renders a dedicated permanent route at `/tickets/:idOrKey` with inline editing for title, specification, and acceptance criteria, one-click permalink copying, chronological State Trajectory visualization, interactive XState statechart inspection, grouped review verdicts, and R2 media previews.

## Sub-features

- `ticket-route` resolves `/tickets/:itemKey` or `/tickets/:workItemId` directly on reload and via `Open full page` inside `WorkItemDialog`.
- `ticket-permalink` copies the canonical `/tickets/<ITEM_KEY>` URL and shows a confirmation toast.
- `ticket-edit` updates title, specification Markdown, and acceptance criteria inline via `Edit Content` and persists changes to `PATCH /api/v1/work-items/:id`.
- `ticket-sidebar` updates `Status`, `Priority`, `Lane`, and `Labels` from the ticket details sidebar.
- `ticket-inspector-sections` renders `State Trajectory`, `Statechart Inspector`, `Verification Packet & Artifacts`, `Review Verdicts & Findings`, R2 `Screenshots & Media (<count>)`, and `Checkpoint Timeline`.

## How to get to it (user POV)

- Open `$BASE_URL/tickets/CORE-3` directly in the browser.
- Click any work-card button on `Board` to open `WorkItemDialog`, then click `Open full page`.
- Click `Back to Execution Board` (or browser Back) to return to the active workspace tab.

## Driving it with browser_subagent and curl

Preconditions:

- Isolated instance is running, `verify-env.sh doctor "$RUN_ID"` passed, and `CORE` demo data is seeded (`verify-env.sh seed "$RUN_ID"`).

- **Open ticket page directly.** Navigate to `$BASE_URL/tickets/CORE-3` with `browser_subagent`. Confirm heading `Implement Streamable HTTP MCP server tools` renders alongside breadcrumbs (`CORE`, `CORE-3`), `Copy Link`, `Edit Content`, `State Trajectory`, and `Statechart Inspector`.
- **Copy permalink.** Click `Copy Link` and confirm toast `Permanent link copied` appears.
- **Edit specification and acceptance criteria inline.** Click `Edit Content`, append a line to `Specification Markdown`, add a line to `Acceptance Criteria (one per line)`, and click `Save Changes`. Confirm the updated text renders immediately and persists after a full browser reload.
- **Cross-check REST state and capture proof.** Save the verified screenshot to `$EVIDENCE_DIR/ticket-detail.png` and verify persisted content via REST.
  ```bash
  curl -fsS "$BASE_URL/api/v1/work-items/CORE-3" | tee "$EVIDENCE_DIR/ticket-detail-after.json"
  ```
  Confirm `workItem.specMarkdown` and `workItem.acceptanceCriteria` match the edited UI values.

## Gotchas

- `Status` select in the sidebar disables manual overrides while the item holds an active lease (`leased` or `in_progress`) or is in a terminal status (`done`, `canceled`); it stays enabled in `quarantined` and `awaiting_human_approval` for human actors.
- `Copy Link` uses `navigator.clipboard.writeText`, which requires a secure origin (`http://127.0.0.1` or `https://`); headless contexts without clipboard permission trigger the fallback copy path or error toast.
