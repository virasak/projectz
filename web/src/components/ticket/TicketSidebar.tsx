import { createMemo, createUniqueId, For, Show } from "solid-js";
import { type AvailableEventSummary, isActionEnabled } from "../../../../src/domain/state-machine";
import {
  formatProviderDisplayName,
  type UpdateWorkItemPayload,
  type WorkItemDetail,
  type WorkItemStatus,
} from "../../api";
import { validateAndBuildBudgetOverride } from "../../lib/budgetReset";
import {
  collectDistinctModelEffortLabels,
  formatTokenBreakdownTitle,
  formatTokenCount,
} from "../../lib/format";
import { buildTicketPath } from "../../router";
import { QuarantineBudgetFields } from "../QuarantineBudgetFields";
import {
  BANNER_TONE_CLASSES,
  BudgetMeter,
  getProviderPillClass,
  PILL_BASE,
  PILL_NEUTRAL,
  StatusBadge,
} from "../StatusBadge";
import { Button } from "../ui/Button";
import { cx } from "../ui/classes";
import { CheckboxRow, Field, FieldDescription, FieldLabel, TextInput } from "../ui/Field";
import { AlertCircle, Copy } from "../ui/icons";
import { Select, type SelectOption } from "../ui/Select";
import { isWorkItemStatus, PRIORITY_OPTIONS } from "./helpers";
import { Timestamp } from "./Timestamp";

export interface TicketSidebarProps {
  detail: WorkItemDetail;
  actions: AvailableEventSummary[];
  statusOptions: SelectOption[];
  otherAllowedTargets: WorkItemStatus[];
  hasActiveLease: boolean;
  statusSelectDisabled: boolean;
  canWriteTasks: boolean;
  canApproveGates: boolean;
  actionBusy: boolean;
  maxAttemptsInput: string;
  maxFixRoundsInput: string;
  maxTurnsInput: string;
  maxCostInput: string;
  laneDraft: string;
  labelsDraft: string;
  onMaxAttemptsChange: (value: string) => void;
  onMaxFixRoundsChange: (value: string) => void;
  onMaxTurnsChange: (value: string) => void;
  onMaxCostChange: (value: string) => void;
  onResetQuarantine: () => void;
  onSaveMetadata: (patch: UpdateWorkItemPayload) => void;
  onRequestStatusChange: (status: WorkItemStatus) => void;
  statusChangeLocked?: boolean;
  onLaneDraftChange: (value: string) => void;
  onLabelsDraftChange: (value: string) => void;
  onApplyLane: () => void;
  onApplyLabels: () => void;
  onCopyPermalink: (detail: WorkItemDetail) => void;
  onTicketLinkClick: (event: MouseEvent, targetKey: string) => void;
}

