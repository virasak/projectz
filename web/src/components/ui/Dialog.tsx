import type { JSX } from "@solidjs/web";
import {
  DialogBackdrop,
  DialogContent,
  DialogDescription,
  type DialogInitialFocus,
  type DialogOpenChangeDetails,
  DialogTitle,
  Dialog as SdkDialog,
  DialogClose as SdkDialogClose,
} from "@ui-sdk/solid/dialog";
import { type ComponentProps, omit, Show } from "solid-js";
import type { ButtonSize, ButtonVariant } from "./Button";
import { combineClass } from "./classes";

export interface DialogProps {
  open: boolean;
  onOpenChange: (open: boolean, details: DialogOpenChangeDetails) => void;
  title: JSX.Element;
  description?: JSX.Element;
  headerMeta?: JSX.Element;
  footer?: JSX.Element;
  initialFocus?: DialogInitialFocus;
  closeLabel?: string;
  class?: JSX.ClassValue;
  children: JSX.Element;
}

export type DialogCloseProps = ComponentProps<typeof SdkDialogClose> & {
  variant?: ButtonVariant;
  size?: ButtonSize;
};

export function DialogClose(props: DialogCloseProps) {
  const rest = omit(props, "variant", "size", "class");

  return (
    <SdkDialogClose
      {...rest}
      class={combineClass("ui-btn", props.class)}
      data-variant={props.variant ?? "default"}
      data-size={props.size ?? "md"}
    />
  );
}

export function Dialog(props: DialogProps) {
  return (
    <SdkDialog open={props.open} onOpenChange={props.onOpenChange}>
      <DialogBackdrop class="control-dialog-backdrop" />
      <DialogContent
        class={combineClass("control-dialog", props.class)}
        initialFocus={props.initialFocus}
      >
        <div class="dialog-header">
          <div class="dialog-header-main">
            {props.headerMeta}
            <DialogTitle render={(titleProps) => <h1 {...titleProps}>{props.title}</h1>} />
            <Show when={props.description}>
              {(description) => <DialogDescription>{description()}</DialogDescription>}
            </Show>
          </div>
          <DialogClose size="sm">{props.closeLabel ?? "Close"}</DialogClose>
        </div>

        <div class="dialog-body">{props.children}</div>

        <Show when={props.footer}>{(footer) => <div class="dialog-footer">{footer()}</div>}</Show>
      </DialogContent>
    </SdkDialog>
  );
}
