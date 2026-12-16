import type { JSX } from "@solidjs/web";
import {
  MeterIndicator,
  MeterLabel,
  type MeterLabelDetails,
  MeterTrack,
  MeterValue,
  Meter as SdkMeter,
} from "@ui-sdk/solid/meter";
import { combineClass } from "./classes";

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

export function Meter(props: MeterProps) {
  return (
    <SdkMeter
      value={props.value}
      min={props.min ?? 0}
      max={props.max}
      getValueLabel={props.getValueLabel}
      class={combineClass("meter-row", props.class)}
    >
      <div class="meter-label">
        <MeterLabel>{props.label}</MeterLabel>
        <MeterValue class="mono">{props.displayValue}</MeterValue>
      </div>
      <MeterTrack class="meter-track">
        <MeterIndicator class="meter-fill" data-level={props.level ?? "ok"} />
      </MeterTrack>
    </SdkMeter>
  );
}
