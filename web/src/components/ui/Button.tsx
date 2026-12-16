import type { JSX } from "@solidjs/web";
import { type ButtonState, Button as SdkButton } from "@ui-sdk/solid/button";
import { type ComponentProps, omit } from "solid-js";
import { combineClass, cx } from "./classes";

export type ButtonVariant = "default" | "primary" | "approve" | "danger" | "ghost";
export type ButtonSize = "sm" | "md";

export interface ButtonProps extends ComponentProps<typeof SdkButton> {
  variant?: ButtonVariant;
  size?: ButtonSize;
}

const BASE_BUTTON_CLASSES =
  "inline-flex items-center justify-center rounded-md font-medium whitespace-nowrap select-none transition-colors duration-150 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring disabled:opacity-50 disabled:pointer-events-none aria-disabled:opacity-50 aria-disabled:pointer-events-none";

const VARIANT_CLASSES: Record<ButtonVariant, string> = {
  default:
    "border border-border-subtle bg-surface text-text-primary shadow-2xs hover:bg-surface-muted hover:border-border-strong",
  primary:
    "border border-transparent bg-accent-solid text-accent-contrast shadow-2xs hover:bg-accent-solid-hover",
  approve:
    "border border-transparent bg-emerald-600 text-white shadow-2xs hover:bg-emerald-700 dark:bg-emerald-600 dark:hover:bg-emerald-500",
  danger:
    "border border-status-quarantine-fg/35 bg-status-quarantine-bg text-status-quarantine-fg hover:border-status-quarantine-fg/70",
  ghost:
    "border border-transparent bg-transparent text-text-secondary hover:bg-surface-muted hover:text-text-primary",
};

const SIZE_CLASSES: Record<ButtonSize, string> = {
  sm: "h-8 px-2.5 text-xs gap-1.5",
  md: "h-9 px-3.5 text-sm gap-2",
};

/** Builds Tailwind classes for Button, DialogClose, and ToastAction controls. */
export function buttonClassName({
  variant = "default",
  size = "md",
  className,
}: {
  variant?: ButtonVariant;
  size?: ButtonSize;
  className?: JSX.ClassValue;
} = {}): string {
  return combineClass(
    cx(BASE_BUTTON_CLASSES, VARIANT_CLASSES[variant], SIZE_CLASSES[size]),
    className
  );
}

export function resolveButtonClass<State>(
  variant: ButtonVariant = "default",
  size: ButtonSize = "md",
  extra: JSX.ClassValue | ((state: State) => JSX.ClassValue) | undefined
): string | ((state: State) => string) {
  return combineClass<State>(
    cx(BASE_BUTTON_CLASSES, VARIANT_CLASSES[variant], SIZE_CLASSES[size]),
    extra
  );
}

export function Button(props: ButtonProps) {
  const rest = omit(props, "variant", "size", "class");

  return (
    <SdkButton
      {...rest}
      class={resolveButtonClass<ButtonState>(props.variant, props.size, props.class)}
      data-variant={props.variant ?? "default"}
      data-size={props.size ?? "md"}
    />
  );
}
