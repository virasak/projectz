import { createMemo, For, Show } from "solid-js";
import { WORK_ITEM_STATUS_META } from "../../../../src/domain/state-machine";
import {
  buildWorkItemTrajectory,
  type TrajectoryDetailKind,
  type TrajectoryTone,
  type TrajectoryVisit,
} from "../../../../src/domain/trajectory";
import type { WorkItemDetail } from "../../api";
import { PILL_BASE, PILL_BOUNDARY, PILL_LANE, PILL_NEUTRAL, StatusBadge } from "../StatusBadge";
import { cx } from "../ui/classes";
import { ArrowDown } from "../ui/icons";
import { Timestamp } from "./Timestamp";

export interface StateTrajectoryProps {
  workItem: WorkItemDetail["workItem"];
  events: WorkItemDetail["events"];
  checkpoints: WorkItemDetail["checkpoints"];
  reviewVerdicts: WorkItemDetail["reviewVerdicts"];
  reviewFindings: WorkItemDetail["reviewFindings"];
  approvalGates: WorkItemDetail["approvalGates"];
  pullRequests: WorkItemDetail["pullRequests"];
  nowMs: number;
}

const TONE_SURFACE_CLASSES: Record<TrajectoryTone, string> = {
  neutral: "border-border-subtle bg-status-muted-bg/40",
  ready: "border-status-ready-fg/30 bg-status-ready-bg/45",
  active: "border-status-active-fg/30 bg-status-active-bg/50",
  review: "border-status-review-fg/30 bg-status-review-bg/45",
  approval: "border-status-approval-fg/30 bg-status-approval-bg/50",
  done: "border-status-done-fg/30 bg-status-done-bg/45",
  danger: "border-status-quarantine-fg/35 bg-status-quarantine-bg/45",
};

const TONE_CURRENT_RING_CLASSES: Record<TrajectoryTone, string> = {
  neutral: "border-border-strong ring-2 ring-status-muted-fg/35",
  ready: "border-status-ready-fg/60 ring-2 ring-status-ready-fg/40",
  active: "border-status-active-fg/60 ring-2 ring-status-active-fg/45",
  review: "border-status-review-fg/60 ring-2 ring-status-review-fg/45",
  approval: "border-status-approval-fg/60 ring-2 ring-status-approval-fg/45",
  done: "border-status-done-fg/60 ring-2 ring-status-done-fg/40",
  danger: "border-status-quarantine-fg/65 ring-2 ring-status-quarantine-fg/45",
};

const TONE_BADGE_CLASSES: Record<TrajectoryTone, string> = {
  neutral: "bg-status-muted-bg text-status-muted-fg",
  ready: "bg-status-ready-bg text-status-ready-fg",
  active: "bg-status-active-bg text-status-active-fg",
  review: "bg-status-review-bg text-status-review-fg",
  approval: "bg-status-approval-bg text-status-approval-fg",
  done: "bg-status-done-bg text-status-done-fg",
  danger: "bg-status-quarantine-bg text-status-quarantine-fg",
};

const DETAIL_KIND_LABELS: Record<TrajectoryDetailKind, string> = {
  checkpoint: "Checkpoint",
  review_verdict: "Verdict",
  review_finding: "Finding",
  approval_gate: "Gate",
  external_wait: "External Wait",
  lease_expiry: "Lease Expired",
  quarantine_reset: "Reset",
  pr_event: "PR",
};

function formatCompactDuration(visit: TrajectoryVisit): string {
  if (visit.isCurrent && !visit.isTerminal) {
    return `Active · ${visit.durationLabel}`;
  }
  if (visit.isCurrent && visit.isTerminal) {
    return "Terminal";
  }
  return visit.durationLabel;
}

function formatDetailDuration(visit: TrajectoryVisit): string {
  if (visit.isCurrent && !visit.isTerminal) {
    return `Active · ${visit.durationLabel}`;
  }
  if (visit.isCurrent && visit.isTerminal) {
    return "Terminal";
  }
  return `Duration: ${visit.durationLabel}`;
}

