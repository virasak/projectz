import type { JSX } from "@solidjs/web";
import {
  MeterIndicator,
  MeterLabel,
  type MeterLabelDetails,
  MeterTrack,
  MeterValue,
  Meter as SdkMeter,
} from "@ui-sdk/solid/meter";
import { combineClass, cx } from "./classes";

export type MeterLevel = "ok" | "warn" | "over";

export interface MeterProps {
  label: string;
  value: number;
  min?: number;
  max: number;
  displayValue: string;
  level?: MeterLevel;
  getValueLabel?: (value: number, details: MeterLabelDetails) => string;
  class?: JSX.ClassValue;
}

const INDICATOR_LEVEL_CLASSES: Record<MeterLevel, string> = {
  ok: "bg-accent-solid",
  warn: "bg-status-approval-fg",
  over: "bg-status-quarantine-fg",
};

export function Meter(props: MeterProps) {
  return (
    <SdkMeter
      value={props.value}
      min={props.min ?? 0}
      max={props.max}
      getValueLabel={props.getValueLabel}
      class={combineClass("flex w-full flex-col gap-1 text-xs text-text-secondary", props.class)}
    >
      <div class="flex items-center justify-between gap-2 tabular-nums">
        <MeterLabel class="truncate font-medium">{props.label}</MeterLabel>
        <MeterValue class="shrink-0 font-mono text-[11px] text-text-muted">
          {props.displayValue}
        </MeterValue>
      </div>
      <MeterTrack class="relative h-1.5 w-full overflow-hidden rounded-full bg-surface-muted forced-colors:border forced-colors:border-[CanvasText]">
        <MeterIndicator
          class={cx(
            "absolute inset-y-0 rounded-full transition-[width] duration-150 forced-colors:bg-[Highlight]",
            INDICATOR_LEVEL_CLASSES[props.level ?? "ok"]
          )}
          data-level={props.level ?? "ok"}
        />
      </MeterTrack>
    </SdkMeter>
  );
}
