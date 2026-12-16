import { createMemo, Show } from "solid-js";
import { WORK_ITEM_STATUS_META } from "../../../src/domain/state-machine";
import type { WorkItemStatus } from "../api";
import { Meter, type MeterLevel } from "./ui/Meter";

export function formatStatusLabel(status: WorkItemStatus): string {
  return WORK_ITEM_STATUS_META[status].label;
}

export function StatusBadge(props: { status: WorkItemStatus }) {
  return (
    <span class="pill pill-status" data-status={props.status}>
      {formatStatusLabel(props.status)}
    </span>
  );
}

export function PriorityBadge(props: { priority: number }) {
  return (
    <span class="pill pill-priority mono" data-priority={String(props.priority)}>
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
}) {
  const countdown = createMemo(() =>
    props.actorId && props.expiresAt ? formatCountdown(props.expiresAt, props.nowMs) : null
  );

  return (
    <Show when={countdown()}>
      {(cd) => (
        <div class="lease-row">
          <span class="pill pill-neutral mono">{props.actorId}</span>
          <span class="lease-countdown" data-expired={String(cd().expired)}>
            {cd().label}
          </span>
        </div>
      )}
    </Show>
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
