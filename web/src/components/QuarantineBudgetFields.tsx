import { For, Show } from "solid-js";
import {
  QUARANTINE_RESET_FIELD_CONFIGS,
  QUARANTINE_RESET_HELPER_TEXT,
  type QuarantineResetField,
  type QuarantineResetInputs,
} from "../lib/budgetReset";
import { Field, FieldError, FieldLabel, TextInput } from "./ui/Field";

export interface QuarantineBudgetFieldsProps {
  inputs: QuarantineResetInputs;
  fieldErrors: Partial<Record<QuarantineResetField, string>>;
  disabled?: boolean;
  gridClass?: string;
  onFieldChange: (field: QuarantineResetField, value: string) => void;
}

export function QuarantineBudgetFields(props: QuarantineBudgetFieldsProps) {
  return (
    <div class="flex flex-col gap-2">
      <div class={props.gridClass ?? "grid grid-cols-1 gap-3 sm:grid-cols-2"}>
        <For each={QUARANTINE_RESET_FIELD_CONFIGS}>
          {(cfg) => (
            <Field name={cfg.field} invalid={props.fieldErrors[cfg.field] ? true : undefined}>
              <FieldLabel>{cfg.label}</FieldLabel>
              <TextInput
                type="number"
                inputmode={cfg.inputmode}
                min={cfg.min}
                max={cfg.max}
                step={cfg.step}
                disabled={props.disabled}
                value={props.inputs[cfg.field]}
                onValueChange={(next) => props.onFieldChange(cfg.field, next)}
              />
              <Show when={props.fieldErrors[cfg.field]}>
                {(err) => <FieldError match>{err()}</FieldError>}
              </Show>
            </Field>
          )}
        </For>
      </div>
      <p class="m-0 text-xs text-text-muted">{QUARANTINE_RESET_HELPER_TEXT}</p>
    </div>
  );
}
