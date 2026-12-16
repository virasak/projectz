import type { JSX } from "@solidjs/web";
import {
  Select as SdkSelect,
  SelectContent,
  SelectItem,
  SelectItemIndicator,
  SelectItemText,
  SelectList,
  SelectTrigger,
  SelectValue,
} from "@ui-sdk/solid/select";
import { createMemo, For } from "solid-js";
import { combineClass } from "./classes";

const EMPTY_VALUE_SENTINEL = "__ui_sdk_empty_option__";

export interface SelectOption {
  readonly value: string;
  readonly label: string;
  readonly disabled?: boolean;
}

export interface SelectProps {
  id?: string;
  ariaLabel?: string;
  ariaLabelledBy?: string;
  name?: string;
  value: string | null;
  onValueChange: (value: string) => void;
  options: readonly SelectOption[];
  placeholder?: string;
  disabled?: boolean;
  required?: boolean;
  class?: JSX.ClassValue;
}

function ChevronDownIcon() {
  return (
    <svg
      class="select-chevron"
      viewBox="0 0 16 16"
      width="16"
      height="16"
      fill="none"
      stroke="currentColor"
      stroke-width="1.75"
      stroke-linecap="round"
      stroke-linejoin="round"
      aria-hidden="true"
    >
      <path d="M4 6l4 4 4-4" />
    </svg>
  );
}

function CheckIcon() {
  return (
    <svg
      class="select-check"
      viewBox="0 0 16 16"
      width="14"
      height="14"
      fill="none"
      stroke="currentColor"
      stroke-width="2"
      stroke-linecap="round"
      stroke-linejoin="round"
      aria-hidden="true"
    >
      <path d="M3.5 8.5l3 3 6-6.5" />
    </svg>
  );
}

export function Select(props: SelectProps) {
  const hasEmptyOption = createMemo(() => props.options.some((option) => option.value === ""));

  const toInternal = (raw: string): string =>
    hasEmptyOption() && raw === "" ? EMPTY_VALUE_SENTINEL : raw;

  const fromInternal = (internal: string): string =>
    hasEmptyOption() && internal === EMPTY_VALUE_SENTINEL ? "" : internal;

  const internalItems = createMemo(() =>
    props.options.map((option) => ({
      value: toInternal(option.value),
      label: option.label,
      disabled: option.disabled,
    }))
  );

  const resolvedValue = createMemo<string | null>(() => {
    const val = props.value;
    if (val === null) return null;
    if (val === "") return hasEmptyOption() ? EMPTY_VALUE_SENTINEL : null;
    return val;
  });

  return (
    <SdkSelect<string>
      items={internalItems()}
      value={resolvedValue()}
      onValueChange={(next) => {
        if (next === null) {
          props.onValueChange("");
          return;
        }
        props.onValueChange(fromInternal(next));
      }}
      placeholder={props.placeholder}
      disabled={props.disabled}
      name={props.name}
      required={props.required}
    >
      <SelectTrigger
        id={props.id}
        aria-label={props.ariaLabel}
        aria-labelledby={props.ariaLabelledBy}
        class={combineClass("ui-select-trigger", props.class)}
      >
        <SelectValue placeholder={props.placeholder} class="ui-select-value" />
        <ChevronDownIcon />
      </SelectTrigger>
      <SelectContent class="ui-select-content">
        <SelectList class="ui-select-list">
          <For each={internalItems()}>
            {(option) => (
              <SelectItem
                value={option.value}
                label={option.label}
                disabled={option.disabled}
                class="ui-select-item"
              >
                <SelectItemText class="ui-select-item-text">{option.label}</SelectItemText>
                <SelectItemIndicator class="ui-select-item-indicator">
                  <CheckIcon />
                </SelectItemIndicator>
              </SelectItem>
            )}
          </For>
        </SelectList>
      </SelectContent>
    </SdkSelect>
  );
}
