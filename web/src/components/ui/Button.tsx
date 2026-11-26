import { Button as SdkButton, type ButtonState } from "@ui-sdk/react/button";
import type { ComponentProps } from "react";
import { cx } from "./classes";

export type ButtonVariant = "default" | "primary" | "approve" | "danger" | "ghost";
export type ButtonSize = "sm" | "md";

export interface ButtonProps extends ComponentProps<typeof SdkButton> {
  variant?: ButtonVariant;
  size?: ButtonSize;
}

export function Button({
  variant = "default",
  size = "md",
  className,
  ...props
}: ButtonProps) {
  const resolvedClassName =
    typeof className === "function"
      ? (state: ButtonState) => cx("ui-btn", className(state))
      : cx("ui-btn", className);

  return (
    <SdkButton
      {...props}
      className={resolvedClassName}
      data-variant={variant}
      data-size={size}
    />
  );
}
