import { createMemo, For, Show } from "solid-js";
import {
  type BudgetHealthStatus,
  createSnapshotFromWorkItem,
  getAvailableEventSummaries,
  getBudgetHealth,
  getStatePath,
  getWorkItemStateMeta,
  toActiveReviewLeaseContext,
} from "../../../src/domain/state-machine";
import type { WorkItemStatus } from "../../../src/domain/types";
import type { WorkItemDetail } from "../api";
import { buildStatechartPath, isPlainLeftClick } from "../router";
import { PILL_BASE, PILL_LANE, PILL_NEUTRAL, StatusBadge } from "./StatusBadge";
import { cx } from "./ui/classes";
import { CheckCircle2, Lock, Workflow } from "./ui/icons";

interface StatechartInspectorProps {
  detail: WorkItemDetail;
  nowMs?: number;
  onNavigateStatechart?: (status: WorkItemStatus) => void;
}

const BUDGET_HEALTH_LABELS: Record<BudgetHealthStatus, string> = {
  within_budget: "Within Budget",
  warning: "Budget Warning",
  breached: "Budget Breached",
  final: "Terminal",
};

const BUDGET_HEALTH_CLASSES: Record<BudgetHealthStatus, string> = {
  within_budget: "bg-status-done-bg text-status-done-fg",
  warning: "bg-status-approval-bg text-status-approval-fg",
  breached: "bg-status-quarantine-bg text-status-quarantine-fg",
  final: "bg-status-muted-bg text-status-muted-fg",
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
      activeReviewLeases: toActiveReviewLeaseContext(item.reviewLeases),
      nowMs: props.nowMs,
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
      nowMs: props.nowMs,
    });

    return { lifecyclePath, budgetHealth, meta, tags, summaries };
  });

  return (
    <section class="flex flex-col gap-3 rounded-lg border border-border-subtle bg-surface p-4">
      <div class="flex flex-wrap items-center justify-between gap-2">
        <h2 class="m-0 text-sm font-semibold text-text-primary">Statechart Inspector</h2>
        <a
          href={buildStatechartPath(props.detail.workItem.status)}
          class="inline-flex items-center gap-1.5 rounded-md border border-border-subtle bg-canvas px-2 py-1 text-xs font-medium text-text-secondary no-underline transition-colors hover:border-border-strong hover:bg-surface-muted hover:text-text-primary focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring"
          onClick={(event) => {
            if (!isPlainLeftClick(event) || !props.onNavigateStatechart) {
              return;
            }
            event.preventDefault();
            props.onNavigateStatechart(props.detail.workItem.status);
          }}
        >
          <Workflow class="size-3.5 shrink-0" aria-hidden="true" />
          <span>Full statechart</span>
        </a>
      </div>

      <div class="grid grid-cols-1 gap-3">
        <div class="flex min-w-0 flex-col gap-2 rounded-md border border-border-subtle bg-canvas p-3">
          <div class="text-xs font-medium text-text-muted">Active State Path</div>
          <div class="flex flex-wrap items-center gap-1.5">
            <code class={cx(PILL_NEUTRAL, "max-w-full break-all font-mono")}>
              {derived().lifecyclePath}
            </code>
            <span
              class={cx(PILL_BASE, BUDGET_HEALTH_CLASSES[derived().budgetHealth])}
              data-health={derived().budgetHealth}
            >
              {BUDGET_HEALTH_LABELS[derived().budgetHealth]}
            </span>
          </div>
          <p class="m-0 text-xs leading-relaxed text-text-secondary">
            {derived().meta.description}
          </p>
        </div>

        <div class="flex min-w-0 flex-col gap-2 rounded-md border border-border-subtle bg-canvas p-3">
          <div class="text-xs font-medium text-text-muted">Active Tags</div>
          <Show
            when={derived().tags.length > 0}
            fallback={<p class="m-0 text-xs text-text-muted">No active tags</p>}
          >
            <div class="flex flex-wrap gap-1.5">
              <For each={derived().tags}>
                {(tag) => <span class={cx(PILL_LANE, "font-mono")}>{tag}</span>}
              </For>
            </div>
          </Show>
        </div>
      </div>

      <div class="flex flex-col gap-2">
        <div class="text-xs font-medium text-text-muted">
          Next Transitions ({derived().summaries.length})
        </div>
        <Show
          when={derived().summaries.length > 0}
          fallback={
            <p class="m-0 text-xs text-text-muted">
              Terminal state — no further transitions available.
            </p>
          }
        >
          <ul class="m-0 flex list-none flex-col gap-2 p-0">
            <For each={derived().summaries}>
              {(summary) => (
                <li
                  class={cx(
                    "flex flex-col gap-1.5 rounded-md border p-2.5 text-xs transition-colors",
                    summary.enabled
                      ? "border-border-subtle bg-canvas"
                      : "border-border-subtle/70 bg-surface-muted/40 opacity-85"
                  )}
                  data-enabled={String(summary.enabled)}
                >
                  <div class="flex flex-wrap items-center justify-between gap-2">
                    <div class="flex flex-wrap items-center gap-1.5">
                      <strong class="font-semibold text-text-primary">{summary.label}</strong>
                      <code class={cx(PILL_NEUTRAL, "font-mono text-[11px]")}>
                        {summary.eventType}
                      </code>
                    </div>
                    <span
                      class={cx(
                        PILL_BASE,
                        "text-[11px]",
                        summary.enabled
                          ? "bg-status-done-bg text-status-done-fg"
                          : "bg-status-muted-bg text-status-muted-fg"
                      )}
                      data-enabled={String(summary.enabled)}
                    >
                      <Show
                        when={summary.enabled}
                        fallback={<Lock class="size-3" aria-hidden="true" />}
                      >
                        <CheckCircle2 class="size-3" aria-hidden="true" />
                      </Show>
                      {summary.enabled ? "Enabled" : "Guarded"}
                    </span>
                  </div>

                  <Show when={summary.targetStatuses.length > 0}>
                    <div class="flex flex-wrap items-center gap-1.5">
                      <span class="text-[11px] text-text-muted">Targets:</span>
                      <For each={summary.targetStatuses}>
                        {(target) => <StatusBadge status={target} />}
                      </For>
                    </div>
                  </Show>

                  <Show when={!summary.enabled && summary.reason}>
                    {(reason) => <div class="text-xs text-text-secondary">{reason()}</div>}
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
