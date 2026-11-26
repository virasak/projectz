import { Checkbox, CheckboxIndicator } from "@ui-sdk/react/checkbox";
import {
  Field as SdkField,
  FieldDescription as SdkFieldDescription,
  FieldError as SdkFieldError,
  FieldLabel as SdkFieldLabel,
  FieldLegend as SdkFieldLegend,
  FieldSet as SdkFieldSet,
} from "@ui-sdk/react/field";
import { Input } from "@ui-sdk/react/input";
import { Label as SdkLabel } from "@ui-sdk/react/label";
import { Textarea } from "@ui-sdk/react/textarea";
import type { ComponentProps, ReactNode } from "react";
import { cx } from "./classes";

function combineClassName<State>(
  base: string,
  className: string | ((state: State) => string | undefined) | undefined
): string | ((state: State) => string | undefined) {
  if (typeof className === "function") {
    return (state: State) => cx(base, className(state));
  }
  return cx(base, className);
}

export function Field({
  className,
  ...props
}: ComponentProps<typeof SdkField>) {
  return <SdkField {...props} className={combineClassName("field-stack", className)} />;
}

export function FieldLabel({
  className,
  ...props
}: ComponentProps<typeof SdkFieldLabel>) {
  return (
    <SdkFieldLabel
      {...props}
      className={combineClassName("ui-field-label", className)}
    />
  );
}

export function FieldDescription({
  className,
  ...props
}: ComponentProps<typeof SdkFieldDescription>) {
  return (
    <SdkFieldDescription
      {...props}
      className={combineClassName("field-hint", className)}
    />
  );
}

export function FieldError({
  className,
  ...props
}: ComponentProps<typeof SdkFieldError>) {
  return (
    <SdkFieldError
      {...props}
      className={combineClassName("field-error", className)}
    />
  );
}

export function FieldSet({
  className,
  ...props
}: ComponentProps<typeof SdkFieldSet>) {
  return (
    <SdkFieldSet
      {...props}
      className={combineClassName("field-stack", className)}
    />
  );
}

export function FieldLegend({
  className,
  ...props
}: ComponentProps<typeof SdkFieldLegend>) {
  return (
    <SdkFieldLegend
      {...props}
      className={combineClassName("ui-field-legend", className)}
    />
  );
}

export function Label({
  className,
  ...props
}: ComponentProps<typeof SdkLabel>) {
  return <SdkLabel {...props} className={combineClassName("ui-label", className)} />;
}

export function TextInput({
  className,
  ...props
}: ComponentProps<typeof Input>) {
  return <Input {...props} className={combineClassName("ui-input", className)} />;
}

export function TextArea({
  className,
  ...props
}: ComponentProps<typeof Textarea>) {
  return <Textarea {...props} className={combineClassName("ui-textarea", className)} />;
}

function CheckboxCheckIcon() {
  return (
    <svg
      viewBox="0 0 14 14"
      width="11"
      height="11"
      fill="none"
      stroke="currentColor"
      strokeWidth="2.2"
      strokeLinecap="round"
      strokeLinejoin="round"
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
  className?: string;
  children: ReactNode;
}

export function CheckboxRow({
  id,
  name,
  value,
  checked,
  onCheckedChange,
  disabled,
  className,
  children,
}: CheckboxRowProps) {
  return (
    <SdkLabel className={cx("checkbox-row", className)}>
      <Checkbox
        id={id}
        name={name}
        value={value}
        checked={checked}
        onCheckedChange={(next) => onCheckedChange(next === true)}
        disabled={disabled}
        className="ui-checkbox"
      >
        <CheckboxIndicator className="ui-checkbox-indicator">
          <CheckboxCheckIcon />
        </CheckboxIndicator>
      </Checkbox>
      <span className="checkbox-row-label">{children}</span>
    </SdkLabel>
  );
}
