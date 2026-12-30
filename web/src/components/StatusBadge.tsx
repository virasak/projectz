import { createMemo, Show } from "solid-js";
import { WORK_ITEM_STATUS_META } from "../../../src/domain/state-machine";
import type { ActiveReviewLease, ActorRole, WorkItemStatus } from "../api";
import { cx } from "./ui/classes";
import { Clock } from "./ui/icons";
import { Meter, type MeterLevel } from "./ui/Meter";

export const PILL_BASE =
  "inline-flex items-center gap-1.5 rounded-full px-2 py-0.5 text-xs font-medium leading-tight whitespace-nowrap";

export const PILL_NEUTRAL =
  "inline-flex items-center gap-1 rounded-md border border-border-subtle bg-surface-muted px-2 py-0.5 text-xs font-medium text-text-secondary leading-tight";

export const PILL_LANE =
  "inline-flex items-center gap-1 rounded-md bg-accent-soft px-2 py-0.5 text-xs font-medium text-accent leading-tight";

export const PILL_BRIEF =
  "inline-flex items-center gap-1 rounded-md bg-status-review-bg px-2 py-0.5 text-xs font-medium text-status-review-fg leading-tight";

export const PILL_BOUNDARY =
  "inline-flex items-center gap-1 rounded-md border border-status-approval-fg/25 bg-status-approval-bg px-2 py-0.5 text-xs font-medium text-status-approval-fg leading-tight";

export const STATUS_PILL_CLASSES: Record<WorkItemStatus, string> = {
  done: "bg-status-done-bg text-status-done-fg",
  ready: "bg-status-ready-bg text-status-ready-fg",
  leased: "bg-status-active-bg text-status-active-fg",
  in_progress: "bg-status-active-bg text-status-active-fg",
  in_review: "bg-status-review-bg text-status-review-fg",
  awaiting_external: "bg-status-review-bg text-status-review-fg",
  awaiting_human_approval: "bg-status-approval-bg text-status-approval-fg",
  awaiting_spec_approval: "bg-status-approval-bg text-status-approval-fg",
  changes_requested: "bg-status-approval-bg text-status-approval-fg",
  quarantined: "bg-status-quarantine-bg text-status-quarantine-fg",
  blocked: "bg-status-muted-bg text-status-muted-fg",
  backlog: "bg-status-muted-bg text-status-muted-fg",
  specifying: "bg-status-muted-bg text-status-muted-fg",
  canceled: "bg-status-muted-bg text-status-muted-fg",
};

const STATUS_DOT_CLASSES: Record<WorkItemStatus, string> = {
  done: "bg-status-done-fg",
  ready: "bg-status-ready-fg",
  leased: "bg-status-active-fg",
  in_progress: "bg-status-active-fg",
  in_review: "bg-status-review-fg",
  awaiting_external: "bg-status-review-fg",
  awaiting_human_approval: "bg-status-approval-fg",
  awaiting_spec_approval: "bg-status-approval-fg",
  changes_requested: "bg-status-approval-fg",
  quarantined: "bg-status-quarantine-fg",
  blocked: "bg-status-muted-fg",
  backlog: "bg-status-muted-fg",
  specifying: "bg-status-muted-fg",
  canceled: "bg-status-muted-fg",
};

const PRIORITY_PILL_CLASSES: Record<number, string> = {
  0: "bg-status-quarantine-bg text-status-quarantine-fg",
  1: "bg-status-approval-bg text-status-approval-fg",
  2: "bg-status-active-bg text-status-active-fg",
};

export const ROLE_PILL_CLASSES: Record<ActorRole, string> = {
  human: "bg-status-approval-bg text-status-approval-fg",
  builder_agent: "bg-status-ready-bg text-status-ready-fg",
  reviewer_agent: "bg-status-review-bg text-status-review-fg",
  triage_agent: "bg-status-done-bg text-status-done-fg",
  system: "bg-status-active-bg text-status-active-fg",
};

export function getVerdictPillClass(verdict: string): string {
  switch (verdict.toUpperCase()) {
    case "PASS":
      return "bg-status-done-bg text-status-done-fg";
    case "BLOCK":
    case "ERROR":
      return "bg-status-quarantine-bg text-status-quarantine-fg";
    case "CHANGES_REQUESTED":
      return "bg-status-approval-bg text-status-approval-fg";
    default:
      return "bg-status-muted-bg text-status-muted-fg";
  }
}

export function getProviderPillClass(provider: string | null | undefined): string {
  switch (provider) {
    case "github":
      return "bg-status-ready-bg text-status-ready-fg";
    case "gitlab":
      return "bg-status-approval-bg text-status-approval-fg";
    case "gitea":
      return "bg-status-done-bg text-status-done-fg";
    case "forgejo":
      return "bg-status-review-bg text-status-review-fg";
    default:
      return "bg-status-muted-bg text-status-muted-fg";
  }
}

export const BANNER_TONE_CLASSES: Record<"info" | "success" | "warning" | "error", string> = {
  info: "border-status-ready-fg/30 bg-status-ready-bg text-status-ready-fg",
  success: "border-status-done-fg/30 bg-status-done-bg text-status-done-fg",
  warning: "border-status-approval-fg/30 bg-status-approval-bg text-status-approval-fg",
  error: "border-status-quarantine-fg/35 bg-status-quarantine-bg text-status-quarantine-fg",
};

export function formatStatusLabel(status: WorkItemStatus): string {
  return WORK_ITEM_STATUS_META[status].label;
}