export function TicketSidebar(props: TicketSidebarProps) {
  const statusSelectId = createUniqueId();
  const prioritySelectId = createUniqueId();
  const laneInputId = createUniqueId();
  const labelsInputId = createUniqueId();

  const item = () => props.detail.workItem;
  const parentItem = () => props.detail.parent;
  const resetInputs = () => ({
    maxAttempts: props.maxAttemptsInput,
    maxFixRounds: props.maxFixRoundsInput,
    maxAgentTurns: props.maxTurnsInput,
    maxCostUsd: props.maxCostInput,
  });
  const resetValidation = createMemo(() => validateAndBuildBudgetOverride(item(), resetInputs()));
  const modelEffortLabels = createMemo(() =>
    collectDistinctModelEffortLabels(props.detail.usageEvents ?? [])
  );

  return (
    <aside
      class="flex flex-col gap-4 lg:sticky lg:top-28"
      aria-label="Ticket details and triage controls"
    >
      <Show when={isActionEnabled(props.actions, "RESET_QUARANTINE")}>
        <section class="flex flex-col gap-3 rounded-xl border border-status-quarantine-fg/30 bg-surface p-4">
          <h2 class="m-0 text-sm font-semibold text-status-quarantine-fg">Operational Actions</h2>
          <Show
            when={props.canApproveGates}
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
            <div class="flex flex-col gap-3">
              <QuarantineBudgetFields
                inputs={resetInputs()}
                fieldErrors={resetValidation().fieldErrors}
                disabled={props.actionBusy}
                gridClass="grid grid-cols-2 gap-2.5"
                onFieldChange={(field, value) => {
                  switch (field) {
                    case "maxAttempts":
                      props.onMaxAttemptsChange(value);
                      break;
                    case "maxFixRounds":
                      props.onMaxFixRoundsChange(value);
                      break;
                    case "maxAgentTurns":
                      props.onMaxTurnsChange(value);
                      break;
                    case "maxCostUsd":
                      props.onMaxCostChange(value);
                      break;
                  }
                }}
              />
              <Button
                type="button"
                variant="primary"
                disabled={props.actionBusy || resetValidation().budgetOverride === null}
                onClick={() => props.onResetQuarantine()}
              >
                Reset Quarantine Budget
              </Button>
            </div>
          </Show>
        </section>
      </Show>

      <section class="flex flex-col gap-3 rounded-xl border border-border-subtle bg-surface p-4">
        <h2 class="m-0 text-sm font-semibold text-text-primary">Triage Controls</h2>
        <Show when={!props.canWriteTasks}>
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
              Read-only mode: your actor lacks <code class="font-mono">tasks:write</code> scope.
              Triage fields cannot be modified.
            </span>
          </div>
        </Show>
        <div class="flex flex-col gap-3">
          <Field>
            <FieldLabel for={statusSelectId}>Status</FieldLabel>
            <Select
              id={statusSelectId}
              value={item().status}
              disabled={props.statusSelectDisabled}
              options={props.statusOptions}
              onValueChange={(next) => {
                if (
                  props.statusChangeLocked === true ||
                  props.actionBusy ||
                  !props.canWriteTasks ||
                  !isWorkItemStatus(next) ||
                  next === item().status ||
                  !props.otherAllowedTargets.includes(next)
                ) {
                  return;
                }
                props.onRequestStatusChange(next);
              }}
            />
            <Show
              when={props.hasActiveLease}
              fallback={
                <Show when={props.canWriteTasks && props.otherAllowedTargets.length === 0}>
                  <FieldDescription>
                    No manual status transitions are available from this state.
                  </FieldDescription>
                </Show>
              }
            >
              <FieldDescription>
                Status changes are blocked while an active lease is held.
              </FieldDescription>
            </Show>
          </Field>

          <Field>
            <FieldLabel for={prioritySelectId}>Priority</FieldLabel>
            <Select
              id={prioritySelectId}
              value={String(item().priority)}
              disabled={!props.canWriteTasks || props.actionBusy}
              options={PRIORITY_OPTIONS}
              onValueChange={(next) => {
                const parsed = Number.parseInt(next, 10);
                if (props.canWriteTasks && Number.isInteger(parsed) && parsed !== item().priority) {
                  props.onSaveMetadata({ priority: parsed });
                }
              }}
            />
          </Field>

          <CheckboxRow
            name="isBrief"
            checked={item().isBrief}
            disabled={!props.canWriteTasks || props.actionBusy}
            onCheckedChange={(checked) => {
              if (props.canWriteTasks && checked !== item().isBrief) {
                props.onSaveMetadata({ isBrief: checked });
              }
            }}
          >
            Brief
          </CheckboxRow>

          <Field>
            <FieldLabel for={laneInputId}>Lane</FieldLabel>
            <div class="flex items-center gap-2">
              <TextInput
                id={laneInputId}
                type="text"
                value={props.laneDraft}
                disabled={!props.canWriteTasks || props.actionBusy}
                placeholder="e.g. backend, platform"
                onValueChange={(val) => props.onLaneDraftChange(val)}
              />
              <Button
                type="button"
                size="sm"
                disabled={!props.canWriteTasks || props.actionBusy}
                onClick={() => props.onApplyLane()}
              >
                Apply <span class="sr-only">lane</span>
              </Button>
            </div>
          </Field>

          <Field>
            <FieldLabel for={labelsInputId}>Labels</FieldLabel>
            <Show
              when={item().labels.length > 0}
              fallback={<p class="m-0 text-xs text-text-muted">No labels</p>}
            >
              <ul class="m-0 flex list-none flex-wrap gap-1.5 p-0">
                <For each={item().labels}>
                  {(label) => (
                    <li>
                      <span class={PILL_NEUTRAL}>{label}</span>
                    </li>
                  )}
                </For>
              </ul>
            </Show>
            <div class="flex items-center gap-2">
              <TextInput
                id={labelsInputId}
                type="text"
                value={props.labelsDraft}
                disabled={!props.canWriteTasks || props.actionBusy}
                placeholder="comma-separated labels"
                onValueChange={(val) => props.onLabelsDraftChange(val)}
              />
              <Button
                type="button"
                size="sm"
                disabled={!props.canWriteTasks || props.actionBusy}
                onClick={() => props.onApplyLabels()}
              >
                Apply <span class="sr-only">labels</span>
              </Button>
            </div>
          </Field>
        </div>
      </section>

      <section class="flex flex-col gap-3 rounded-xl border border-border-subtle bg-surface p-4">
        <h2 class="m-0 text-sm font-semibold text-text-primary">Details &amp; Hierarchy</h2>
        <dl class="m-0 flex flex-col gap-3 text-xs">
          <div class="flex flex-col gap-1">
            <dt class="font-medium text-text-muted">Permanent Link</dt>
            <dd class="m-0 flex items-center gap-2">
              <a
                href={buildTicketPath(item().itemKey)}
                onClick={(e) => props.onTicketLinkClick(e, item().itemKey)}
                data-touch-target="true"
                class="inline-flex min-w-0 flex-1 items-center truncate rounded-md border border-border-subtle bg-canvas px-2.5 py-1 font-mono text-xs text-accent no-underline hover:border-border-strong forced-colors:border-[ButtonBorder]"
              >
                {buildTicketPath(item().itemKey)}
              </a>
              <Button type="button" size="sm" onClick={() => props.onCopyPermalink(props.detail)}>
                <Copy class="size-3.5 shrink-0" aria-hidden="true" />
                <span>
                  Copy <span class="sr-only">permanent link</span>
                </span>
              </Button>
            </dd>
          </div>

          <Show when={props.detail.targetRepo}>
            {(repo) => (
              <div class="flex flex-col gap-1">
                <dt class="font-medium text-text-muted">Target Repo</dt>
                <dd class="m-0 flex flex-wrap items-center gap-1.5">
                  <span
                    class={cx(PILL_BASE, getProviderPillClass(repo().provider))}
                    data-provider={repo().provider}
                  >
                    {formatProviderDisplayName(repo().provider)}
                  </span>
                  <span class="font-mono text-text-primary">
                    {repo().owner}/{repo().repo}
                  </span>
                  <span class={cx(PILL_NEUTRAL, "font-mono")}>{repo().defaultBranch}</span>
                </dd>
              </div>
            )}
          </Show>

          <Show when={parentItem()}>
            {(parent) => (
              <div class="flex flex-col gap-1">
                <dt class="font-medium text-text-muted">Parent Ticket</dt>
                <dd class="m-0">
                  <a
                    href={buildTicketPath(parent().itemKey)}
                    onClick={(e) => props.onTicketLinkClick(e, parent().itemKey)}
                    data-touch-target="true"
                    class="flex flex-wrap items-center gap-1.5 rounded-md border border-border-subtle bg-canvas px-2.5 py-1.5 text-text-primary no-underline hover:border-border-strong forced-colors:border-[ButtonBorder]"
                  >
                    <span class="font-mono font-semibold">{parent().itemKey}</span>
                    <span class="min-w-0 flex-1 truncate">{parent().title}</span>
                    <StatusBadge status={parent().status} />
                  </a>
                </dd>
              </div>
            )}
          </Show>

          <div class="flex flex-col gap-1">
            <dt class="font-medium text-text-muted">Sub-items ({props.detail.children.length})</dt>
            <dd class="m-0">
              <Show
                when={props.detail.children.length > 0}
                fallback={<span class="text-text-muted">No sub-items</span>}
              >
                <ul class="m-0 flex list-none flex-col gap-1.5 p-0">
                  <For each={props.detail.children}>
                    {(child) => (
                      <li>
                        <a
                          href={buildTicketPath(child.itemKey)}
                          onClick={(e) => props.onTicketLinkClick(e, child.itemKey)}
                          data-touch-target="true"
                          class="flex flex-wrap items-center gap-1.5 rounded-md border border-border-subtle bg-canvas px-2.5 py-1.5 text-text-primary no-underline hover:border-border-strong forced-colors:border-[ButtonBorder]"
                        >
                          <span class="font-mono font-semibold">{child.itemKey}</span>
                          <span class="min-w-0 flex-1 truncate">{child.title}</span>
                          <StatusBadge status={child.status} />
                        </a>
                      </li>
                    )}
                  </For>
                </ul>
              </Show>
            </dd>
          </div>

          <div class="flex flex-col gap-0.5">
            <dt class="font-medium text-text-muted">Creator</dt>
            <dd class="m-0 font-mono text-text-primary">{item().createdBy}</dd>
          </div>

          <div class="flex flex-col gap-0.5">
            <dt class="font-medium text-text-muted">Created</dt>
            <dd class="m-0 text-text-secondary">
              <Timestamp iso={item().createdAt} />
            </dd>
          </div>

          <div class="flex flex-col gap-0.5">
            <dt class="font-medium text-text-muted">Updated</dt>
            <dd class="m-0 text-text-secondary">
              <Timestamp iso={item().updatedAt} />
            </dd>
          </div>

          <div class="flex flex-col gap-0.5">
            <dt class="font-medium text-text-muted">Internal ID</dt>
            <dd class="m-0 break-all font-mono text-text-secondary">{item().id}</dd>
          </div>
        </dl>
      </section>

      <section class="flex flex-col gap-3 rounded-xl border border-border-subtle bg-surface p-4">
        <h2 class="m-0 text-sm font-semibold text-text-primary">Budget Utilization</h2>
        <div class="flex flex-col gap-3">
          <BudgetMeter
            label="Attempts"
            used={item().attemptsUsed}
            max={item().budget.maxAttempts}
            formatValue={(v) => String(v)}
          />
          <BudgetMeter
            label="Fix Rounds"
            used={item().fixRoundsUsed}
            max={item().budget.maxFixRounds}
            formatValue={(v) => String(v)}
          />
          <BudgetMeter
            label="Agent Turns"
            used={item().turnsUsed}
            max={item().budget.maxAgentTurns}
            formatValue={(v) => String(v)}
          />
          <BudgetMeter
            label="Spend USD"
            used={item().costUsdUsed}
            max={item().budget.maxCostUsd}
            formatValue={(v) => `$${v.toFixed(2)}`}
          />
          <Show
            when={
              props.detail.usageSummary && props.detail.usageSummary.runCount > 0
                ? props.detail.usageSummary
                : undefined
            }
          >
            {(summary) => (
              <div
                class="flex flex-col gap-1.5 border-t border-border-subtle pt-2.5 text-xs"
                data-tokens-used="true"
              >
                <div class="flex items-center justify-between gap-2">
                  <span class="font-medium text-text-muted">Tokens Used</span>
                  <span class="text-[11px] text-text-muted tabular-nums">
                    {summary().runCount} run(s)
                  </span>
                </div>
                <div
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
                </div>
                <Show when={summary().unpricedRunCount > 0}>
                  <span
                    class={cx(PILL_BASE, "w-fit bg-status-active-bg text-status-active-fg")}
                    data-cost-source="unpriced"
                  >
                    {summary().unpricedRunCount} unpriced run(s)
                  </span>
                </Show>
                <Show when={modelEffortLabels().length > 0}>
                  <div class="flex flex-wrap gap-1 pt-0.5">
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
        </div>
      </section>

      <section class="flex flex-col gap-3 rounded-xl border border-border-subtle bg-surface p-4">
        <h2 class="m-0 text-sm font-semibold text-text-primary">Dependencies</h2>
        <div class="flex flex-col gap-3">
          <div class="flex flex-col gap-1.5">
            <div class="text-xs font-medium text-text-muted">Blocked By</div>
            <Show
              when={props.detail.blockers.length > 0}
              fallback={<p class="m-0 text-xs text-text-muted">No blockers</p>}
            >
              <ul class="m-0 flex list-none flex-col gap-1.5 p-0">
                <For each={props.detail.blockers}>
                  {(blocker) => (
                    <li>
                      <a
                        href={buildTicketPath(blocker.itemKey)}
                        onClick={(e) => props.onTicketLinkClick(e, blocker.itemKey)}
                        data-touch-target="true"
                        class="flex flex-wrap items-center gap-1.5 rounded-md border border-border-subtle bg-canvas px-2.5 py-1.5 text-xs text-text-primary no-underline hover:border-border-strong forced-colors:border-[ButtonBorder]"
                      >
                        <span class="font-mono font-semibold">{blocker.itemKey}</span>
                        <span class="min-w-0 flex-1 truncate">{blocker.title}</span>
                        <StatusBadge status={blocker.status} />
                      </a>
                    </li>
                  )}
                </For>
              </ul>
            </Show>
          </div>

          <div class="flex flex-col gap-1.5">
            <div class="text-xs font-medium text-text-muted">Unlocks</div>
            <Show
              when={props.detail.blockedItems.length > 0}
              fallback={<p class="m-0 text-xs text-text-muted">No downstream items</p>}
            >
              <ul class="m-0 flex list-none flex-col gap-1.5 p-0">
                <For each={props.detail.blockedItems}>
                  {(dep) => (
                    <li>
                      <a
                        href={buildTicketPath(dep.itemKey)}
                        onClick={(e) => props.onTicketLinkClick(e, dep.itemKey)}
                        data-touch-target="true"
                        class="flex flex-wrap items-center gap-1.5 rounded-md border border-border-subtle bg-canvas px-2.5 py-1.5 text-xs text-text-primary no-underline hover:border-border-strong forced-colors:border-[ButtonBorder]"
                      >
                        <span class="font-mono font-semibold">{dep.itemKey}</span>
                        <span class="min-w-0 flex-1 truncate">{dep.title}</span>
                        <StatusBadge status={dep.status} />
                      </a>
                    </li>
                  )}
                </For>
              </ul>
            </Show>
          </div>
        </div>
      </section>
    </aside>
  );
}
