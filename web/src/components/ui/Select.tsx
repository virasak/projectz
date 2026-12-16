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
import { Check, ChevronDown } from "./icons";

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
        class={combineClass(
          "group inline-flex h-9 w-full min-w-0 items-center justify-between gap-2 rounded-md border border-border-subtle bg-surface px-3 text-sm text-text-primary shadow-2xs transition-colors hover:border-border-strong focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring disabled:cursor-not-allowed disabled:opacity-55",
          props.class
        )}
      >
        <SelectValue
          placeholder={props.placeholder}
          class="min-w-0 truncate text-left data-[placeholder]:text-text-muted"
        />
        <ChevronDown
          class="size-4 shrink-0 text-text-muted transition-transform duration-150 group-data-[open]:rotate-180"
          aria-hidden="true"
        />
      </SelectTrigger>
      <SelectContent class="fixed z-100 m-0 max-h-[min(320px,var(--available-height,320px))] min-w-[max(12rem,var(--anchor-width,12rem))] max-w-[min(360px,calc(100vw-1rem))] overflow-y-auto overscroll-contain rounded-lg border border-border-strong bg-elevated p-1 text-text-primary shadow-xl outline-none opacity-100 transition-opacity duration-120 data-[starting-style]:opacity-0 data-[ending-style]:opacity-0 data-[presentation=sheet]:max-w-[calc(100vw-1rem)] data-[presentation=sheet]:pb-[max(0.5rem,env(safe-area-inset-bottom,0px))]">
        <SelectList class="flex flex-col gap-0.5">
          <For each={internalItems()} keyed={(option) => option.value}>
            {(option) => (
              <SelectItem
                value={option().value}
                label={option().label}
                disabled={option().disabled}
                class="flex min-h-8 cursor-pointer items-center justify-between gap-2 rounded-md px-2.5 py-1.5 text-sm text-text-primary select-none outline-none data-[highlighted]:bg-surface-muted data-[selected]:bg-accent-soft data-[selected]:font-semibold data-[selected]:text-accent data-[disabled]:cursor-not-allowed data-[disabled]:opacity-50"
              >
                <SelectItemText class="min-w-0 truncate">{option().label}</SelectItemText>
                <SelectItemIndicator class="inline-flex shrink-0 items-center">
                  <Check class="size-3.5" aria-hidden="true" />
                </SelectItemIndicator>
              </SelectItem>
            )}
          </For>
        </SelectList>
      </SelectContent>
    </SdkSelect>
  );
}
