# Dependency DAG

The Dependency DAG view visualizes layered topological work-item relationships, highlights the critical path, computes downstream unlock counts, and lets operators add or remove blocking edges with server-side cycle rejection.

## Sub-features

- `dag-render` renders the layered SVG graph, critical path summary, and topological table.
- `dag-add-edge` links a blocker item to a downstream blocked item via `Manage Dependencies`.
- `dag-cycle-reject` blocks cyclic edges on the server and displays an inline error alert.
- `dag-remove-edge` removes an existing blocker edge from the topological table.
- `dag-inspect` opens `WorkItemDialog` when clicking an SVG node or table item button.

## How to get to it (user POV)

- Click the `Dependency DAG` tab in `Control plane sections`.
- Click any node in the `Project dependency graph` SVG or press `Enter` or `Space` while focused on it.
- Use the `Manage Dependencies` form (`Blocker (must finish first)`, `Blocked Item`, `Add Dependency`).
- Click `Remove` (`aria-label="Remove blocker <BLOCKER_KEY> from <BLOCKED_KEY>"`) inside `Topological dependency table`.

## Driving it with browser_subagent and curl

Preconditions:

- Isolated instance is running, `doctor` passed, and `CORE` demo data is seeded (`verify-env.sh seed "$RUN_ID"`).
- Create a fresh `ready` item (`CORE-9`) via `New Work Item` -> `Full form…` (with non-empty `Specification Markdown` and `Acceptance Criteria`) or `POST /api/v1/projects/$PROJECT_ID/work-items` if testing edge add/remove without mutating `CORE-1..CORE-8` dependencies.

- **Open Dependency DAG.** Click tab `Dependency DAG`. Heading `Dependency DAG` renders with subtitle `8 items · 5 edges · Critical path: CORE-1 -> CORE-2 -> CORE-6 -> CORE-7` (or `9 items` if `CORE-9` exists), `DAG zoom` segmented control (`Fit` / `100%`), SVG `Project dependency graph`, and `Topological dependency table`.
- **Add a blocking edge.** Under `Manage Dependencies`, open select `Blocker (must finish first)` and choose `CORE-4`, open select `Blocked Item` and choose `CORE-9`, then click `Add Dependency`. A success banner reads `Added dependency CORE-4 -> CORE-9` and `CORE-9` transitions to `Blocked` (`L1`) in `Topological dependency table`.
- **Verify cycle rejection.** Open `Blocker (must finish first)` and select `CORE-7`, open `Blocked Item` and select `CORE-1`, then click `Add Dependency`. A `role="alert"` error banner appears inside `Manage Dependencies` rejecting the cycle, and `dag.edges` does not gain `CORE-7 -> CORE-1`.
- **Remove the added edge.** In `Topological dependency table`, locate row `CORE-9` and click button `Remove blocker CORE-4 from CORE-9`. A success banner reads `Removed dependency CORE-4 -> CORE-9`, and `CORE-9` returns to `L0` with `None` under `Blockers` and status `Ready`.
- **Inspect node and capture proof.** Click SVG node `CORE-2: Enforce RS256 Cloudflare Access JWT verification, Awaiting Approval, unlocks 2 items` to open `WorkItemDialog`, verify `Dependencies` lists `CORE-1` under `Blocked By` and `CORE-6` under `Unlocks`, then click `Close`. Save the screenshot to `$EVIDENCE_DIR/dependency-dag.png` and query the DAG endpoint.
  ```bash
  PROJECT_ID=$(curl -fsS "$BASE_URL/api/v1/projects" | jq -r '.projects[0].id')
  curl -fsS "$BASE_URL/api/v1/projects/$PROJECT_ID/dag" | tee "$EVIDENCE_DIR/dag-after.json"
  ```

## Gotchas

- Do not remove the 5 seeded edges (`CORE-1 -> CORE-2`, `CORE-1 -> CORE-3`, `CORE-2 -> CORE-6`, `CORE-3 -> CORE-7`, `CORE-6 -> CORE-7`) unless restoring them before other recipes run. Assert against `dag-after.json` counts after mutations.
- Both selects use custom `@ui-sdk/solid/select` triggers rather than native `<select>` elements; click the trigger to open the listbox, then click the matching option.
- The `Remove` button's visible text is `Remove` on every row; target it by its unique `aria-label` (`Remove blocker <BLOCKER_KEY> from <BLOCKED_KEY>`).
