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
import { Check } from "lucide-react";
import type { ComponentProps, ReactNode } from "react";
import { cx } from "./classes";

export const INPUT_BASE_CLASS =
  "w-full min-h-9 rounded-md border border-border-subtle bg-surface px-3 py-1.5 text-sm text-text-primary placeholder:text-text-muted shadow-2xs transition-colors focus:border-accent focus:outline-none focus-visible:outline-2 focus-visible:outline-offset-0 focus-visible:outline-focus-ring disabled:opacity-60 disabled:bg-surface-muted aria-invalid:border-status-quarantine-fg data-[invalid]:border-status-quarantine-fg";

function combineClassName<State>(
  base: string,
  className: string | ((state: State) => string | undefined) | undefined
): string | ((state: State) => string | undefined) {
  if (typeof className === "function") {
    return (state: State) => cx(base, className(state));
  }
  return cx(base, className);
}

export function Field({ className, ...props }: ComponentProps<typeof SdkField>) {
  return <SdkField {...props} className={combineClassName("flex min-w-0 flex-col gap-1.5", className)} />;
}

export function FieldLabel({ className, ...props }: ComponentProps<typeof SdkFieldLabel>) {
  return (
    <SdkFieldLabel
      {...props}
      className={combineClassName("text-xs font-medium text-text-secondary", className)}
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
      className={combineClassName("text-xs leading-relaxed text-text-muted", className)}
    />
  );
}

export function FieldError({ className, ...props }: ComponentProps<typeof SdkFieldError>) {
  return (
    <SdkFieldError
      {...props}
      className={combineClassName("text-xs font-medium text-status-quarantine-fg", className)}
    />
  );
}

export function FieldSet({ className, ...props }: ComponentProps<typeof SdkFieldSet>) {
  return (
    <SdkFieldSet
      {...props}
      className={combineClassName("m-0 flex min-w-0 flex-col gap-2 border-0 p-0", className)}
    />
  );
}

export function FieldLegend({ className, ...props }: ComponentProps<typeof SdkFieldLegend>) {
  return (
    <SdkFieldLegend
      {...props}
      className={combineClassName("p-0 text-xs font-semibold text-text-primary", className)}
    />
  );
}

export function Label({ className, ...props }: ComponentProps<typeof SdkLabel>) {
  return (
    <SdkLabel
      {...props}
      className={combineClassName("text-xs font-medium text-text-secondary", className)}
    />
  );
}

export function TextInput({ className, ...props }: ComponentProps<typeof Input>) {
  return <Input {...props} className={combineClassName(INPUT_BASE_CLASS, className)} />;
}

export function TextArea({ className, ...props }: ComponentProps<typeof Textarea>) {
  return (
    <Textarea
      {...props}
      className={combineClassName(
        cx(INPUT_BASE_CLASS, "min-h-24 py-2 font-mono text-[13px] leading-relaxed"),
        className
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
    <SdkLabel
      className={cx(
        "inline-flex min-h-8 cursor-pointer items-center gap-2.5 text-sm text-text-primary select-none",
        disabled && "cursor-not-allowed opacity-60",
        className
      )}
    >
      <Checkbox
        id={id}
        name={name}
        value={value}
        checked={checked}
        onCheckedChange={(next) => onCheckedChange(next === true)}
        disabled={disabled}
        className="inline-flex size-4 shrink-0 items-center justify-center rounded border border-border-strong bg-surface text-white transition-colors data-[checked]:border-accent-solid data-[checked]:bg-accent-solid data-[disabled]:cursor-not-allowed data-[disabled]:opacity-55 forced-colors:data-[checked]:border-[Highlight] forced-colors:data-[checked]:bg-[Highlight] forced-colors:data-[checked]:text-[HighlightText]"
      >
        <CheckboxIndicator className="inline-flex items-center justify-center">
          <Check className="size-3 stroke-[2.5]" aria-hidden="true" />
        </CheckboxIndicator>
      </Checkbox>
      <span className="min-w-0 leading-snug">{children}</span>
    </SdkLabel>
  );
}
