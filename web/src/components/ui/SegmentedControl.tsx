import {
  SegmentedControl as SdkSegmentedControl,
  SegmentedControlIndicator,
  SegmentedControlItem,
} from "@ui-sdk/react/segmented-control";
import { cx } from "./classes";

export interface SegmentedOption<T extends string> {
  readonly value: T;
  readonly label: string;
  readonly disabled?: boolean;
}

export interface SegmentedControlProps<T extends string> {
  ariaLabel: string;
  value: T;
  onValueChange: (value: T) => void;
  options: readonly SegmentedOption<T>[];
  disabled?: boolean;
  className?: string;
}

export function SegmentedControl<T extends string>({
  ariaLabel,
  value,
  onValueChange,
  options,
  disabled,
  className,
}: SegmentedControlProps<T>) {
  return (
    <SdkSegmentedControl<T>
      aria-label={ariaLabel}
      value={value}
      onValueChange={(next) => {
        if (next !== null) {
          onValueChange(next);
        }
      }}
      disabled={disabled}
      className={cx(
        "relative isolate inline-flex items-stretch gap-0.5 rounded-md border border-border-subtle bg-surface-muted p-0.5",
        className
      )}
    >
      <SegmentedControlIndicator className="pointer-events-none absolute top-[var(--segmented-control-indicator-top)] left-[var(--segmented-control-indicator-left)] z-0 h-[var(--segmented-control-indicator-height)] w-[var(--segmented-control-indicator-width)] rounded-[5px] border border-border-subtle bg-surface shadow-2xs transition-[left,top,width,height] duration-150 ease-out data-[activation-direction=none]:transition-none" />
      {options.map((option) => (
        <SegmentedControlItem
          key={option.value}
          value={option.value}
          disabled={option.disabled}
          className="relative z-1 inline-flex min-h-7 cursor-pointer items-center justify-center rounded-[5px] border-0 bg-transparent px-2.5 py-1 text-xs font-medium whitespace-nowrap text-text-secondary select-none transition-colors hover:not-data-[disabled]:text-text-primary data-[checked]:font-semibold data-[checked]:text-text-primary data-[disabled]:cursor-not-allowed data-[disabled]:opacity-50 forced-colors:data-[checked]:outline-2 forced-colors:data-[checked]:-outline-offset-2 forced-colors:data-[checked]:outline-[Highlight]"
        >
          {option.label}
        </SegmentedControlItem>
      ))}
    </SdkSegmentedControl>
  );
}
