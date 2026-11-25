import { useEffect, type RefObject } from "react";
import type { WorkItemStatus } from "../api";

const STATUS_LABELS: Record<WorkItemStatus, string> = {
  backlog: "Backlog",
  ready: "Ready",
  leased: "Leased",
  in_progress: "In Progress",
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
  const ratio = max > 0 ? used / max : 0;
  const pct = Math.min(100, Math.max(0, Math.round(ratio * 100)));
  const level = ratio > 1 ? "over" : ratio >= 0.8 ? "warn" : "ok";

  return (
    <div className="meter-row">
      <div className="meter-label">
        <span>{label}</span>
        <span className="mono">
          {formatValue(used)} / {formatValue(max)}
        </span>
      </div>
      <div
        className="meter-track"
        role="progressbar"
        aria-label={label}
        aria-valuemin={0}
        aria-valuemax={max}
        aria-valuenow={Math.min(used, max)}
      >
        <div
          className="meter-fill"
          data-level={level}
          style={{ width: `${pct}%` }}
        />
      </div>
    </div>
  );
}

export function useDialogModal(
  dialogRef: RefObject<HTMLDialogElement | null>,
  isOpen: boolean,
  onClose: () => void
): void {
  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) {
      return;
    }

    dialog.setAttribute("closedby", "any");

    const handleClose = () => {
      dialog.returnValue = "";
      onClose();
    };

    dialog.addEventListener("close", handleClose);

    let cleanupPointerFallback: (() => void) | undefined;
    if (!("closedBy" in HTMLDialogElement.prototype)) {
      let pressedOutside = false;
      const isOutside = (event: PointerEvent): boolean => {
        const rect = dialog.getBoundingClientRect();
        return (
          event.clientX < rect.left ||
          event.clientX > rect.right ||
          event.clientY < rect.top ||
          event.clientY > rect.bottom
        );
      };
      const onPointerDown = (event: PointerEvent) => {
        pressedOutside = isOutside(event);
      };
      const onPointerUp = (event: PointerEvent) => {
        if (pressedOutside && isOutside(event)) {
          dialog.close();
        }
        pressedOutside = false;
      };
      dialog.addEventListener("pointerdown", onPointerDown);
      dialog.addEventListener("pointerup", onPointerUp);
      cleanupPointerFallback = () => {
        dialog.removeEventListener("pointerdown", onPointerDown);
        dialog.removeEventListener("pointerup", onPointerUp);
      };
    }

    return () => {
      dialog.removeEventListener("close", handleClose);
      if (cleanupPointerFallback) {
        cleanupPointerFallback();
      }
    };
  }, [dialogRef, onClose]);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) {
      return;
    }
    if (isOpen && !dialog.open) {
      dialog.showModal();
    } else if (!isOpen && dialog.open) {
      dialog.close();
    }
  }, [dialogRef, isOpen]);
}
