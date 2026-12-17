import type { JSX } from "@solidjs/web";
import {
  SegmentedControl as SdkSegmentedControl,
  SegmentedControlIndicator,
  SegmentedControlItem,
} from "@ui-sdk/solid/segmented-control";
import { For } from "solid-js";
import { combineClass, cx } from "./classes";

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
  fullWidth?: boolean;
  class?: JSX.ClassValue;
}

export function SegmentedControl<T extends string>(props: SegmentedControlProps<T>) {
  return (
    <SdkSegmentedControl<T>
      aria-label={props.ariaLabel}
      value={props.value}
      onValueChange={(next) => {
        if (next !== null) {
          props.onValueChange(next);
        }
      }}
      disabled={props.disabled}
      class={combineClass(
        cx(
          "relative isolate items-stretch gap-0.5 rounded-md border border-border-subtle bg-surface-muted p-0.5",
          props.fullWidth ? "flex w-full" : "inline-flex"
        ),
        props.class
      )}
    >
      <SegmentedControlIndicator class="pointer-events-none absolute top-[var(--segmented-control-indicator-top)] left-[var(--segmented-control-indicator-left)] z-0 h-[var(--segmented-control-indicator-height)] w-[var(--segmented-control-indicator-width)] rounded-[5px] border border-border-subtle bg-surface shadow-2xs transition-[left,top,width,height] duration-150 ease-out data-[activation-direction=none]:transition-none" />
      <For each={props.options}>
        {(option) => (
          <SegmentedControlItem
            value={option.value}
            disabled={option.disabled}
            class={cx(
              "relative z-1 inline-flex min-h-7 cursor-pointer items-center justify-center rounded-[5px] border-0 bg-transparent py-1 text-xs font-medium whitespace-nowrap text-text-secondary select-none transition-colors hover:not-data-[disabled]:text-text-primary data-[checked]:font-semibold data-[checked]:text-text-primary data-[disabled]:cursor-not-allowed data-[disabled]:opacity-50 forced-colors:data-[checked]:outline-2 forced-colors:data-[checked]:-outline-offset-2 forced-colors:data-[checked]:outline-[Highlight]",
              props.fullWidth ? "min-w-0 flex-1 px-2" : "px-2.5"
            )}
          >
            {option.label}
          </SegmentedControlItem>
        )}
      </For>
    </SdkSegmentedControl>
  );
}
