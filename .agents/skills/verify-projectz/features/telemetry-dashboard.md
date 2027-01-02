# Telemetry dashboard

The Telemetry dashboard aggregates pass rate, fix-round averages, quarantine rate, total spend and turns, token/model/effort usage, connected worker/reviewer counts, a worker roster that defaults to online daemons, per-role actor metrics, and per-item budget utilization.

## Sub-features

- `telemetry-kpis` renders the five top KPI cards (`Pass Rate`, `Avg Fix Rounds`, `Quarantine Rate`, `Total Spend & Turns`, and `Connected Workers`).
- `telemetry-workers` renders the `Connected Worker Clients` roster (or empty CLI connection hints). It opens on the `Online` tab; `Offline` and `All` filter the same list in the browser. Rows show role (`builder`, `reviewer`, or `pm`), `reviewFocus`, `advisory` badge, runtime, model, effort, lane, and active jobs. Connected-worker totals stay project-wide.
- `telemetry-logs` opens `Worker Activity & Logs` in a right-hand drawer from `All Logs` (a row `Logs` button titles the drawer `Worker Logs — <clientName>` with inner `aria-label="Worker Activity & Logs"`). The drawer loads only while it is open.
- `telemetry-dispatch` supports operator `Pause Workers` / `Resume Workers` (`POST /api/v1/projects/:projectId/workers/pause` and `/resume`) and per-active-job `Stop` (`Force stop ${itemKey}?` -> `POST /api/v1/projects/:projectId/worker-jobs/stop`), gated by `projects:write`. It also displays CLI version-skew banners (`update CLI`) and marks unpriced runs.
- `telemetry-models` renders `Model & Effort Breakdown` grouped by runtime, model, and effort.
- `telemetry-roles` renders the `Actor Role Breakdown` table across human, builder, reviewer, and triage roles (`system` is not reported).
- `telemetry-items` renders `Per-Item Budget Utilization` meters and links each row to `WorkItemDialog`.
- `telemetry-api-parity` verifies UI figures match `GET /api/v1/projects/:projectId/telemetry` and `GET /api/v1/projects/:projectId/workers?includeDisconnected=true`.

## How to get to it (user POV)

- Click the `Telemetry` tab in `Control plane sections`.
- Click any work-item button in `Per-Item Budget Utilization` (for example `CORE-8 — Investigate flaky webhook signature retry loop`) to open `WorkItemDialog`.

## Driving it with browser_subagent and curl

Preconditions:

- Isolated instance is running, `doctor` passed, and `CORE` demo data is seeded (`verify-env.sh seed "$RUN_ID"`).

- **Open Telemetry tab.** Click tab `Telemetry`. Confirm heading `Agent Telemetry & Budget Dashboard` and subtitle showing `8 total work items · 2 active lease(s) · 1 pending gate(s) · 2 open PR(s)` (or updated counts if prior mutations ran).
- **Verify KPI cards and Connected Worker Clients.** Read `Pass Rate` (`50.0%` with `1 done · 1 quarantined` on fresh `CORE` seed), `Avg Fix Rounds`, `Quarantine Rate` (`12.5%` with `1 of 8 work item(s)`), `Total Spend & Turns`, and `Connected Workers`. Confirm the roster opens on tab `Online` (`aria-label` `Filter worker clients by status`) and shows either the CLI quickstart commands when empty or connected builder/reviewer rows with role, focus, advisory badges, model, effort, and active jobs. `Offline` and `All` are separate tabs. Click `All Logs` and confirm dialog `Worker Activity & Logs` opens.
- **Verify tables and drill into an item.** Confirm `Actor Role Breakdown` shows rows for `Builder Agent`, `Reviewer Agent`, `Triage Agent`, and `Human`. In `Per-Item Budget Utilization`, click `CORE-8 — Investigate flaky webhook signature retry loop` to open `WorkItemDialog`, confirm `33 / 30` turns and `$2.30 / $2.00` spend match the row, then click `Close`.
- **Cross-check REST telemetry and capture proof.** Save the verified screenshot to `$EVIDENCE_DIR/telemetry.png` and compare UI numbers against the API payloads.
  ```bash
  PROJECT_ID=$(curl -fsS "$BASE_URL/api/v1/projects" | jq -r '.projects[] | select(.key == "CORE") | .id')
  curl -fsS "$BASE_URL/api/v1/projects/$PROJECT_ID/telemetry" | tee "$EVIDENCE_DIR/telemetry-after.json"
  curl -fsS "$BASE_URL/api/v1/projects/$PROJECT_ID/workers?includeDisconnected=true" | tee "$EVIDENCE_DIR/workers-after.json"
  ```

## Gotchas

- `Pass Rate` uses `done / (done + quarantined + canceled)`, so `CORE` baseline (`1` done, `1` quarantined, `0` canceled) displays `50.0%`, while `Quarantine Rate` divides by `totalWorkItems` (`1 / 8 = 12.5%`).
- `telemetry-after.json` sums accepted checkpoints and active work-item rows; if you approve gates or reset quarantine beforehand, re-read the baseline counts from `telemetry-after.json` rather than assuming fresh-seed numbers.
