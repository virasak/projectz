import { createMemo, For, Show } from "solid-js";
import {
  type BudgetHealthStatus,
  createSnapshotFromWorkItem,
  getAvailableEventSummaries,
  getBudgetHealth,
  getStatePath,
  getWorkItemStateMeta,
} from "../../../src/domain/state-machine";
import type { WorkItemDetail } from "../api";
import { StatusBadge } from "./StatusBadge";

interface StatechartInspectorProps {
  detail: WorkItemDetail;
}

const BUDGET_HEALTH_LABELS: Record<BudgetHealthStatus, string> = {
  within_budget: "Within Budget",
  warning: "Budget Warning",
  breached: "Budget Breached",
  final: "Terminal",
};

export function StatechartInspector(props: StatechartInspectorProps) {
  const derived = createMemo(() => {
    const item = props.detail.workItem;
    const unfinishedBlockersCount = props.detail.blockers.filter((b) => b.status !== "done").length;
    const pendingGatesCount = props.detail.approvalGates.filter(
      (g) => g.status === "pending"
    ).length;

    const snapshot = createSnapshotFromWorkItem({
      workItemId: item.id,
      projectId: item.projectId,
      itemKey: item.itemKey,
      type: item.type,
      status: item.status,
      budget: item.budget,
      attemptsUsed: item.attemptsUsed,
      fixRoundsUsed: item.fixRoundsUsed,
      turnsUsed: item.turnsUsed,
      costUsdUsed: item.costUsdUsed,
      activeLeaseActorId: item.activeLeaseActorId,
      activeFencingToken: item.activeFencingToken,
      leaseExpiresAt: item.leaseExpiresAt,
      externalWait: item.externalWait,
      trustBoundaryGlobs: props.detail.project.trustBoundaryGlobs,
    });

    const { lifecyclePath } = getStatePath(snapshot);
    const budgetHealth = getBudgetHealth(snapshot);
    const meta = getWorkItemStateMeta(snapshot);
    const tags = Array.from(snapshot.tags);
    const summaries = getAvailableEventSummaries(snapshot, {
      unfinishedBlockersCount,
      pendingGatesCount,
    });

    return { lifecyclePath, budgetHealth, meta, tags, summaries };
  });

  return (
    <section class="dialog-section statechart-inspector">
      <h2>Statechart Inspector</h2>

      <div class="statechart-grid">
        <div class="statechart-card">
          <div class="field-hint">Active State Path</div>
          <div class="inbox-meta">
            <code class="pill pill-neutral mono">{derived().lifecyclePath}</code>
            <span class="pill statechart-health" data-health={derived().budgetHealth}>
              {BUDGET_HEALTH_LABELS[derived().budgetHealth]}
            </span>
          </div>
          <p class="statechart-description">{derived().meta.description}</p>
        </div>

        <div class="statechart-card">
          <div class="field-hint">Active Tags</div>
          <Show
            when={derived().tags.length > 0}
            fallback={<p class="field-hint">No active tags</p>}
          >
            <div class="work-card-badges">
              <For each={derived().tags}>
                {(tag) => <span class="pill pill-lane mono">{tag}</span>}
              </For>
            </div>
          </Show>
        </div>
      </div>

      <div class="statechart-transitions-wrap">
        <div class="field-hint">Next Transitions ({derived().summaries.length})</div>
        <Show
          when={derived().summaries.length > 0}
          fallback={<p class="field-hint">Terminal state — no further transitions available.</p>}
        >
          <ul class="statechart-transitions">
            <For each={derived().summaries}>
              {(summary) => (
                <li class="statechart-transition-item" data-enabled={String(summary.enabled)}>
                  <div class="statechart-transition-head">
                    <div class="work-card-badges">
                      <strong>{summary.label}</strong>
                      <code class="pill pill-neutral mono">{summary.eventType}</code>
                    </div>
                    <span class="pill statechart-gate" data-enabled={String(summary.enabled)}>
                      {summary.enabled ? "Enabled" : "Guarded"}
                    </span>
                  </div>

                  <Show when={summary.targetStatuses.length > 0}>
                    <div class="statechart-targets">
                      <span class="field-hint">Targets:</span>
                      <For each={summary.targetStatuses}>
                        {(target) => <StatusBadge status={target} />}
                      </For>
                    </div>
                  </Show>

                  <Show when={!summary.enabled && summary.reason}>
                    {(reason) => <div class="statechart-reason">{reason()}</div>}
                  </Show>
                </li>
              )}
            </For>
          </ul>
        </Show>
      </div>
    </section>
  );
}
