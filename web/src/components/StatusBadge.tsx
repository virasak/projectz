import type { WorkItemStatus } from "../api";
import { Meter, type MeterLevel } from "./ui/Meter";

const STATUS_LABELS: Record<WorkItemStatus, string> = {
  backlog: "Backlog",
  ready: "Ready",
  leased: "Leased",
  in_progress: "In Progress",
  awaiting_external: "Awaiting External",
  in_review: "In Review",
  changes_requested: "Changes Requested",
  awaiting_human_approval: "Awaiting Approval",
  blocked: "Blocked",
  done: "Done",
  quarantined: "Quarantined",
  canceled: "Canceled",
};

export function formatStatusLabel(status: WorkItemStatus): string {
  return STATUS_LABELS[status];
}

export function StatusBadge({ status }: { status: WorkItemStatus }) {
  return (
    <span className="pill pill-status" data-status={status}>
      {formatStatusLabel(status)}
    </span>
  );
}

export function PriorityBadge({ priority }: { priority: number }) {
  return (
    <span className="pill pill-priority mono" data-priority={String(priority)}>
      P{priority}
    </span>
  );
}

export function formatCountdown(expiresAtIso: string, nowMs: number): {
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

export function LeaseCountdown({
  actorId,
  expiresAt,
  nowMs,
}: {
  actorId: string | null;
  expiresAt: string | null;
  nowMs: number;
}) {
  if (!actorId || !expiresAt) {
    return null;
  }
  const countdown = formatCountdown(expiresAt, nowMs);
  return (
    <div className="lease-row">
      <span className="pill pill-neutral mono">{actorId}</span>
      <span className="lease-countdown" data-expired={String(countdown.expired)}>
        {countdown.label}
      </span>
    </div>
  );
}

export function BudgetMeter({
  label,
  used,
  max,
  formatValue,
}: {
  label: string;
  used: number;
  max: number;
  formatValue: (value: number) => string;
}) {
  const safeMax = max > 0 ? max : 1;
  const ratio = max > 0 ? used / max : used > 0 ? 1.1 : 0;
  const level: MeterLevel = ratio > 1 ? "over" : ratio >= 0.8 ? "warn" : "ok";

  return (
    <Meter
      label={label}
      value={used}
      min={0}
      max={safeMax}
      displayValue={`${formatValue(used)} / ${formatValue(max)}`}
      level={level}
      getValueLabel={(_val, details) =>
        `${formatValue(used)} of ${formatValue(max)} (${details.formatted})`
      }
    />
  );
}
