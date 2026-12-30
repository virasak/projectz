import { useActor } from "@xstate/solid";
import { createEffect, createMemo, createSignal, For, onSettled, Show, untrack } from "solid-js";
import {
  createSnapshotFromWorkItem,
  getWorkItemCapabilities,
  isActionEnabled,
  isSpecComplete,
  isTerminalWorkItemStatus,
  toActiveReviewLeaseContext,
  WORK_ITEM_STATUS_META,
} from "../../../src/domain/state-machine";
import {
  formatPrLabel,
  formatProviderDisplayName,
  getTrustBoundaryMatches,
  type ProjectRepositoryRecord,
  type ReviewFinding,
  type WorkItemStatus,
} from "../api";
import { validateAndBuildBudgetOverride } from "../lib/budgetReset";
import { copyTextToClipboard } from "../lib/clipboard";
import { createNowClock } from "../lib/clock";
import {
  collectDistinctModelEffortLabels,
  formatTokenBreakdownTitle,
  formatTokenCount,
} from "../lib/format";
import { workItemDialogMachine } from "../machines/workItemDialogMachine";
import { buildTicketPath, buildTicketPermalink, isPlainLeftClick, isSafeLinkUrl } from "../router";
import { MarkdownView } from "./MarkdownView";
import { QuarantineBudgetFields } from "./QuarantineBudgetFields";
import { StatechartInspector } from "./StatechartInspector";
import {
  BANNER_TONE_CLASSES,
  BudgetMeter,
  getProviderPillClass,
  getVerdictPillClass,
  LeaseCountdown,
  PILL_BASE,
  PILL_BOUNDARY,
  PILL_BRIEF,
  PILL_LANE,
  PILL_NEUTRAL,
  PriorityBadge,
  ReviewLeaseBadge,
  STATUS_PILL_CLASSES,
  StatusBadge,
} from "./StatusBadge";
import { Button } from "./ui/Button";
import { cx } from "./ui/classes";
import { Dialog, DialogClose } from "./ui/Dialog";
import { Field, FieldLabel, TextInput } from "./ui/Field";
import { AlertCircle, ExternalLink, Link2 } from "./ui/icons";
import { SegmentedControl, type SegmentedOption } from "./ui/SegmentedControl";
import { Select, type SelectOption } from "./ui/Select";
import { toast } from "./ui/Toast";

type SpecViewMode = "rendered" | "raw";

const SPEC_MODE_OPTIONS: readonly SegmentedOption<SpecViewMode>[] = [
  { value: "rendered", label: "Rendered" },
  { value: "raw", label: "Raw" },
];

interface WorkItemDialogProps {
  workItemId: string | null;
  repositories?: readonly ProjectRepositoryRecord[];
  canWriteTasks?: boolean;
  canApproveGates?: boolean;
  refreshNonce: number;
  onClose: () => void;
  onSelectWorkItem: (id: string) => void;
  onOpenFullPage?: (itemKey: string) => void;
  onMutated: (message: string) => Promise<void> | void;
}