export function StatusBadge(props: { status: WorkItemStatus }) {
  return (
    <span class={cx(PILL_BASE, STATUS_PILL_CLASSES[props.status])} data-status={props.status}>
      <span
        class={cx("size-1.5 shrink-0 rounded-full", STATUS_DOT_CLASSES[props.status])}
        aria-hidden="true"
      />
      {formatStatusLabel(props.status)}
    </span>
  );
}

export function PriorityBadge(props: { priority: number }) {
  return (
    <span
      class={cx(
        "inline-flex items-center rounded-md px-1.5 py-0.5 font-mono text-[11px] font-semibold tabular-nums leading-tight",
        PRIORITY_PILL_CLASSES[props.priority] ?? "bg-status-muted-bg text-status-muted-fg"
      )}
      data-priority={String(props.priority)}
    >
      P{props.priority}
    </span>
  );
}

export function formatCountdown(
  expiresAtIso: string,
  nowMs: number
): {
  label: string;
  expired: boolean;
} {
  const expiresMs = Date.parse(expiresAtIso);
  if (!Number.isFinite(expiresMs)) {
    return { label: "00:00", expired: true };
  }
  const diffSec = Math.floor((expiresMs - nowMs) / 1000);
  if (diffSec <= 0) {
    return { label: "Expired", expired: true };
  }
  const minutes = Math.floor(diffSec / 60);
  const seconds = diffSec % 60;
  return {
    label: `${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`,
    expired: false,
  };
}

export function LeaseCountdown(props: {
  actorId: string | null;
  expiresAt: string | null;
  nowMs: number;
  status?: WorkItemStatus;
  roleLabel?: string;
  metaLabel?: string;
  tone?: "active" | "review" | "neutral";
}) {
  const countdown = createMemo(() =>
    props.actorId && props.expiresAt ? formatCountdown(props.expiresAt, props.nowMs) : null
  );

  const statusMeta = () => (props.status ? WORK_ITEM_STATUS_META[props.status] : undefined);

  const resolvedTone = () => {
    if (props.tone) {
      return props.tone;
    }
    const metaTone = statusMeta()?.tone;
    if (metaTone === "review") {
      return "review";
    }
    if (metaTone === "neutral") {
      return "neutral";
    }
    return "active";
  };

  const resolvedRoleLabel = () => {
    if (props.roleLabel !== undefined) {
      return props.roleLabel;
    }
    const meta = statusMeta();
    return meta?.tone === "neutral" ? meta.label.toLowerCase() : undefined;
  };

  const activePillClass = () => {
    switch (resolvedTone()) {
      case "review":
        return "bg-status-review-bg text-status-review-fg";
      case "neutral":
        return "bg-status-muted-bg text-status-muted-fg";
      default:
        return "bg-status-active-bg text-status-active-fg";
    }
  };

  return (
    <Show when={countdown()}>
      {(cd) => (
        <div class="flex flex-wrap items-center justify-between gap-1.5 text-xs">
          <div class="flex min-w-0 flex-wrap items-center gap-1">
            <span class={cx(PILL_NEUTRAL, "font-mono")}>{props.actorId}</span>
            <Show when={resolvedRoleLabel()}>
              {(role) => (
                <span
                  class={cx(
                    PILL_BASE,
                    "rounded-md px-1.5 py-0.5 text-[11px]",
                    resolvedTone() === "review"
                      ? "bg-status-review-bg text-status-review-fg"
                      : "bg-status-muted-bg text-status-muted-fg"
                  )}
                >
                  {role()}
                </span>
              )}
            </Show>
            <Show when={props.metaLabel}>
              {(meta) => (
                <span class={cx(PILL_NEUTRAL, "font-mono text-[11px]")}>{meta()}</span>
              )}
            </Show>
          </div>
          <span
            class={cx(
              "inline-flex items-center gap-1 rounded px-1.5 py-0.5 font-mono text-[11px] font-semibold tabular-nums",
              cd().expired
                ? "bg-status-quarantine-bg text-status-quarantine-fg"
                : activePillClass()
            )}
            data-expired={String(cd().expired)}
          >
            <Clock class="size-3 shrink-0" aria-hidden="true" />
            {cd().label}
          </span>
        </div>
      )}
    </Show>
  );
}

export function ReviewLeaseBadge(props: { lease: ActiveReviewLease; nowMs: number }) {
  return (
    <LeaseCountdown
      actorId={props.lease.actorId}
      expiresAt={props.lease.expiresAt}
      nowMs={props.nowMs}
      roleLabel={props.lease.focus}
      metaLabel={props.lease.reviewedSha.slice(0, 7)}
      tone="review"
    />
  );
}

export function BudgetMeter(props: {
  label: string;
  used: number;
  max: number;
  formatValue: (value: number) => string;
}) {
  const safeMax = () => (props.max > 0 ? props.max : 1);
  const ratio = () => (props.max > 0 ? props.used / props.max : props.used > 0 ? 1.1 : 0);
  const level = (): MeterLevel => (ratio() > 1 ? "over" : ratio() >= 0.8 ? "warn" : "ok");

  return (
    <Meter
      label={props.label}
      value={props.used}
      min={0}
      max={safeMax()}
      displayValue={`${props.formatValue(props.used)} / ${props.formatValue(props.max)}`}
      level={level()}
      getValueLabel={(_val, details) =>
        `${props.formatValue(props.used)} of ${props.formatValue(props.max)} (${details.formatted})`
      }
    />
  );
}
