import type { JSX } from "@solidjs/web";
import { Show } from "solid-js";
import { PILL_BASE, PILL_NEUTRAL, STATUS_PILL_CLASSES } from "../StatusBadge";
import { Button } from "../ui/Button";
import { cx } from "../ui/classes";
import { CheckboxRow, INPUT_BASE_CLASS } from "../ui/Field";
import { Eye, EyeOff } from "../ui/icons";

export interface SecretInputFieldProps {
  inputId: string;
  helpId: string;
  name: string;
  label: string;
  hasStored: boolean;
  value: string;
  onValueChange: (next: string) => void;
  show: boolean;
  onToggleShow: () => void;
  showAriaLabel: string;
  clear: boolean;
  onClearChange: (checked: boolean) => void;
  clearName: string;
  clearLabel: string;
  placeholder: string;
  helpText: string;
  disabled?: boolean;
  extraAction?: JSX.Element;
}

export function SecretInputField(props: SecretInputFieldProps) {
  return (
    <div class="flex flex-col gap-1.5">
      <div class="flex flex-wrap items-center justify-between gap-2">
        <label for={props.inputId} class="text-xs font-medium text-text-secondary">
          {props.label}
        </label>
        <span
          class={props.hasStored ? cx(PILL_BASE, STATUS_PILL_CLASSES.done) : PILL_NEUTRAL}
          data-status={props.hasStored ? "done" : undefined}
        >
          {props.hasStored ? "Configured" : "Not set"}
        </span>
      </div>
      <div class="flex flex-wrap items-center gap-2">
        <input
          id={props.inputId}
          name={props.name}
          type={props.show ? "text" : "password"}
          autocomplete="new-password"
          autocorrect="off"
          autocapitalize="none"
          spellcheck={false}
          value={props.value}
          disabled={props.disabled || props.clear}
          aria-describedby={props.helpId}
          placeholder={props.placeholder}
          onInput={(e) => {
            const val = e.currentTarget.value;
            props.onValueChange(val);
            if (val.length > 0 && props.clear) {
              props.onClearChange(false);
            }
          }}
          class={cx(INPUT_BASE_CLASS, "min-w-0 flex-1 font-mono")}
        />
        <Button
          type="button"
          size="sm"
          aria-controls={props.inputId}
          aria-label={props.showAriaLabel}
          onClick={() => props.onToggleShow()}
        >
          <Show when={props.show} fallback={<Eye class="size-3.5 shrink-0" aria-hidden="true" />}>
            <EyeOff class="size-3.5 shrink-0" aria-hidden="true" />
          </Show>
          <span>{props.show ? "Hide" : "Show"}</span>
        </Button>
        {props.extraAction}
      </div>
      <span id={props.helpId} class="text-xs leading-relaxed text-text-muted">
        {props.helpText}
      </span>
      <Show when={props.hasStored}>
        <CheckboxRow
          name={props.clearName}
          checked={props.clear}
          disabled={props.disabled}
          onCheckedChange={(checked) => {
            props.onClearChange(checked);
            if (checked) {
              props.onValueChange("");
            }
          }}
        >
          {props.clearLabel}
        </CheckboxRow>
      </Show>
    </div>
  );
}
