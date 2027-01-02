# Execution board

The Execution Board lets an operator create projects, seed the `CORE` demo workspace, switch between seven Kanban columns and a sortable List table, filter cards by status/lane/search, drag unleased cards across valid status transitions, create new work items, and inspect item context across page reloads. Below 640px, cards and List rows compact to key, priority, status, and a two-line title. Desktop cards and rows show token counts (`<in> in · <out> out · <cached> cached`); model and effort are shown on `WorkItemDialog` / ticket sidebar and `Telemetry`.

## Sub-features

- `board-seed` loads the 8-item `CORE` demo project from the empty state.
- `board-create-project` opens `Create Project` via `New Project` in the header and registers a project from the UI.
- `board-filter` narrows visible items by key, title, actor, status, type, lane, or label.
- `board-status-filter` filters by `All statuses`, `Open only`, or any of the 14 `WorkItemStatus` options (including `specifying` and `awaiting_spec_approval`) with live counts appended when `count > 0`.
- `board-list-view` toggles between `Board` and `List` (`?view=list`) with a 9-column work-items table (first six columns sortable).
- `board-dnd` drags unleased, non-terminal cards to valid target statuses derived from `getWorkItemCapabilities` and `getAllowedUpdateStatuses`; every drop opens `StatusMoveDialog` (with an optional reason and a terminal warning on `done` / `canceled`).
- `board-create` creates a new work item through the `Create Work Item` dialog and validates required fields.
- `board-inspect` opens `WorkItemDialog` on `Overview` (specification, acceptance criteria, budget utilization, and Tokens Used). The checkpoint timeline is on the `Activity` tab.
- `board-persist` confirms newly created items survive a full browser reload and appear in the REST board endpoint.

## How to get to it (user POV)

- Open `$BASE_URL` in a browser (defaults to the `Board` tab inside `Control plane sections`) or `$BASE_URL/?project=CORE&tab=board&view=list` for List view.
- Click the `Board` tab in the `Control plane sections` navigation bar from another view.
- Click `New Project` in the top header to create a new project (`projects:write` required).
- Toggle `Board` / `List` inside `Board display mode`.
- Click `Load Demo Data` in the empty state or sidebar footer when `DEV_BYPASS_AUTH=true`.
- Click `New Work Item` on the Execution Board header to open the creation menu (`Bug`, `Feature`, `Improvement` quick `backlog` brief dialogs, or `Full form…` for `Create Work Item`).
- Click any work-card title button (in `Board`) or item key/title button (in `List`).

## Driving it with browser_subagent and curl

Preconditions:

- Isolated instance is running and `verify-env.sh doctor "$RUN_ID"` passed.
- No project exists yet in the fresh `--persist-to` state directory.

- **Seed from empty state.** Open `$BASE_URL` with `browser_subagent`. Confirm heading `No Projects Found` and button `Load Demo Data` appear, then click `Load Demo Data`. Heading `Execution Board` renders, the `Project` combobox selects `CORE — Agent PM Core`, the header shows `Live WS`, and the status banner reads `Seeded CORE demo project with 8 DAG work items, approval gate, R2 verification packet, and quarantined incident.`
- **Verify seeded columns.** Inspect the seven column headings in left-to-right order (`Backlog / Blocked`, `Awaiting Approval`, `Specifying`, `Ready`, `Active / Waiting`, `In Review`, `Quarantined / Done`) and summary pills (`Ready: 0`, `Active: 2`, `Blocked: 2`, `Done: 1`). Confirm `CORE-2` is in `Awaiting Approval` and `CORE-8` is in `Quarantined / Done`.
- **Filter cards and statuses.** Fill the `searchbox` with placeholder `Filter by key, title, agent, lane, or label…` with `CORE-2`. Only the `CORE-2` card remains visible; clear the searchbox to restore all 8 cards. Open `Filter by status`, select `Open only (7)`, confirm `CORE-1` (`done`) is hidden while active/open items remain, then reset to `All statuses`.
- **Switch to List view and sort.** Click `List` inside `Board display mode`, confirm the URL updates to `?project=CORE&tab=board&view=list` and a 9-column table renders (`Key`, `Title`, `Status`, `Priority`, `Lane`, `Type`, `Verdicts`, `Lease / Agent`, `Budget`). Click column header `Priority` or `Key` to toggle `aria-sort` between `ascending` and `descending`, then switch back to `Board`.
- **Create a work item.** Click `New Work Item` -> `Full form…` to open dialog `Create Work Item` (the `Bug`, `Feature`, and `Improvement` menu presets open quick `backlog` brief dialogs instead). Fill `Title *` with `Verify board persistence`, `Specification Markdown *` with `End-to-end verification item created through the Execution Board dialog.`, `Acceptance Criteria (one per line)` with `Persists across reload`, and `Labels (comma-separated)` with `qa, verify`. Click `Create Work Item`.
- **Test transition-driven drag-and-drop (optional).** Drag the newly created unleased `CORE-9` card (`ready`) over the `Backlog / Blocked` column drop target (`Backlog`), confirm invalid columns dim and `StatusMoveDialog` opens (`Move CORE-9 to Backlog?`), then click `Move to Backlog` (`Moved CORE-9 to Backlog`). From `ready`, `UPDATE_STATUS` only permits `blocked`, `quarantined`, `backlog`, `leased`, and `canceled` (not `done`). Restore `CORE-9` to `Ready` via drag-and-drop if continuing board persistence checks.
- **Test UI project creation (optional).** Click `New Project` in the header to open `Create Project`, fill `Project Key *` (e.g. `QAAPP`), `Project Name *`, and `Description (optional)`, and submit to confirm the new project becomes selected in the `Project` combobox and opens the `Get Started` tab.
- **Confirm immediate update and reload persistence.** Confirm a status banner reports `Created CORE-9: Verify board persistence` and `CORE-9` appears under `Ready` (`Ready: 1`). Reload the browser page, confirm `CORE-9` remains in `Ready`, then click the `Verify board persistence` card button to open `WorkItemDialog` and verify `Specification` and `Acceptance Criteria` render. Click `Close`.
- **Cross-check REST state and capture proof.** Save the verified browser screenshot to `$EVIDENCE_DIR/execution-board.png` and query the board API with `curl`.
  ```bash
  PROJECT_ID=$(curl -fsS "$BASE_URL/api/v1/projects" | jq -r '.projects[] | select(.key == "CORE") | .id')
  curl -fsS "$BASE_URL/api/v1/projects/$PROJECT_ID/board" | tee "$EVIDENCE_DIR/board-after.json"
  ```
  Confirm `board-after.json` contains `itemKey == "CORE-9"` with `status == "ready"` and `countsByStatus.ready == 1`.

## Gotchas

- The board filter input matches `role="searchbox"` and placeholder `Filter by key, title, agent, lane, or label…`, while label-based lookup (`Filter work items`) does not resolve against `@ui-sdk/solid`'s wrapped input.
- `CORE` starts with `0` items in `Ready` (`Ready: 0`), so verifying a ready item on the board or dragging an unleased `ready` item requires creating one (`CORE-9`) or resetting `CORE-8`.
- Cards holding an active lease (`leased` or `in_progress` with unexpired `leaseExpiresAt`) or in terminal statuses (`done`, `canceled`) do not render drag grips and cannot be dragged on the board.
- `Create Work Item` and `Create Project` use `noValidate` on `<form>`, so submitting with empty required fields shows inline `FieldError` messages and alerts instead of browser native validation bubbles.
- If `projects` already exists in the run, the sidebar-footer `Load Demo Data` button is still visible in dev mode, while the `No Projects Found` empty state is not shown.
