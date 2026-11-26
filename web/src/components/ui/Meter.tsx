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
      className={cx("meter-row", className)}
    >
      <div className="meter-label">
        <MeterLabel>{label}</MeterLabel>
        <MeterValue className="mono">{displayValue}</MeterValue>
      </div>
      <MeterTrack className="meter-track">
        <MeterIndicator className="meter-fill" data-level={level} />
      </MeterTrack>
    </SdkMeter>
  );
}
