import type { JSX } from "@solidjs/web";
import { Checkbox, CheckboxIndicator } from "@ui-sdk/solid/checkbox";
import {
  Field as SdkField,
  FieldDescription as SdkFieldDescription,
  FieldError as SdkFieldError,
  FieldLabel as SdkFieldLabel,
  FieldLegend as SdkFieldLegend,
  FieldSet as SdkFieldSet,
} from "@ui-sdk/solid/field";
import { Input } from "@ui-sdk/solid/input";
import { Label as SdkLabel } from "@ui-sdk/solid/label";
import { Textarea } from "@ui-sdk/solid/textarea";
import { type ComponentProps, omit } from "solid-js";
import { combineClass } from "./classes";

export function Field(props: ComponentProps<typeof SdkField>) {
  const rest = omit(props, "class");
  return <SdkField {...rest} class={combineClass("field-stack", props.class)} />;
}

export function FieldLabel(props: ComponentProps<typeof SdkFieldLabel>) {
  const rest = omit(props, "class");
  return <SdkFieldLabel {...rest} class={combineClass("ui-field-label", props.class)} />;
}

export function FieldDescription(props: ComponentProps<typeof SdkFieldDescription>) {
  const rest = omit(props, "class");
  return <SdkFieldDescription {...rest} class={combineClass("field-hint", props.class)} />;
}

export function FieldError(props: ComponentProps<typeof SdkFieldError>) {
  const rest = omit(props, "class");
  return <SdkFieldError {...rest} class={combineClass("field-error", props.class)} />;
}

export function FieldSet(props: ComponentProps<typeof SdkFieldSet>) {
  const rest = omit(props, "class");
  return <SdkFieldSet {...rest} class={combineClass("field-stack", props.class)} />;
}

export function FieldLegend(props: ComponentProps<typeof SdkFieldLegend>) {
  const rest = omit(props, "class");
  return <SdkFieldLegend {...rest} class={combineClass("ui-field-legend", props.class)} />;
}

export function Label(props: ComponentProps<typeof SdkLabel>) {
  const rest = omit(props, "class");
  return <SdkLabel {...rest} class={combineClass("ui-label", props.class)} />;
}

export function TextInput(props: ComponentProps<typeof Input>) {
  const rest = omit(props, "class");
  return <Input {...rest} class={combineClass("ui-input", props.class)} />;
}

export function TextArea(props: ComponentProps<typeof Textarea>) {
  const rest = omit(props, "class");
  return <Textarea {...rest} class={combineClass("ui-textarea", props.class)} />;
}

function CheckboxCheckIcon() {
  return (
    <svg
      viewBox="0 0 14 14"
      width="11"
      height="11"
      fill="none"
      stroke="currentColor"
      stroke-width="2.2"
      stroke-linecap="round"
      stroke-linejoin="round"
      aria-hidden="true"
    >
      <path d="M2.5 7.5l3 3 6-6.5" />
    </svg>
  );
}

export interface CheckboxRowProps {
  id?: string;
  name?: string;
  value?: string;
  checked: boolean;
  onCheckedChange: (checked: boolean) => void;
  disabled?: boolean;
  class?: JSX.ClassValue;
  children: JSX.Element;
}

export function CheckboxRow(props: CheckboxRowProps) {
  return (
    <SdkLabel class={combineClass("checkbox-row", props.class)}>
      <Checkbox
        id={props.id}
        name={props.name}
        value={props.value}
        checked={props.checked}
        onCheckedChange={(next) => props.onCheckedChange(next === true)}
        disabled={props.disabled}
        class="ui-checkbox"
      >
        <CheckboxIndicator class="ui-checkbox-indicator">
          <CheckboxCheckIcon />
        </CheckboxIndicator>
      </Checkbox>
      <span class="checkbox-row-label">{props.children}</span>
    </SdkLabel>
  );
}
