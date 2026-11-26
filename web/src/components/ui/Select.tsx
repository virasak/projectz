import {
  Select as SdkSelect,
  SelectContent,
  SelectItem,
  SelectItemIndicator,
  SelectItemText,
  SelectList,
  SelectTrigger,
  SelectValue,
} from "@ui-sdk/react/select";
import { cx } from "./classes";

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
  className?: string;
}

function ChevronDownIcon() {
  return (
    <svg
      className="select-chevron"
      viewBox="0 0 16 16"
      width="16"
      height="16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.75"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M4 6l4 4 4-4" />
    </svg>
  );
}

function CheckIcon() {
  return (
    <svg
      className="select-check"
      viewBox="0 0 16 16"
      width="14"
      height="14"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M3.5 8.5l3 3 6-6.5" />
    </svg>
  );
}

export function Select({
  id,
  ariaLabel,
  ariaLabelledBy,
  name,
  value,
  onValueChange,
  options,
  placeholder,
  disabled,
  required,
  className,
}: SelectProps) {
  const hasEmptyOption = options.some((option) => option.value === "");

  const toInternal = (raw: string): string =>
    hasEmptyOption && raw === "" ? EMPTY_VALUE_SENTINEL : raw;

  const fromInternal = (internal: string): string =>
    hasEmptyOption && internal === EMPTY_VALUE_SENTINEL ? "" : internal;

  const internalItems = options.map((option) => ({
    value: toInternal(option.value),
    label: option.label,
    disabled: option.disabled,
  }));

  const resolvedValue: string | null =
    value === null
      ? null
      : value === ""
        ? hasEmptyOption
          ? EMPTY_VALUE_SENTINEL
          : null
        : value;

  return (
    <SdkSelect<string>
      items={internalItems}
      value={resolvedValue}
      onValueChange={(next) => {
        if (next === null) {
          onValueChange("");
          return;
        }
        onValueChange(fromInternal(next));
      }}
      placeholder={placeholder}
      disabled={disabled}
      name={name}
      required={required}
    >
      <SelectTrigger
        id={id}
        aria-label={ariaLabel}
        aria-labelledby={ariaLabelledBy}
        className={cx("ui-select-trigger", className)}
      >
        <SelectValue placeholder={placeholder} className="ui-select-value" />
        <ChevronDownIcon />
      </SelectTrigger>
      <SelectContent className="ui-select-content">
        <SelectList className="ui-select-list">
          {internalItems.map((option) => (
            <SelectItem
              key={option.value}
              value={option.value}
              label={option.label}
              disabled={option.disabled}
              className="ui-select-item"
            >
              <SelectItemText className="ui-select-item-text">{option.label}</SelectItemText>
              <SelectItemIndicator className="ui-select-item-indicator">
                <CheckIcon />
              </SelectItemIndicator>
            </SelectItem>
          ))}
        </SelectList>
      </SelectContent>
    </SdkSelect>
  );
}
