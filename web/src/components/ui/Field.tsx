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
import { combineClass, cx } from "./classes";
import { Check } from "./icons";

export const INPUT_BASE_CLASS =
  "w-full min-h-9 rounded-md border border-border-subtle bg-surface px-3 py-1.5 text-sm text-text-primary placeholder:text-text-muted shadow-2xs transition-colors focus:border-accent focus:outline-none focus-visible:outline-2 focus-visible:outline-offset-0 focus-visible:outline-focus-ring disabled:opacity-60 disabled:bg-surface-muted aria-invalid:border-status-quarantine-fg data-[invalid]:border-status-quarantine-fg";

export function Field(props: ComponentProps<typeof SdkField>) {
  const rest = omit(props, "class");
  return <SdkField {...rest} class={combineClass("flex min-w-0 flex-col gap-1.5", props.class)} />;
}

export function FieldLabel(props: ComponentProps<typeof SdkFieldLabel>) {
  const rest = omit(props, "class");
  return (
    <SdkFieldLabel
      {...rest}
      class={combineClass("text-xs font-medium text-text-secondary", props.class)}
    />
  );
}

export function FieldDescription(props: ComponentProps<typeof SdkFieldDescription>) {
  const rest = omit(props, "class");
  return (
    <SdkFieldDescription
      {...rest}
      class={combineClass("text-xs leading-relaxed text-text-muted", props.class)}
    />
  );
}

export function FieldError(props: ComponentProps<typeof SdkFieldError>) {
  const rest = omit(props, "class");
  return (
    <SdkFieldError
      {...rest}
      class={combineClass("text-xs font-medium text-status-quarantine-fg", props.class)}
    />
  );
}

export function FieldSet(props: ComponentProps<typeof SdkFieldSet>) {
  const rest = omit(props, "class");
  return (
    <SdkFieldSet
      {...rest}
      class={combineClass("m-0 flex min-w-0 flex-col gap-2 border-0 p-0", props.class)}
    />
  );
}

export function FieldLegend(props: ComponentProps<typeof SdkFieldLegend>) {
  const rest = omit(props, "class");
  return (
    <SdkFieldLegend
      {...rest}
      class={combineClass("p-0 text-xs font-semibold text-text-primary", props.class)}
    />
  );
}

export function Label(props: ComponentProps<typeof SdkLabel>) {
  const rest = omit(props, "class");
  return (
    <SdkLabel
      {...rest}
      class={combineClass("text-xs font-medium text-text-secondary", props.class)}
    />
  );
}

export function TextInput(props: ComponentProps<typeof Input>) {
  const rest = omit(props, "class");
  return <Input {...rest} class={combineClass(INPUT_BASE_CLASS, props.class)} />;
}

export function TextArea(props: ComponentProps<typeof Textarea>) {
  const rest = omit(props, "class");
  return (
    <Textarea
      {...rest}
      class={combineClass(
        cx(INPUT_BASE_CLASS, "min-h-24 py-2 font-mono text-[13px] leading-relaxed"),
        props.class
      )}
    />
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
    <SdkLabel
      class={combineClass(
        cx(
          "inline-flex min-h-8 cursor-pointer items-center gap-2.5 text-sm text-text-primary select-none",
          props.disabled && "cursor-not-allowed opacity-60"
        ),
        props.class
      )}
    >
      <Checkbox
        id={props.id}
        name={props.name}
        value={props.value}
        checked={props.checked}
        onCheckedChange={(next) => props.onCheckedChange(next === true)}
        disabled={props.disabled}
        class="inline-flex size-4 shrink-0 items-center justify-center rounded border border-border-strong bg-surface text-white transition-colors data-[checked]:border-accent-solid data-[checked]:bg-accent-solid data-[disabled]:cursor-not-allowed data-[disabled]:opacity-55 forced-colors:data-[checked]:border-[Highlight] forced-colors:data-[checked]:bg-[Highlight] forced-colors:data-[checked]:text-[HighlightText]"
      >
        <CheckboxIndicator class="inline-flex items-center justify-center">
          <Check class="size-3 stroke-[2.5]" aria-hidden="true" />
        </CheckboxIndicator>
      </Checkbox>
      <span class="min-w-0 leading-snug">{props.children}</span>
    </SdkLabel>
  );
}
