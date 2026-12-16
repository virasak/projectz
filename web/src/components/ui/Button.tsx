import { Button as SdkButton } from "@ui-sdk/solid/button";
import { type ComponentProps, omit } from "solid-js";
import { combineClass } from "./classes";

export type ButtonVariant = "default" | "primary" | "approve" | "danger" | "ghost";
export type ButtonSize = "sm" | "md";

export interface ButtonProps extends ComponentProps<typeof SdkButton> {
  variant?: ButtonVariant;
  size?: ButtonSize;
}

export function Button(props: ButtonProps) {
  const rest = omit(props, "variant", "size", "class");

  return (
    <SdkButton
      {...rest}
      class={combineClass("ui-btn", props.class)}
      data-variant={props.variant ?? "default"}
      data-size={props.size ?? "md"}
    />
  );
}
