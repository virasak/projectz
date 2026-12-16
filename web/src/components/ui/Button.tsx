import { Button as SdkButton, type ButtonState } from "@ui-sdk/react/button";
import type { ComponentProps } from "react";
import { cx } from "./classes";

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
  className?: string;
} = {}): string {
  return cx(BASE_BUTTON_CLASSES, VARIANT_CLASSES[variant], SIZE_CLASSES[size], className);
}

export function Button({
  variant = "default",
  size = "md",
  className,
  ...props
}: ButtonProps) {
  const resolvedClassName =
    typeof className === "function"
      ? (state: ButtonState) => buttonClassName({ variant, size, className: className(state) })
      : buttonClassName({ variant, size, className });

  return (
    <SdkButton
      {...props}
      className={resolvedClassName}
      data-variant={variant}
      data-size={size}
    />
  );
}
