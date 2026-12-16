# Execution board

The Execution Board lets an operator seed the `CORE` demo workspace, filter cards across six Kanban columns, create new work items, and inspect item context and checkpoints across page reloads.

## Sub-features

- `board-seed` loads the 8-item `CORE` demo project from the empty state.
- `board-filter` narrows visible Kanban cards by key, title, actor, status, type, or label.
- `board-create` creates a new work item through the `Create Work Item` dialog and validates required fields.
- `board-inspect` opens `WorkItemDialog` with specification, acceptance criteria, budget utilization, and checkpoint timeline.
- `board-persist` confirms newly created items survive a full browser reload and appear in the REST board endpoint.

## How to get to it (user POV)

- Open `$BASE_URL` in a browser (defaults to the `Board` tab inside `Control plane sections`).
- Click the `Board` tab in the `Control plane sections` navigation bar from another view.
- Click `Load Demo Data` in the empty state or top header when `DEV_BYPASS_AUTH=true`.
- Click `New Work Item` on the Execution Board header.
- Click any work-card title button on the board.

## Driving it with browser_subagent and curl

Preconditions:

- Isolated instance is running and `verify-env.sh doctor "$RUN_ID"` passed.
- No project exists yet in the fresh `--persist-to` state directory.

- **Seed from empty state.** Open `$BASE_URL` with `browser_subagent`. Confirm heading `No Projects Found` and button `Load Demo Data` appear, then click `Load Demo Data`. Heading `Execution Board` renders, the `Project` combobox selects `CORE — Agent PM Core`, the header shows `Live WS`, and the status banner reads `Seeded CORE demo project with 8 DAG work items, approval gate, R2 packet, and quarantined incident.`
- **Verify seeded columns.** Inspect the six column headings (`Backlog / Blocked`, `Ready`, `Leased / In Progress`, `In Review`, `Awaiting Approval`, `Quarantined / Done`) and summary pills (`Ready: 0`, `Active: 2`, `Blocked: 2`, `Done: 1`). Confirm `CORE-2` is in `Awaiting Approval` and `CORE-8` is in `Quarantined / Done`.
- **Filter cards.** Fill the `searchbox` with placeholder `Filter by key, title, agent, or label…` with `CORE-2`. Only the `CORE-2` card remains visible; clear the searchbox to restore all 8 cards.
- **Create a work item.** Click button `New Work Item` to open dialog `Create Work Item`. Fill `Title *` with `Verify board persistence`, `Specification Markdown *` with `End-to-end verification item created through the Execution Board dialog.`, `Acceptance Criteria (one per line)` with `Persists across reload`, and `Labels (comma-separated)` with `qa, verify`. Click `Create Work Item`.
- **Confirm immediate update and reload persistence.** Confirm a status banner reports `Created CORE-9: Verify board persistence` and `CORE-9` appears under `Ready` (`Ready: 1`). Reload the browser page, confirm `CORE-9` remains in `Ready`, then click the `Verify board persistence` card button to open `WorkItemDialog` and verify `Specification` and `Acceptance Criteria` render. Click `Close`.
- **Cross-check REST state and capture proof.** Save the verified browser screenshot to `$EVIDENCE_DIR/execution-board.png` and query the board API with `curl`.
  ```bash
  PROJECT_ID=$(curl -fsS "$BASE_URL/api/v1/projects" | jq -r '.projects[0].id')
  curl -fsS "$BASE_URL/api/v1/projects/$PROJECT_ID/board" | tee "$EVIDENCE_DIR/board-after.json"
  ```
  Confirm `board-after.json` contains `itemKey == "CORE-9"` with `status == "ready"` and `countsByStatus.ready == 1`.

## Gotchas

- The board filter input matches `role="searchbox"` and placeholder `Filter by key, title, agent, or label…`, while label-based lookup (`Filter work items`) does not resolve against `@ui-sdk/solid`'s wrapped input.
- `CORE` starts with `0` items in `Ready` (`Ready: 0`), so verifying a ready item on the board requires creating one (`CORE-9`) or resetting `CORE-8`.
- `Create Work Item` uses `noValidate` on `<form>`, so submitting with empty `Title *` or `Specification Markdown *` shows inline `FieldError` messages and a toast instead of browser native validation bubbles.
- If `projects` already exists in the run, the header `Load Demo Data` button is still visible in dev mode, while the `No Projects Found` empty state is not shown.
