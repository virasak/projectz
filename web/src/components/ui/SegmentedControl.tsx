import type { JSX } from "@solidjs/web";
import {
  SegmentedControl as SdkSegmentedControl,
  SegmentedControlIndicator,
  SegmentedControlItem,
} from "@ui-sdk/solid/segmented-control";
import { For } from "solid-js";
import { combineClass } from "./classes";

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
      class={combineClass("theme-toggle", props.class)}
    >
      <SegmentedControlIndicator class="theme-toggle-indicator" />
      <For each={props.options}>
        {(option) => (
          <SegmentedControlItem
            value={option.value}
            disabled={option.disabled}
            class="theme-toggle-item"
          >
            {option.label}
          </SegmentedControlItem>
        )}
      </For>
    </SdkSegmentedControl>
  );
}