export function StateTrajectory(props: StateTrajectoryProps) {
  const trajectory = createMemo(() =>
    buildWorkItemTrajectory({
      workItem: props.workItem,
      events: props.events,
      checkpoints: props.checkpoints,
      reviewVerdicts: props.reviewVerdicts,
      reviewFindings: props.reviewFindings,
      approvalGates: props.approvalGates,
      pullRequests: props.pullRequests,
      nowMs: props.nowMs,
    })
  );

  return (
    <section class="flex min-w-0 flex-col gap-3.5 rounded-xl border border-border-subtle bg-surface p-4 sm:p-5">
      <div class="flex flex-wrap items-center justify-between gap-2">
        <h2 class="m-0 text-base font-semibold text-text-primary">State Trajectory</h2>
        <div class="flex flex-wrap items-center gap-1.5">
          <span class={cx(PILL_NEUTRAL, "tabular-nums")}>
            {trajectory().stepCount} {trajectory().stepCount === 1 ? "step" : "steps"}
          </span>
          <span class={cx(PILL_NEUTRAL, "font-mono tabular-nums")}>
            Total: {trajectory().totalDurationLabel}
          </span>
          <Show when={trajectory().hasReworkLoop}>
            <span class={cx(PILL_BOUNDARY, "tabular-nums")}>
              {trajectory().reentryCount}{" "}
              {trajectory().reentryCount === 1 ? "re-entry" : "re-entries"}
            </span>
          </Show>
          <Show when={trajectory().isPartialHistory}>
            <span
              class={PILL_NEUTRAL}
              title="Some lifecycle events were reconstructed from current state or legacy records"
            >
              Partial history
            </span>
          </Show>
        </div>
      </div>

      <ol aria-label="State trajectory" class="m-0 flex list-none flex-col p-0">
        <For each={trajectory().visits}>
          {(visit) => {
            const tone = WORK_ITEM_STATUS_META[visit.status].tone;
            return (
              <li
                aria-current={visit.isCurrent ? "step" : undefined}
                data-trajectory-step={String(visit.stepNumber)}
                data-trajectory-status={visit.status}
                class="min-w-0"
              >
                <div class="grid grid-cols-1 sm:grid-cols-[220px_minmax(0,1fr)] sm:gap-x-4">
                  <div class="flex min-w-0 flex-col">
                    <div
                      class={cx(
                        "flex min-w-0 shrink-0 flex-col gap-2 rounded-lg border p-3",
                        TONE_SURFACE_CLASSES[tone],
                        visit.isCurrent && TONE_CURRENT_RING_CLASSES[tone]
                      )}
                    >
                      <div class="flex flex-wrap items-center gap-1">
                        <span class="rounded bg-surface/80 px-1.5 py-0.5 font-mono text-[11px] font-semibold tabular-nums text-text-secondary">
                          #{visit.stepNumber}
                        </span>
                        <Show when={visit.isStart}>
                          <span class={cx(PILL_NEUTRAL, "px-1.5 py-0.5 text-[11px]")}>Start</span>
                        </Show>
                        <Show when={visit.isCurrent}>
                          <span class={cx(PILL_LANE, "px-1.5 py-0.5 text-[11px]")}>Current</span>
                        </Show>
                        <Show when={visit.visitNumber > 1}>
                          <span class={cx(PILL_BOUNDARY, "px-1.5 py-0.5 text-[11px] tabular-nums")}>
                            Visit {visit.visitNumber}
                          </span>
                        </Show>
                        <Show when={visit.hasInferredEntry}>
                          <span
                            class={cx(PILL_NEUTRAL, "px-1.5 py-0.5 text-[11px]")}
                            title="Entry state or timestamp was inferred from available records"
                          >
                            Inferred
                          </span>
                        </Show>
                      </div>

                      <div class="min-w-0">
                        <StatusBadge status={visit.status} />
                      </div>

                      <div class="text-xs font-medium tabular-nums text-text-secondary">
                        {formatCompactDuration(visit)}
                      </div>
                    </div>

                    <Show when={!visit.isCurrent}>
                      <div
                        aria-hidden="true"
                        class="hidden flex-1 flex-col items-center py-1 sm:flex"
                      >
                        <span class="min-h-4 w-px flex-1 bg-border-strong" />
                        <ArrowDown class="-mt-1 size-4 shrink-0 text-text-muted" />
                      </div>
                    </Show>
                  </div>

                  <div class="mt-2 flex min-w-0 flex-col gap-2.5 rounded-lg border border-border-subtle bg-canvas p-3 sm:mt-0 sm:mb-3 sm:p-3.5">
                    <div class="flex flex-wrap items-center gap-1.5">
                      <span class="break-words text-sm font-semibold text-text-primary">
                        {visit.triggerLabel}
                      </span>
                      <Show when={visit.reason}>
                        {(reason) => (
                          <span class={cx(PILL_NEUTRAL, "break-words text-[11px]")}>
                            {reason()}
                          </span>
                        )}
                      </Show>
                      <Show when={visit.eventCount > 1}>
                        <span class={cx(PILL_NEUTRAL, "font-mono text-[11px] tabular-nums")}>
                          {visit.eventCount} events
                        </span>
                      </Show>
                    </div>

                    <div class="flex flex-wrap items-center gap-x-2.5 gap-y-1.5 text-xs text-text-muted">
                      <span>
                        Entered <Timestamp iso={visit.enteredAt} />
                      </span>
                      <Show when={visit.exitedAt}>
                        {(exitedAt) => (
                          <span>
                            Exited <Timestamp iso={exitedAt()} />
                          </span>
                        )}
                      </Show>
                      <span class={cx(PILL_NEUTRAL, "font-mono text-[11px] tabular-nums")}>
                        {formatDetailDuration(visit)}
                      </span>
                      <For each={visit.actors}>
                        {(actor) => (
                          <span class={cx(PILL_NEUTRAL, "break-all font-mono text-[11px]")}>
                            {actor}
                          </span>
                        )}
                      </For>
                    </div>

                    <Show when={visit.details.length > 0}>
                      <ul class="m-0 flex list-none flex-col gap-2 border-t border-border-subtle p-0 pt-2.5">
                        <For each={visit.details}>
                          {(detail) => (
                            <li class="flex min-w-0 flex-col gap-1 rounded-md border border-border-subtle bg-surface p-2.5 text-xs">
                              <div class="flex flex-wrap items-center gap-1.5">
                                <span
                                  class={cx(
                                    PILL_BASE,
                                    "rounded-md px-1.5 py-0.5 text-[11px]",
                                    TONE_BADGE_CLASSES[detail.tone]
                                  )}
                                >
                                  {DETAIL_KIND_LABELS[detail.kind]}
                                </span>
                                <Show when={detail.badge}>
                                  {(badge) => (
                                    <span
                                      class={cx(
                                        PILL_NEUTRAL,
                                        "px-1.5 py-0.5 font-mono text-[11px]"
                                      )}
                                    >
                                      {badge()}
                                    </span>
                                  )}
                                </Show>
                                <Show when={detail.actorId}>
                                  {(actorId) => (
                                    <span
                                      class={cx(
                                        PILL_NEUTRAL,
                                        "break-all px-1.5 py-0.5 font-mono text-[11px]"
                                      )}
                                    >
                                      {actorId()}
                                    </span>
                                  )}
                                </Show>
                                <span class="text-[11px] text-text-muted">
                                  <Timestamp iso={detail.timestamp} />
                                </span>
                              </div>
                              <div class="break-words font-medium text-text-primary">
                                {detail.title}
                              </div>
                              <Show when={detail.subtitle}>
                                {(subtitle) => (
                                  <div class="break-words text-xs text-text-secondary">
                                    {subtitle()}
                                  </div>
                                )}
                              </Show>
                              <Show when={detail.meta.length > 0}>
                                <div class="flex flex-wrap items-center gap-1 pt-0.5">
                                  <For each={detail.meta}>
                                    {(entry) => (
                                      <span
                                        class={cx(
                                          PILL_NEUTRAL,
                                          "break-all px-1.5 py-0.5 font-mono text-[11px]"
                                        )}
                                      >
                                        {entry}
                                      </span>
                                    )}
                                  </For>
                                </div>
                              </Show>
                            </li>
                          )}
                        </For>
                      </ul>
                    </Show>
                  </div>
                </div>

                <Show when={!visit.isCurrent}>
                  <div aria-hidden="true" class="flex flex-col items-center justify-center py-1 sm:hidden">
                    <span class="h-3 w-px bg-border-strong" />
                    <ArrowDown class="-mt-1 size-4 shrink-0 text-text-muted" />
                  </div>
                </Show>
              </li>
            );
          }}
        </For>
      </ol>
    </section>
  );
}
