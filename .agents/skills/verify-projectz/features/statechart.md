# Full statechart

The `/statechart` page renders the complete interactive XState diagram and directory for `workItemMachine`, computed purely client-side from the domain state machine (`buildWorkItemStatechartGraph`). It shows all 28 nodes, 14 domain statuses, orthogonal `lifecycle` and `budgetHealth` regions, terminal `done` / `canceled` states, filterable event families, an inspector panel, and a `States` / `Transitions` directory table.

## Sub-features

- `statechart-diagram` renders `28 nodes · 14 statuses · 58/180 edges visible · 0 unresolved` by default with `Fit` / `100%` zoom controls and interactive bundled transition arrows.
- `statechart-filters` toggles 5 event family filters (`Primary lifecycle`, `Lease & review substates`, `Budget & self-loops` on by default; `Admin / status updates`, `Webhook transitions` off by default).
- `statechart-inspector` shows `Graph Overview` by default (with quick-jump buttons for all 14 domain statuses), node details (state path, tags, incoming/outgoing transitions) when a node is selected, and bundled edge details when a transition bundle is selected.
- `statechart-directory` switches between `States` and `Transitions` tables; clicking a row selects that node or edge bundle in both the SVG and inspector.
- `statechart-deeplink` resolves `/statechart?status=<WorkItemStatus>` to pre-select that status node and updates `?status=` via `replaceState` when clicking status nodes.

## How to get to it (user POV)

- Click the `Statechart` link in the sidebar footer (`aria-current="page"` when active).
- Click `Full statechart` inside `StatechartInspector` on `/tickets/:idOrKey` or `WorkItemDialog`.
- Navigate directly to `$BASE_URL/statechart` or `$BASE_URL/statechart?status=quarantined`.

## Driving it with browser_subagent

Preconditions:

- Isolated instance is running and `verify-env.sh doctor "$RUN_ID"` passed (no seeded project required for the graph itself).

- **Open `/statechart`.** Navigate to `$BASE_URL/statechart`. Confirm heading `Full Statechart`, summary text `28 nodes · 14 statuses · 58/180 edges visible · 0 unresolved`, `Statechart zoom` (`Fit` / `100%`), `Event family filters`, and `svg[role="group"]` (`Work item statechart diagram`). Capture `$EVIDENCE_DIR/statechart.png`.
- **Toggle event family filter.** Confirm `Primary lifecycle`, `Lease & review substates`, and `Budget & self-loops` have `aria-pressed="true"`, while `Admin / status updates` and `Webhook transitions` have `aria-pressed="false"`. Click `Admin / status updates` and confirm `aria-pressed="true"` and `121/180 edges visible`.
- **Select a node and inspect.** Click `Quarantined` under `Jump to lifecycle status` (or in the `States` directory). Confirm URL updates to `/statechart?status=quarantined` and the inspector shows `Quarantined`, tag `needsHumanAttention`, and incoming/outgoing transitions.
- **Select a transition bundle.** Switch `Directory view` to `Transitions`, click the first row button, and confirm the inspector shows `Transition Bundle (...)` (`[data-panel-kind="edge"]`). Click `Clear selection` to return to `Graph Overview`.
- **Verify zoom and deep link.** Select `100%` in `Statechart zoom`, then navigate to `$BASE_URL/statechart?status=in_review` and confirm the `in_review` node is pre-selected (`aria-pressed="true"`).

## Gotchas

- Container nodes (`Work Item`, `Running`, `Lifecycle`, `Review`, `Active`, `Specifying`, `In Review`, `Budget Health`) are rendered as `<g role="button">` behind leaf nodes, so prefer `[data-node-id="..."]` / `[data-bundle-key="..."]` or the inspector jump buttons and directory table over raw coordinate clicks.
- Clicking a non-domain node (such as `boot`, `within_budget`, `active.leased`, or `in_review.claimed`) strips `?status=` back to `/statechart`; invalid `?status=` values are ignored and show `Graph Overview`.
- Source: `web/src/views/StatechartView.tsx`, `web/src/components/statechart/StatechartDetailPanel.tsx`, `web/src/components/statechart/layout.ts`, `src/domain/statechart-graph.ts`.
