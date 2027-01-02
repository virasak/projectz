import type { JSX } from "@solidjs/web";
import {
  DialogBackdrop,
  DialogContent,
  DialogDescription,
  type DialogFinalFocus,
  type DialogInitialFocus,
  type DialogOpenChangeDetails,
  DialogTitle,
  Dialog as SdkDialog,
  DialogClose as SdkDialogClose,
} from "@ui-sdk/solid/dialog";
import { type ComponentProps, omit, Show } from "solid-js";
import { type ButtonSize, type ButtonVariant, resolveButtonClass } from "./Button";
import { combineClass } from "./classes";
import { X } from "./icons";

export type DialogVariant = "modal" | "drawer";

export interface DialogProps {
  open: boolean;
  onOpenChange: (open: boolean, details: DialogOpenChangeDetails) => void;
  title: JSX.Element;
  description?: JSX.Element;
  headerMeta?: JSX.Element;
  footer?: JSX.Element;
  initialFocus?: DialogInitialFocus;
  finalFocus?: DialogFinalFocus;
  closeLabel?: string;
  variant?: DialogVariant;
  backdropClass?: JSX.ClassValue;
  onKeyDown?: JSX.EventHandler<HTMLDivElement, KeyboardEvent>;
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
      class={resolveButtonClass(props.variant, props.size, props.class)}
      data-variant={props.variant ?? "default"}
      data-size={props.size ?? "md"}
    />
  );
}

const BACKDROP_BASE_CLASSES =
  "fixed inset-0 z-80 overflow-hidden overscroll-contain bg-zinc-950/55 backdrop-blur-[2px] opacity-100 transition-opacity duration-150 data-[starting-style]:opacity-0 data-[ending-style]:opacity-0";

const CONTENT_BASE_CLASSES =
  "[&:not([hidden])]:flex flex-col overflow-hidden overscroll-contain bg-surface text-text-primary shadow-2xl outline-none";

const CONTENT_VARIANT_CLASSES: Record<DialogVariant, string> = {
  modal:
    "fixed inset-0 z-90 m-auto h-fit max-h-[min(88dvh,920px)] w-[min(820px,calc(100vw-2rem))] rounded-xl border border-border-strong transition-[opacity,transform] duration-150 data-[starting-style]:opacity-0 data-[starting-style]:scale-[0.98] data-[ending-style]:opacity-0 data-[ending-style]:scale-[0.98] data-[presentation=sheet]:inset-x-0 data-[presentation=sheet]:bottom-0 data-[presentation=sheet]:top-auto data-[presentation=sheet]:m-0 data-[presentation=sheet]:w-full data-[presentation=sheet]:max-h-[90dvh] data-[presentation=sheet]:rounded-b-none max-sm:inset-x-0 max-sm:bottom-0 max-sm:top-auto max-sm:m-0 max-sm:w-full max-sm:max-w-none max-sm:max-h-[92dvh] max-sm:rounded-t-2xl max-sm:rounded-b-none max-sm:border-x-0 max-sm:border-b-0 max-sm:data-[starting-style]:translate-y-4 max-sm:data-[ending-style]:translate-y-4",
  drawer:
    "fixed inset-y-0 right-0 left-auto z-90 m-0 h-dvh max-h-dvh w-[min(780px,100vw)] rounded-none border-l border-border-subtle transition-[opacity,transform] duration-200 ease-out data-[starting-style]:translate-x-full data-[starting-style]:opacity-0 data-[ending-style]:translate-x-full data-[ending-style]:opacity-0",
};

export function Dialog(props: DialogProps) {
  const variant = () => props.variant ?? "modal";

  return (
    <SdkDialog open={props.open} onOpenChange={props.onOpenChange}>
      <DialogBackdrop class={combineClass(BACKDROP_BASE_CLASSES, props.backdropClass)} />
      <DialogContent
        class={combineClass(
          `${CONTENT_BASE_CLASSES} ${CONTENT_VARIANT_CLASSES[variant()]}`,
          props.class
        )}
        initialFocus={props.initialFocus}
        finalFocus={props.finalFocus}
        onKeyDown={props.onKeyDown}
      >
        <Show when={variant() === "modal"}>
          <div
            class="mx-auto mt-2 mb-0.5 h-1 w-10 shrink-0 rounded-full bg-border-strong/70 sm:hidden"
            aria-hidden="true"
          />
        </Show>
        <div
          class={
            variant() === "drawer"
              ? "flex shrink-0 items-start justify-between gap-4 border-b border-border-subtle px-4 pt-[max(0.875rem,env(safe-area-inset-top,0px))] pb-3.5 sm:px-5 sm:pt-4 sm:pb-4"
              : "flex shrink-0 items-start justify-between gap-4 border-b border-border-subtle px-4 py-3.5 sm:px-5 sm:py-4"
          }
        >
          <div class="min-w-0 flex-1">
            {props.headerMeta}
            <DialogTitle
              render={(titleProps) => (
                <h1
                  {...titleProps}
                  class="mt-1.5 mb-0 text-lg font-semibold leading-snug tracking-tight text-text-primary"
                >
                  {props.title}
                </h1>
              )}
            />
            <Show when={props.description}>
              {(description) => (
                <DialogDescription class="mt-1 mb-0 text-sm text-text-secondary">
                  {description()}
                </DialogDescription>
              )}
            </Show>
          </div>
          <DialogClose size="sm" variant="ghost">
            <X class="size-3.5 shrink-0" aria-hidden="true" />
            <span>{props.closeLabel ?? "Close"}</span>
          </DialogClose>
        </div>

        <div class="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto overscroll-contain px-4 py-4 sm:px-5">
          {props.children}
        </div>

        <Show when={props.footer}>
          {(footer) => (
            <div class="flex shrink-0 flex-wrap items-center justify-end gap-2 border-t border-border-subtle bg-surface-muted/40 px-4 pt-3 pb-[max(0.75rem,env(safe-area-inset-bottom,0px))] sm:px-5 sm:py-3">
              {footer()}
            </div>
          )}
        </Show>
      </DialogContent>
    </SdkDialog>
  );
}
