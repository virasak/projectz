# Full-detail ticket page

The Full-Detail Ticket Page renders a dedicated permanent route at `/tickets/:idOrKey` with the same five tabs as `WorkItemDialog`: `Overview`, `Reviews`, `Media`, `Activity`, and `State`. It includes inline editing for title, specification, and acceptance criteria, one-click permalink copying, runtime blocker/external-wait controls (`Declare blocker` / `Resume to Ready`), token/model/effort usage in the persistent right-hand sidebar and `Activity`, chronological State Trajectory and the XState statechart on `State`, grouped review verdicts, and R2 media previews.

## Sub-features

- `ticket-route` resolves `/tickets/:itemKey` or `/tickets/:workItemId` directly on reload and via `Open full page` inside `WorkItemDialog`.
- `ticket-permalink` copies the canonical `/tickets/<ITEM_KEY>` URL and shows a confirmation toast.
- `ticket-edit` updates title, specification Markdown, and acceptance criteria inline via `Edit Content` and persists changes through `POST /api/v1/work-items/:id/commands` (`update_work_item_metadata`).
- `ticket-sidebar` updates `Status`, `Priority`, `Brief`, `Lane`, and `Labels` from the ticket details sidebar (`Reset Quarantine Budget` appears when enabled).
- `ticket-inspector-sections` renders five tabs plus a persistent right-hand `TicketSidebar` (`Budget Utilization` and `Tokens Used` live in the sidebar on `/tickets/:idOrKey`, and inside `Overview` on `WorkItemDialog`). `Overview` includes `Specification & Acceptance Criteria` (`Acceptance Criteria (<count>)`), and runtime blocker/external-wait sections when applicable. `Reviews` includes `Verification Packet & Artifacts` and `Review Verdicts & Findings`. `Media` includes R2 `Screenshots & Media (<count>)`. `Activity` includes `Checkpoint Timeline` and per-run usage. `State` includes `State Trajectory` and `Statechart Inspector`. Note that tabs with counts (`Reviews`, `Media`, `Activity`) append the badge count to their accessible name.

## How to get to it (user POV)

- Open `$BASE_URL/tickets/CORE-3` directly in the browser.
- Click any work-card button on `Board` to open `WorkItemDialog`, then click `Open full page`.
- Click `Back to <TAB_TITLE>` (for example `Back to Execution Board` when coming from `Board`) or browser Back to return to the active workspace tab.

## Driving it with browser_subagent and curl

Preconditions:

- Isolated instance is running, `verify-env.sh doctor "$RUN_ID"` passed, and `CORE` demo data is seeded (`verify-env.sh seed "$RUN_ID"`).

- **Open ticket page directly.** Navigate to `$BASE_URL/tickets/CORE-3` with `browser_subagent`. Confirm heading `Implement Streamable HTTP MCP server tools` renders alongside breadcrumbs (`CORE`, `CORE-3`), `Copy Link`, `Edit Content`, and tabs `Overview`, `Reviews`, `Media`, `Activity`, and `State`. Click `State` and confirm `State Trajectory` and `Statechart Inspector` render.
- **Copy permalink.** Click `Copy Link` and confirm toast `Permanent link copied` appears.
- **Edit specification and acceptance criteria inline.** Click `Edit Content`, append a line to `Specification Markdown`, add a line to `Acceptance Criteria (one per line)`, and click `Save Changes`. Confirm the updated text renders immediately and persists after a full browser reload.
- **Cross-check REST state and capture proof.** Save the verified screenshot to `$EVIDENCE_DIR/ticket-detail.png` and verify persisted content via REST.
  ```bash
  curl -fsS "$BASE_URL/api/v1/work-items/CORE-3" | tee "$EVIDENCE_DIR/ticket-detail-after.json"
  ```
  Confirm `workItem.specMarkdown` and `workItem.acceptanceCriteria` match the edited UI values.

## Gotchas

- `Status` select in the sidebar disables manual overrides while the item holds an active lease (`leased`, `in_progress`, `specifying.claimed`, or `in_review.claimed` with an unexpired lease) or is in a terminal status (`done`, `canceled`); it stays enabled in `quarantined` and `awaiting_human_approval` for human actors.
- `Copy Link` uses `navigator.clipboard.writeText`, which requires a secure origin (`http://127.0.0.1` or `https://`); headless contexts without clipboard permission trigger the fallback copy path or error toast.