export function WorkItemDialog(props: WorkItemDialogProps) {
  const canWriteTasks = () => props.canWriteTasks !== false;
  const canApproveGates = () => props.canApproveGates !== false;
  const [snapshot, send, actorRef] = useActor(workItemDialogMachine);
  const [specMode, setSpecMode] = createSignal<SpecViewMode>(
    (): SpecViewMode => (props.workItemId === null ? "rendered" : "rendered")
  );
  const [pendingTerminalStatus, setPendingTerminalStatus] = createSignal<WorkItemStatus | null>(
    null
  );

  const detail = () => snapshot.context.detail;
  const nowMs = createNowClock(() =>
    Boolean(
      props.workItemId &&
        (detail()?.workItem.leaseExpiresAt || (detail()?.workItem.reviewLeases ?? []).length > 0)
    )
  );
  const error = () => snapshot.context.error;
  const decisionNote = () => snapshot.context.decisionNote;
  const maxAttemptsInput = () => snapshot.context.maxAttemptsInput;
  const maxFixRoundsInput = () => snapshot.context.maxFixRoundsInput;
  const maxTurnsInput = () => snapshot.context.maxTurnsInput;
  const maxCostInput = () => snapshot.context.maxCostInput;
  const loading = () => snapshot.matches("loading");
  const actionBusy = () =>
    snapshot.matches("submittingGateDecision") ||
    snapshot.matches("resettingQuarantine") ||
    snapshot.matches("resumingExternal") ||
    snapshot.matches("updatingStatus");

  onSettled(() => {
    const subMutated = actorRef.on("MUTATED", (event) => {
      setPendingTerminalStatus(null);
      void props.onMutated(event.message);
    });
    const subError = actorRef.on("NOTIFY_ERROR", (event) => {
      toast.error(event.title, { description: event.description });
    });
    return () => {
      subMutated.unsubscribe();
      subError.unsubscribe();
    };
  });

  createEffect(
    () => props.workItemId,
    (id) => {
      setPendingTerminalStatus(null);
      send({ type: "OPEN", workItemId: id });
    }
  );

  let prevRefreshNonce = untrack(() => props.refreshNonce);
  createEffect(
    () => props.refreshNonce,
    (nonce) => {
      if (nonce === prevRefreshNonce) {
        return;
      }
      prevRefreshNonce = nonce;
      if (props.workItemId !== null) {
        send({ type: "REFRESH", workItemId: props.workItemId });
      }
    }
  );

  const item = () => detail()?.workItem ?? null;
  const allowedActions = createMemo(() => detail()?.allowedActions ?? []);
  const resetInputs = () => ({
    maxAttempts: maxAttemptsInput(),
    maxFixRounds: maxFixRoundsInput(),
    maxAgentTurns: maxTurnsInput(),
    maxCostUsd: maxCostInput(),
  });
  const resetValidation = createMemo(() => {
    const currentItem = item();
    if (!currentItem) {
      return null;
    }
    return validateAndBuildBudgetOverride(currentItem, resetInputs());
  });

  const statusCapabilities = createMemo(() => {
    const currentDetail = detail();
    if (!currentDetail) {
      return null;
    }
    const currentItem = currentDetail.workItem;
    const machineSnapshot = createSnapshotFromWorkItem({
      workItemId: currentItem.id,
      projectId: currentItem.projectId,
      itemKey: currentItem.itemKey,
      type: currentItem.type,
      status: currentItem.status,
      budget: currentItem.budget,
      attemptsUsed: currentItem.attemptsUsed,
      fixRoundsUsed: currentItem.fixRoundsUsed,
      turnsUsed: currentItem.turnsUsed,
      costUsdUsed: currentItem.costUsdUsed,
      activeLeaseActorId: currentItem.activeLeaseActorId,
      activeFencingToken: currentItem.activeFencingToken,
      leaseExpiresAt: currentItem.leaseExpiresAt,
      activeReviewLeases: toActiveReviewLeaseContext(currentItem.reviewLeases),
      nowMs: nowMs(),
      externalWait: currentItem.externalWait,
      trustBoundaryGlobs: [...currentDetail.project.trustBoundaryGlobs],
    });
    return getWorkItemCapabilities(machineSnapshot, {
      nowMs: nowMs(),
      specComplete: isSpecComplete(currentItem),
    });
  });

  const statusTargetList = createMemo<WorkItemStatus[]>(() => {
    if (!canWriteTasks() || !isActionEnabled(allowedActions(), "UPDATE_STATUS")) {
      return [];
    }
    const currentItem = item();
    const caps = statusCapabilities();
    if (!currentItem || !caps || caps.hasActiveLease) {
      return [];
    }
    return caps.statusTargets.filter((status) => status !== currentItem.status);
  });

  const canMoveStatus = createMemo(() => statusTargetList().length > 0);

  const statusOptions = createMemo<SelectOption[]>(() => {
    const currentItem = item();
    if (!currentItem) {
      return [];
    }
    return [currentItem.status, ...statusTargetList()].map((status) => ({
      value: status,
      label: WORK_ITEM_STATUS_META[status].label,
    }));
  });

  const handleStatusSelect = (nextValue: string) => {
    if (!canMoveStatus() || actionBusy()) {
      return;
    }
    const target = statusTargetList().find((status) => status === nextValue);
    if (!target) {
      return;
    }
    if (isTerminalWorkItemStatus(target)) {
      setPendingTerminalStatus(target);
      return;
    }
    setPendingTerminalStatus(null);
    send({ type: "CHANGE_STATUS", status: target });
  };

  const confirmTerminalStatus = () => {
    const target = pendingTerminalStatus();
    if (!canMoveStatus() || !target || actionBusy()) {
      return;
    }
    send({ type: "CHANGE_STATUS", status: target });
  };

  const handleCopyLink = async () => {
    const currentItem = item();
    if (!currentItem) {
      return;
    }
    const url = detail()?.permalink || buildTicketPermalink(currentItem.itemKey);
    const copied = await copyTextToClipboard(url);
    if (copied) {
      toast.success("Permanent link copied", { description: url });
    } else {
      toast.error("Failed to copy link", {
        description: "Clipboard access was denied.",
      });
    }
  };

  const pendingGates = createMemo(
    () => detail()?.approvalGates.filter((g) => g.status === "pending") ?? []
  );
  const modelEffortLabels = createMemo(() =>
    collectDistinctModelEffortLabels(detail()?.usageEvents ?? [])
  );

  const canDecideGates = () =>
    canApproveGates() && isActionEnabled(allowedActions(), "DECIDE_APPROVAL_GATE");

  const groupedReviewFindings = createMemo(() => {
    const currentDetail = detail();
    const verdictIds = new Set(currentDetail?.reviewVerdicts.map((v) => v.id) ?? []);
    const findingsByVerdictId = new Map<string, ReviewFinding[]>();
    const ungroupedFindings: ReviewFinding[] = [];
    for (const finding of currentDetail?.reviewFindings ?? []) {
      if (finding.verdictId && verdictIds.has(finding.verdictId)) {
        const bucket = findingsByVerdictId.get(finding.verdictId);
        if (bucket) {
          bucket.push(finding);
        } else {
          findingsByVerdictId.set(finding.verdictId, [finding]);
        }
      } else {
        ungroupedFindings.push(finding);
      }
    }
    return { findingsByVerdictId, ungroupedFindings };
  });

  return (
    <Dialog
      open={props.workItemId !== null}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) {
          props.onClose();
        }
      }}
      variant="drawer"
      title={item()?.title ?? "Work Item Details"}
      headerMeta={
        <Show when={item()}>
          {(it) => (
            <div class="flex flex-wrap items-center gap-1.5">
              <span class={cx(PILL_NEUTRAL, "font-mono")}>{it().itemKey}</span>
              <PriorityBadge priority={it().priority} />
              <StatusBadge status={it().status} />
              <span class={PILL_NEUTRAL}>{it().type}</span>
              <Show when={it().lane}>{(lane) => <span class={PILL_LANE}>{lane()}</span>}</Show>
              <Show when={it().isBrief}>
                <span class={PILL_BRIEF}>Brief</span>
              </Show>
            </div>
          )}
        </Show>
      }
      footer={
        <>
          <Show when={item()}>
            {(it) => (
              <>
                <Button type="button" size="sm" onClick={() => void handleCopyLink()}>
                  <Link2 class="size-3.5 shrink-0" aria-hidden="true" />
                  <span>Copy link</span>
                </Button>
                <Button
                  size="sm"
                  render={(renderProps) => (
                    <a
                      {...renderProps}
                      href={buildTicketPath(it().itemKey)}
                      onClick={(e) => {
                        if (isPlainLeftClick(e) && props.onOpenFullPage) {
                          e.preventDefault();
                          props.onClose();
                          props.onOpenFullPage(it().itemKey);
                        }
                      }}
                    >
                      <ExternalLink class="size-3.5 shrink-0" aria-hidden="true" />
                      <span>Open full page</span>
                    </a>
                  )}
                >
                  Open full page
                </Button>
              </>
            )}
          </Show>
          <DialogClose size="sm">Close</DialogClose>
        </>
      }
    >
      <Show when={loading() && !detail()}>
        <p class="m-0 text-sm text-text-secondary">Loading work item context…</p>
      </Show>
      <Show when={error()}>
        {(err) => (
          <div
            class={cx(
              "flex items-center gap-2 rounded-lg border px-3 py-2.5 text-sm font-medium",
              BANNER_TONE_CLASSES.error
            )}
            data-tone="error"
            role="alert"
          >
            <AlertCircle class="size-4 shrink-0" aria-hidden="true" />
            <span>{err()}</span>
          </div>
        )}
      </Show>

      <Show when={detail()}>
        {(currentDetail) => (
          <Show when={item()}>
            {(it) => (
              <>
                <Show
                  when={
                    Boolean(it().activeLeaseActorId && it().leaseExpiresAt) ||
                    (it().reviewLeases ?? []).length > 0
                  }
                >
                  <section class="flex flex-col gap-2.5 rounded-lg border border-border-subtle bg-canvas p-3.5">
                    <h2 class="m-0 text-xs font-semibold uppercase tracking-wider text-text-muted">
                      Active Lease
                    </h2>
                    <div class="flex flex-col gap-1.5">
                      <Show when={it().activeLeaseActorId && it().leaseExpiresAt}>
                        <div class="flex flex-wrap items-center gap-2">
                          <LeaseCountdown
                            actorId={it().activeLeaseActorId}
                            expiresAt={it().leaseExpiresAt}
                            nowMs={nowMs()}
                            status={it().status}
                          />
                          <Show when={it().activeFencingToken > 0}>
                            <span class={cx(PILL_NEUTRAL, "font-mono")}>
                              Fencing token #{it().activeFencingToken}
                            </span>
                          </Show>
                        </div>
                      </Show>
                      <For each={it().reviewLeases ?? []} keyed={(lease) => lease.leaseId}>
                        {(lease) => <ReviewLeaseBadge lease={lease()} nowMs={nowMs()} />}
                      </For>
                    </div>
                  </section>
                </Show>

                <Show
                  when={
                    isActionEnabled(allowedActions(), "RESUME_FROM_EXTERNAL") && it().externalWait
                  }
                >
                  {(wait) => (
                    <section class="flex flex-col gap-2.5 rounded-lg border border-border-subtle bg-canvas p-3.5">
                      <h2 class="m-0 text-xs font-semibold uppercase tracking-wider text-text-muted">
                        External Wait
                      </h2>
                      <div class="flex flex-col gap-2.5 rounded-md border border-border-subtle bg-surface p-3 text-sm">
                        <div class="flex flex-wrap items-center gap-1.5">
                          <span class={cx(PILL_NEUTRAL, "font-mono")}>
                            Ref: {wait().externalRef}
                          </span>
                          <Show when={wait().gitHeadSha}>
                            {(sha) => (
                              <span class={cx(PILL_NEUTRAL, "font-mono")}>
                                SHA: {sha().slice(0, 9)}
                              </span>
                            )}
                          </Show>
                          <span class={cx(PILL_NEUTRAL, "font-mono")}>
                            Paused by {wait().actorId}
                          </span>
                        </div>
                        <div class="text-xs text-text-muted">
                          Check command:{" "}
                          <code class="break-words rounded bg-surface-muted px-1 py-0.5 font-mono text-text-primary">
                            {wait().checkCommand}
                          </code>
                        </div>
                        <div class="text-sm text-text-primary">
                          <strong>Remaining work:</strong> {wait().remainingWork}
                        </div>
                        <Show
                          when={canWriteTasks()}
                          fallback={
                            <div
                              class={cx(
                                "flex items-center gap-2 rounded-lg border px-3 py-2 text-xs",
                                BANNER_TONE_CLASSES.info
                              )}
                              role="status"
                              data-scope-note="tasks:write"
                            >
                              <AlertCircle class="size-3.5 shrink-0" aria-hidden="true" />
                              <span>
                                Read-only mode: your actor lacks{" "}
                                <code class="font-mono">tasks:write</code> scope. External wait
                                cannot be resumed.
                              </span>
                            </div>
                          }
                        >
                          <div class="flex flex-wrap gap-2">
                            <Button
                              variant="primary"
                              size="sm"
                              disabled={actionBusy()}
                              onClick={() => send({ type: "RESUME_EXTERNAL" })}
                            >
                              Resume to Ready
                            </Button>
                          </div>
                        </Show>
                      </div>
                    </section>
                  )}
                </Show>

                <Show when={canMoveStatus()}>
                  <section
                    aria-label="Move status"
                    class="flex flex-col gap-2.5 rounded-lg border border-border-subtle bg-canvas p-3.5"
                  >
                    <h2 class="m-0 text-xs font-semibold uppercase tracking-wider text-text-muted">
                      Move Status
                    </h2>
                    <div class="flex flex-col gap-2 sm:flex-row sm:items-center">
                      <Select
                        ariaLabel="Change work item status"
                        class="w-full sm:w-56"
                        value={it().status}
                        options={statusOptions()}
                        disabled={actionBusy()}
                        onValueChange={handleStatusSelect}
                      />
                    </div>
                    <Show when={pendingTerminalStatus()}>
                      {(pending) => (
                        <div
                          class="flex flex-col gap-2.5 rounded-md border border-status-approval-fg/30 bg-status-approval-bg/30 p-3 sm:flex-row sm:items-center sm:justify-between"
                          role="alert"
                        >
                          <p class="m-0 text-xs text-text-primary">
                            Move to <strong>{WORK_ITEM_STATUS_META[pending()].label}</strong>?
                            Terminal states cannot be reverted.
                          </p>
                          <div class="flex flex-wrap items-center gap-2">
                            <Button
                              type="button"
                              size="sm"
                              disabled={actionBusy()}
                              onClick={() => setPendingTerminalStatus(null)}
                            >
                              Cancel
                            </Button>
                            <Button
                              type="button"
                              size="sm"
                              variant={
                                WORK_ITEM_STATUS_META[pending()].tone === "danger"
                                  ? "danger"
                                  : "approve"
                              }
                              disabled={actionBusy()}
                              onClick={confirmTerminalStatus}
                            >
                              {actionBusy() ? "Updating…" : "Confirm"}
                            </Button>
                          </div>
                        </div>
                      )}
                    </Show>
                  </section>
                </Show>

                <section class="flex flex-col gap-2">
                  <div class="flex flex-wrap items-center justify-between gap-2">
                    <h2 class="m-0 text-xs font-semibold uppercase tracking-wider text-text-muted">
                      Specification
                    </h2>
                    <Show when={it().specMarkdown.trim().length > 0}>
                      <SegmentedControl
                        ariaLabel="Specification view mode"
                        value={specMode()}
                        onValueChange={setSpecMode}
                        options={SPEC_MODE_OPTIONS}
                      />
                    </Show>
                  </div>
                  <Show
                    when={it().specMarkdown.trim().length > 0}
                    fallback={
                      <p class="m-0 text-xs text-text-muted">No specification markdown provided.</p>
                    }
                  >
                    <Show
                      when={specMode() === "rendered"}
                      fallback={
                        <pre class="m-0 max-h-96 overflow-auto whitespace-pre-wrap break-words rounded-lg border border-border-subtle bg-canvas p-3.5 font-mono text-xs leading-relaxed text-text-primary">
                          {it().specMarkdown}
                        </pre>
                      }
                    >
                      <div class="max-h-96 overflow-auto rounded-lg border border-border-subtle bg-surface p-4">
                        <MarkdownView markdown={it().specMarkdown} />
                      </div>
                    </Show>
                  </Show>
                </section>

                <Show when={it().acceptanceCriteria.length > 0}>
                  <section class="flex flex-col gap-2">
                    <h2 class="m-0 text-xs font-semibold uppercase tracking-wider text-text-muted">
                      Acceptance Criteria
                    </h2>
                    <ul class="m-0 list-disc space-y-1 pl-5 text-sm text-text-primary">
                      <For each={it().acceptanceCriteria}>
                        {(criterion) => <li>{criterion}</li>}
                      </For>
                    </ul>
                  </section>
                </Show>

                <section class="flex flex-col gap-2.5 rounded-lg border border-border-subtle bg-canvas p-3.5">
                  <h2 class="m-0 text-xs font-semibold uppercase tracking-wider text-text-muted">
                    Budget Utilization
                  </h2>
                  <div class="grid grid-cols-1 gap-3 sm:grid-cols-2">
                    <BudgetMeter
                      label="Attempts"
                      used={it().attemptsUsed}
                      max={it().budget.maxAttempts}
                      formatValue={(v) => String(v)}
                    />
                    <BudgetMeter
                      label="Fix Rounds"
                      used={it().fixRoundsUsed}
                      max={it().budget.maxFixRounds}
                      formatValue={(v) => String(v)}
                    />
                    <BudgetMeter
                      label="Agent Turns"
                      used={it().turnsUsed}
                      max={it().budget.maxAgentTurns}
                      formatValue={(v) => String(v)}
                    />
                    <BudgetMeter
                      label="Spend USD"
                      used={it().costUsdUsed}
                      max={it().budget.maxCostUsd}
                      formatValue={(v) => `$${v.toFixed(2)}`}
                    />
                  </div>
                  <Show
                    when={(() => {
                      const summary = currentDetail().usageSummary;
                      return summary && summary.runCount > 0 ? summary : undefined;
                    })()}
                  >
                    {(summary) => (
                      <div
                        class="flex flex-col gap-1.5 border-t border-border-subtle pt-2.5 text-xs"
                        data-tokens-used="true"
                      >
                        <div class="flex flex-wrap items-center justify-between gap-2">
                          <span class="font-medium text-text-muted">Tokens Used</span>
                          <div class="flex flex-wrap items-center gap-1.5">
                            <span
                              class="font-mono text-xs tabular-nums text-text-primary"
                              title={formatTokenBreakdownTitle(
                                summary().inputTokens,
                                summary().outputTokens,
                                summary().cachedTokens
                              )}
                            >
                              {formatTokenCount(summary().inputTokens)} in /{" "}
                              {formatTokenCount(summary().outputTokens)} out /{" "}
                              {formatTokenCount(summary().cachedTokens)} cached
                            </span>
                            <span class="text-[11px] text-text-muted tabular-nums">
                              · {summary().runCount} run(s)
                            </span>
                            <Show when={summary().unpricedRunCount > 0}>
                              <span
                                class={cx(PILL_BASE, "bg-status-active-bg text-status-active-fg")}
                                data-cost-source="unpriced"
                              >
                                {summary().unpricedRunCount} unpriced
                              </span>
                            </Show>
                          </div>
                        </div>
                        <Show when={modelEffortLabels().length > 0}>
                          <div class="flex flex-wrap gap-1">
                            <For each={modelEffortLabels()}>
                              {(label) => (
                                <span
                                  class={cx(PILL_NEUTRAL, "px-1.5 py-0 font-mono text-[11px]")}
                                  data-model-tag={label}
                                >
                                  {label}
                                </span>
                              )}
                            </For>
                          </div>
                        </Show>
                      </div>
                    )}
                  </Show>
                </section>

                <StatechartInspector detail={currentDetail()} nowMs={nowMs()} />

                <Show
                  when={
                    currentDetail().blockers.length > 0 || currentDetail().blockedItems.length > 0
                  }
                >
                  <section class="flex flex-col gap-2.5 rounded-lg border border-border-subtle bg-canvas p-3.5">
                    <h2 class="m-0 text-xs font-semibold uppercase tracking-wider text-text-muted">
                      Dependencies
                    </h2>
                    <div class="grid grid-cols-1 gap-3 sm:grid-cols-2">
                      <div class="flex flex-col gap-1.5">
                        <div class="text-xs font-medium text-text-muted">Blocked By</div>
                        <Show
                          when={currentDetail().blockers.length > 0}
                          fallback={<p class="m-0 text-xs text-text-muted">No blockers</p>}
                        >
                          <ul class="m-0 flex list-none flex-wrap gap-1.5 p-0">
                            <For each={currentDetail().blockers}>
                              {(blocker) => (
                                <li>
                                  <Button
                                    size="sm"
                                    onClick={() => props.onSelectWorkItem(blocker.id)}
                                  >
                                    <span class="font-mono">{blocker.itemKey}</span>
                                    <span class="text-text-muted">({blocker.status})</span>
                                  </Button>
                                </li>
                              )}
                            </For>
                          </ul>
                        </Show>
                      </div>
                      <div class="flex flex-col gap-1.5">
                        <div class="text-xs font-medium text-text-muted">Unlocks</div>
                        <Show
                          when={currentDetail().blockedItems.length > 0}
                          fallback={<p class="m-0 text-xs text-text-muted">No downstream items</p>}
                        >
                          <ul class="m-0 flex list-none flex-wrap gap-1.5 p-0">
                            <For each={currentDetail().blockedItems}>
                              {(dep) => (
                                <li>
                                  <Button size="sm" onClick={() => props.onSelectWorkItem(dep.id)}>
                                    <span class="font-mono">{dep.itemKey}</span>
                                    <span class="text-text-muted">({dep.status})</span>
                                  </Button>
                                </li>
                              )}
                            </For>
                          </ul>
                        </Show>
                      </div>
                    </div>
                  </section>
                </Show>

                <Show when={currentDetail().targetRepo}>
                  {(repo) => (
                    <section class="flex flex-col gap-2 rounded-lg border border-border-subtle bg-canvas p-3.5">
                      <h2 class="m-0 text-xs font-semibold uppercase tracking-wider text-text-muted">
                        Target Repository
                      </h2>
                      <div class="flex flex-wrap items-center gap-2 text-xs">
                        <span
                          class={cx(PILL_BASE, getProviderPillClass(repo().provider))}
                          data-provider={repo().provider}
                        >
                          {formatProviderDisplayName(repo().provider)}
                        </span>
                        <span class="min-w-0 break-all font-mono text-text-primary">
                          {repo().owner}/{repo().repo}
                        </span>
                        <span class={cx(PILL_NEUTRAL, "font-mono")}>{repo().defaultBranch}</span>
                      </div>
                    </section>
                  )}
                </Show>

                <Show when={currentDetail().pullRequests.length > 0}>
                  <section class="flex flex-col gap-2.5">
                    <h2 class="m-0 text-xs font-semibold uppercase tracking-wider text-text-muted">
                      Pull Requests
                    </h2>
                    <ul class="m-0 flex list-none flex-col gap-2 p-0">
                      <For each={currentDetail().pullRequests}>
                        {(pr) => {
                          const prProvider =
                            (currentDetail().targetRepo?.id === pr.repoId
                              ? currentDetail().targetRepo?.provider
                              : null) ??
                            props.repositories?.find((r) => r.id === pr.repoId)?.provider ??
                            null;
                          const prLabel = formatPrLabel(pr.prNumber, prProvider, pr.prUrl);
                          const ciStatusKey =
                            pr.ciStatus === "success"
                              ? "done"
                              : pr.ciStatus === "failure"
                                ? "quarantined"
                                : "in_progress";
                          return (
                            <li class="flex flex-col gap-1.5 rounded-lg border border-border-subtle bg-canvas p-3 text-sm">
                              <div class="flex flex-wrap items-center gap-1.5">
                                <Show
                                  when={isSafeLinkUrl(pr.prUrl)}
                                  fallback={
                                    <span class="font-mono text-xs font-semibold">{prLabel}</span>
                                  }
                                >
                                  <a
                                    href={pr.prUrl}
                                    target="_blank"
                                    rel="noopener noreferrer"
                                    class="font-mono text-xs font-semibold text-accent underline underline-offset-2"
                                  >
                                    {prLabel}
                                  </a>
                                </Show>
                                <span class={PILL_NEUTRAL}>{pr.prState}</span>
                                <span
                                  class={cx(PILL_BASE, STATUS_PILL_CLASSES[ciStatusKey])}
                                  data-status={ciStatusKey}
                                >
                                  CI: {pr.ciStatus}
                                </span>
                                <span class={cx(PILL_NEUTRAL, "max-w-full break-all font-mono")}>
                                  {pr.branchName}
                                </span>
                                <span class={cx(PILL_NEUTRAL, "font-mono")}>
                                  {pr.headSha.slice(0, 8)}
                                </span>
                              </div>
                            </li>
                          );
                        }}
                      </For>
                    </ul>
                  </section>
                </Show>

                <Show when={currentDetail().reviewVerdicts.length > 0}>
                  <section class="flex flex-col gap-2.5">
                    <h2 class="m-0 text-xs font-semibold uppercase tracking-wider text-text-muted">
                      Review Verdicts ({currentDetail().reviewVerdicts.length})
                    </h2>
                    <ul class="m-0 flex list-none flex-col gap-2.5 p-0">
                      <For each={currentDetail().reviewVerdicts}>
                        {(v) => {
                          const groupedFindings = () =>
                            groupedReviewFindings().findingsByVerdictId.get(v.id) ?? [];
                          const providerModel = [v.provider, v.model].filter(Boolean).join(" / ");
                          return (
                            <li class="flex flex-col gap-2 rounded-lg border border-border-subtle bg-canvas p-3 text-sm">
                              <div class="flex flex-wrap items-center gap-1.5">
                                <span
                                  class={cx(PILL_BASE, getVerdictPillClass(v.verdict))}
                                  data-verdict={v.verdict}
                                >
                                  {v.verdict.toUpperCase()}
                                </span>
                                <span class={PILL_NEUTRAL}>{v.focus}</span>
                                <Show when={v.isAdvisory}>
                                  <span class={PILL_NEUTRAL}>Advisory</span>
                                </Show>
                                <span class={cx(PILL_NEUTRAL, "font-mono")}>
                                  {v.reviewedSha.slice(0, 9)}
                                </span>
                                <Show when={providerModel}>
                                  <span class={cx(PILL_NEUTRAL, "font-mono")}>{providerModel}</span>
                                </Show>
                              </div>
                              <Show when={v.summary}>
                                <div class="text-sm text-text-primary">{v.summary}</div>
                              </Show>
                              <Show when={v.errorMessage}>
                                <div class="text-xs font-medium text-status-quarantine-fg">
                                  {v.errorMessage}
                                </div>
                              </Show>
                              <Show when={groupedFindings().length > 0}>
                                <ul class="m-0 flex list-none flex-col gap-2 border-t border-border-subtle p-0 pt-2">
                                  <For each={groupedFindings()}>
                                    {(finding) => (
                                      <li class="flex flex-col gap-1.5 rounded-md border border-border-subtle bg-surface p-2.5 text-xs">
                                        <div class="flex flex-wrap items-center gap-1.5">
                                          <span class={PILL_NEUTRAL}>{finding.severity}</span>
                                          <Show when={finding.ruleName}>
                                            <span class={cx(PILL_NEUTRAL, "font-mono")}>
                                              {finding.ruleName}
                                            </span>
                                          </Show>
                                          <Show when={finding.filePath}>
                                            <span
                                              class={cx(
                                                PILL_BOUNDARY,
                                                "max-w-full break-all font-mono"
                                              )}
                                            >
                                              {finding.filePath}
                                              {finding.lineNumber !== null
                                                ? `:${finding.lineNumber}`
                                                : ""}
                                            </span>
                                          </Show>
                                          <Show when={finding.isResolved}>
                                            <span class={PILL_NEUTRAL}>Resolved</span>
                                          </Show>
                                        </div>
                                        <div class="text-sm text-text-primary">{finding.body}</div>
                                      </li>
                                    )}
                                  </For>
                                </ul>
                              </Show>
                            </li>
                          );
                        }}
                      </For>
                    </ul>
                  </section>
                </Show>

                <Show when={groupedReviewFindings().ungroupedFindings.length > 0}>
                  <section class="flex flex-col gap-2.5">
                    <h2 class="m-0 text-xs font-semibold uppercase tracking-wider text-text-muted">
                      Review Findings
                    </h2>
                    <ul class="m-0 flex list-none flex-col gap-2 p-0">
                      <For each={groupedReviewFindings().ungroupedFindings}>
                        {(finding) => (
                          <li class="flex flex-col gap-1.5 rounded-lg border border-border-subtle bg-canvas p-3 text-sm">
                            <div class="flex flex-wrap items-center gap-1.5">
                              <span class={cx(PILL_NEUTRAL, "font-mono")}>{finding.actorId}</span>
                              <span class={PILL_NEUTRAL}>{finding.verdict}</span>
                              <span class={PILL_NEUTRAL}>{finding.severity}</span>
                              <Show when={finding.ruleName}>
                                <span class={cx(PILL_NEUTRAL, "font-mono")}>
                                  {finding.ruleName}
                                </span>
                              </Show>
                              <Show when={finding.filePath}>
                                <span class={cx(PILL_BOUNDARY, "max-w-full break-all font-mono")}>
                                  {finding.filePath}
                                  {finding.lineNumber !== null ? `:${finding.lineNumber}` : ""}
                                </span>
                              </Show>
                            </div>
                            <div class="text-sm text-text-primary">{finding.body}</div>
                          </li>
                        )}
                      </For>
                    </ul>
                  </section>
                </Show>

                <Show when={currentDetail().media.length > 0}>
                  <section class="flex flex-col gap-2.5">
                    <h2 class="m-0 text-xs font-semibold uppercase tracking-wider text-text-muted">
                      Screenshots &amp; Media ({currentDetail().media.length})
                    </h2>
                    <div class="grid grid-cols-1 gap-3 sm:grid-cols-2">
                      <For each={currentDetail().media}>
                        {(m) => {
                          const pairBadge = [m.pairGroup, m.pairRole].filter(Boolean).join(" · ");
                          return (
                            <figure class="m-0 flex flex-col overflow-hidden rounded-lg border border-border-subtle bg-canvas">
                              <Show
                                when={isSafeLinkUrl(m.url)}
                                fallback={
                                  <div class="flex aspect-video items-center justify-center bg-surface-muted px-3 text-center text-xs text-text-muted">
                                    Invalid media URL
                                  </div>
                                }
                              >
                                <a
                                  href={m.url}
                                  target="_blank"
                                  rel="noopener noreferrer"
                                  class="block aspect-video overflow-hidden bg-surface-muted"
                                >
                                  <img
                                    src={m.url}
                                    alt={m.label}
                                    loading="lazy"
                                    class="h-full w-full object-cover"
                                  />
                                </a>
                              </Show>
                              <figcaption class="flex flex-col gap-1.5 p-2.5">
                                <div class="text-xs font-medium text-text-primary">{m.label}</div>
                                <div class="flex flex-wrap items-center justify-between gap-1.5">
                                  <Show when={pairBadge}>
                                    <span class={cx(PILL_NEUTRAL, "font-mono")}>{pairBadge}</span>
                                  </Show>
                                  <Show when={isSafeLinkUrl(m.url)} fallback={null}>
                                    <a
                                      href={m.url}
                                      target="_blank"
                                      rel="noopener noreferrer"
                                      class="text-xs font-medium text-accent underline underline-offset-2"
                                    >
                                      Open in new tab
                                    </a>
                                  </Show>
                                </div>
                              </figcaption>
                            </figure>
                          );
                        }}
                      </For>
                    </div>
                  </section>
                </Show>

                <section class="flex flex-col gap-2.5">
                  <h2 class="m-0 text-xs font-semibold uppercase tracking-wider text-text-muted">
                    Checkpoint Timeline ({currentDetail().checkpoints.length})
                  </h2>
                  <Show
                    when={currentDetail().checkpoints.length > 0}
                    fallback={
                      <p class="m-0 text-xs text-text-muted">No checkpoints recorded yet.</p>
                    }
                  >
                    <ol class="m-0 flex list-none flex-col gap-2.5 p-0">
                      <For each={currentDetail().checkpoints}>
                        {(cp) => {
                          const boundaryMatches = getTrustBoundaryMatches(
                            cp.filesTouched,
                            currentDetail().project.trustBoundaryGlobs
                          );
                          const boundarySet = new Set(boundaryMatches);
                          return (
                            <li class="flex flex-col gap-2 rounded-lg border border-border-subtle bg-canvas p-3 text-sm">
                              <div class="flex flex-wrap items-center gap-1.5">
                                <span class={cx(PILL_NEUTRAL, "font-mono")}>{cp.actorId}</span>
                                <span class={cx(PILL_NEUTRAL, "font-mono")}>
                                  token #{cp.fencingToken}
                                </span>
                                <span class={cx(PILL_NEUTRAL, "font-mono tabular-nums")}>
                                  +{cp.turnsUsedDelta} turns · +${cp.costUsdDelta.toFixed(2)}
                                </span>
                                <Show when={cp.gitBranch}>
                                  <span class={cx(PILL_NEUTRAL, "max-w-full break-all font-mono")}>
                                    {cp.gitBranch}
                                  </span>
                                </Show>
                                <Show when={cp.gitHeadSha}>
                                  {(sha) => (
                                    <span class={cx(PILL_NEUTRAL, "font-mono")}>
                                      {sha().slice(0, 8)}
                                    </span>
                                  )}
                                </Show>
                              </div>
                              <strong class="font-semibold text-text-primary">{cp.summary}</strong>
                              <Show when={cp.decisions.length > 0}>
                                <ul class="m-0 list-disc space-y-0.5 pl-5 text-xs text-text-secondary">
                                  <For each={cp.decisions}>{(decision) => <li>{decision}</li>}</For>
                                </ul>
                              </Show>
                              <Show when={cp.filesTouched.length > 0}>
                                <ul class="m-0 flex list-none flex-wrap gap-1.5 p-0">
                                  <For each={cp.filesTouched}>
                                    {(file) => (
                                      <li>
                                        <span
                                          class={cx(
                                            "max-w-full break-all font-mono",
                                            boundarySet.has(file.replace(/^\.\//, ""))
                                              ? PILL_BOUNDARY
                                              : PILL_NEUTRAL
                                          )}
                                        >
                                          {file}
                                        </span>
                                      </li>
                                    )}
                                  </For>
                                </ul>
                              </Show>
                              <div class="text-xs text-text-muted">Next: {cp.nextStep}</div>
                            </li>
                          );
                        }}
                      </For>
                    </ol>
                  </Show>
                </section>

                <Show when={pendingGates().length > 0}>
                  <section class="flex flex-col gap-2.5 rounded-lg border border-status-approval-fg/30 bg-status-approval-bg/30 p-3.5">
                    <h2 class="m-0 text-xs font-semibold uppercase tracking-wider text-status-approval-fg">
                      Pending Approval Gate
                    </h2>
                    <For each={pendingGates()}>
                      {(gate) => (
                        <div class="flex flex-col gap-3 rounded-md border border-border-subtle bg-surface p-3.5">
                          <div class="flex flex-wrap items-center gap-1.5">
                            <span class={PILL_BOUNDARY}>{gate.gateType}</span>
                            <span class={cx(PILL_NEUTRAL, "font-mono")}>
                              Requested by {gate.requestedBy}
                            </span>
                          </div>
                          <p class="m-0 text-sm text-text-primary">{gate.reason}</p>
                          <Show
                            when={canDecideGates()}
                            fallback={
                              <Show when={!canApproveGates()}>
                                <div
                                  class={cx(
                                    "flex items-center gap-2 rounded-lg border px-3 py-2 text-xs",
                                    BANNER_TONE_CLASSES.info
                                  )}
                                  role="status"
                                  data-scope-note="approvals:decide"
                                >
                                  <AlertCircle class="size-3.5 shrink-0" aria-hidden="true" />
                                  <span>
                                    Read-only mode: approving or rejecting gates requires a human
                                    actor with <code class="font-mono">approvals:decide</code>{" "}
                                    scope.
                                  </span>
                                </div>
                              </Show>
                            }
                          >
                            <Field>
                              <FieldLabel>Decision note (optional)</FieldLabel>
                              <TextInput
                                type="text"
                                value={decisionNote()}
                                onValueChange={(value) =>
                                  send({ type: "SET_DECISION_NOTE", value })
                                }
                                placeholder="Rationale for approval or requested changes"
                              />
                            </Field>
                            <div class="flex flex-wrap gap-2">
                              <Button
                                variant="approve"
                                size="sm"
                                disabled={actionBusy()}
                                onClick={() =>
                                  send({
                                    type: "DECIDE_GATE",
                                    gateId: gate.id,
                                    decision: "approved",
                                  })
                                }
                              >
                                Approve Gate
                              </Button>
                              <Button
                                variant="danger"
                                size="sm"
                                disabled={actionBusy()}
                                onClick={() =>
                                  send({
                                    type: "DECIDE_GATE",
                                    gateId: gate.id,
                                    decision: "rejected",
                                  })
                                }
                              >
                                Request Changes
                              </Button>
                            </div>
                          </Show>
                        </div>
                      )}
                    </For>
                  </section>
                </Show>

                <Show when={isActionEnabled(allowedActions(), "RESET_QUARANTINE")}>
                  <section class="flex flex-col gap-3 rounded-lg border border-status-quarantine-fg/30 bg-status-quarantine-bg/25 p-3.5">
                    <h2 class="m-0 text-xs font-semibold uppercase tracking-wider text-status-quarantine-fg">
                      Reset Quarantine Budget
                    </h2>
                    <Show
                      when={canApproveGates()}
                      fallback={
                        <div
                          class={cx(
                            "flex items-center gap-2 rounded-lg border px-3 py-2 text-xs",
                            BANNER_TONE_CLASSES.info
                          )}
                          role="status"
                          data-scope-note="approvals:decide"
                        >
                          <AlertCircle class="size-3.5 shrink-0" aria-hidden="true" />
                          <span>
                            Read-only mode: resetting quarantined items requires a human actor with{" "}
                            <code class="font-mono">approvals:decide</code> scope.
                          </span>
                        </div>
                      }
                    >
                      <QuarantineBudgetFields
                        inputs={resetInputs()}
                        fieldErrors={resetValidation()?.fieldErrors ?? {}}
                        disabled={actionBusy()}
                        gridClass="grid grid-cols-1 gap-3 sm:grid-cols-2"
                        onFieldChange={(field, value) => {
                          switch (field) {
                            case "maxAttempts":
                              send({ type: "SET_MAX_ATTEMPTS", value });
                              break;
                            case "maxFixRounds":
                              send({ type: "SET_MAX_FIX_ROUNDS", value });
                              break;
                            case "maxAgentTurns":
                              send({ type: "SET_MAX_TURNS", value });
                              break;
                            case "maxCostUsd":
                              send({ type: "SET_MAX_COST", value });
                              break;
                          }
                        }}
                      />
                      <div class="flex flex-wrap gap-2">
                        <Button
                          variant="primary"
                          size="sm"
                          disabled={actionBusy() || resetValidation()?.budgetOverride === null}
                          onClick={() => send({ type: "RESET_QUARANTINE" })}
                        >
                          Reset Quarantine Budget
                        </Button>
                      </div>
                    </Show>
                  </section>
                </Show>
              </>
            )}
          </Show>
        )}
      </Show>
    </Dialog>
  );
}
