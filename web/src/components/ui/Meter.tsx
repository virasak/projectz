import {
  Meter as SdkMeter,
  MeterIndicator,
  MeterLabel,
  MeterTrack,
  MeterValue,
  type MeterLabelDetails,
} from "@ui-sdk/react/meter";
import { cx } from "./classes";

export type MeterLevel = "ok" | "warn" | "over";

export interface MeterProps {
  label: string;
  value: number;
  min?: number;
  max: number;
  displayValue: string;
  level?: MeterLevel;
  getValueLabel?: (value: number, details: MeterLabelDetails) => string;
  className?: string;
}

const INDICATOR_LEVEL_CLASSES: Record<MeterLevel, string> = {
  ok: "bg-accent-solid",
  warn: "bg-status-approval-fg",
  over: "bg-status-quarantine-fg",
};

export function Meter({
  label,
  value,
  min = 0,
  max,
  displayValue,
  level = "ok",
  getValueLabel,
  className,
}: MeterProps) {
  return (
    <SdkMeter
      value={value}
      min={min}
      max={max}
      getValueLabel={getValueLabel}
      className={cx("flex w-full flex-col gap-1 text-xs text-text-secondary", className)}
    >
      <div className="flex items-center justify-between gap-2 tabular-nums">
        <MeterLabel className="truncate font-medium">{label}</MeterLabel>
        <MeterValue className="shrink-0 font-mono text-[11px] text-text-muted">
          {displayValue}
        </MeterValue>
      </div>
      <MeterTrack className="relative h-1.5 w-full overflow-hidden rounded-full bg-surface-muted forced-colors:border forced-colors:border-[CanvasText]">
        <MeterIndicator
          className={cx(
            "absolute inset-y-0 rounded-full transition-[width] duration-150 forced-colors:bg-[Highlight]",
            INDICATOR_LEVEL_CLASSES[level]
          )}
          data-level={level}
        />
      </MeterTrack>
    </SdkMeter>
  );
}
