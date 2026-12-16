import {
  Dialog as SdkDialog,
  DialogBackdrop,
  DialogClose as SdkDialogClose,
  DialogContent,
  DialogDescription,
  DialogTitle,
  type DialogInitialFocus,
  type DialogOpenChangeDetails,
} from "@ui-sdk/react/dialog";
import { X } from "lucide-react";
import type { ComponentProps, ReactNode } from "react";
import { type ButtonSize, type ButtonVariant, buttonClassName } from "./Button";
import { cx } from "./classes";

export type DialogVariant = "modal" | "drawer";

export interface DialogProps {
  open: boolean;
  onOpenChange: (open: boolean, details: DialogOpenChangeDetails) => void;
  title: ReactNode;
  description?: ReactNode;
  headerMeta?: ReactNode;
  footer?: ReactNode;
  initialFocus?: DialogInitialFocus;
  closeLabel?: string;
  variant?: DialogVariant;
  className?: string;
  children: ReactNode;
}

export type DialogCloseProps = ComponentProps<typeof SdkDialogClose> & {
  variant?: ButtonVariant;
  size?: ButtonSize;
};

export function DialogClose({
  variant = "default",
  size = "md",
  className,
  ...props
}: DialogCloseProps) {
  const resolvedClassName =
    typeof className === "function"
      ? (state: Parameters<typeof className>[0]) =>
          buttonClassName({ variant, size, className: className(state) })
      : buttonClassName({ variant, size, className });

  return (
    <SdkDialogClose
      {...props}
      className={resolvedClassName}
      data-variant={variant}
      data-size={size}
    />
  );
}

const CONTENT_BASE_CLASSES =
  "[&:not([hidden])]:flex flex-col overflow-hidden overscroll-contain bg-surface text-text-primary shadow-2xl outline-none";

const CONTENT_VARIANT_CLASSES: Record<DialogVariant, string> = {
  modal:
    "fixed inset-0 z-90 m-auto h-fit max-h-[min(88dvh,920px)] w-[min(820px,calc(100vw-2rem))] rounded-xl border border-border-strong transition-[opacity,transform] duration-150 data-[starting-style]:opacity-0 data-[starting-style]:scale-[0.98] data-[ending-style]:opacity-0 data-[ending-style]:scale-[0.98] data-[presentation=sheet]:inset-x-0 data-[presentation=sheet]:bottom-0 data-[presentation=sheet]:top-auto data-[presentation=sheet]:m-0 data-[presentation=sheet]:w-full data-[presentation=sheet]:max-h-[90dvh] data-[presentation=sheet]:rounded-b-none",
  drawer:
    "fixed inset-y-0 right-0 left-auto z-90 m-0 h-dvh max-h-dvh w-[min(780px,100vw)] rounded-none border-l border-border-subtle transition-[opacity,transform] duration-200 ease-out data-[starting-style]:translate-x-full data-[starting-style]:opacity-0 data-[ending-style]:translate-x-full data-[ending-style]:opacity-0",
};

export function Dialog({
  open,
  onOpenChange,
  title,
  description,
  headerMeta,
  footer,
  initialFocus,
  closeLabel = "Close",
  variant = "modal",
  className,
  children,
}: DialogProps) {
  return (
    <SdkDialog open={open} onOpenChange={onOpenChange}>
      <DialogBackdrop className="fixed inset-0 z-80 overflow-hidden overscroll-contain bg-zinc-950/55 backdrop-blur-[2px] opacity-100 transition-opacity duration-150 data-[starting-style]:opacity-0 data-[ending-style]:opacity-0" />
      <DialogContent
        className={cx(CONTENT_BASE_CLASSES, CONTENT_VARIANT_CLASSES[variant], className)}
        initialFocus={initialFocus}
      >
        <div className="flex shrink-0 items-start justify-between gap-4 border-b border-border-subtle px-5 py-4">
          <div className="min-w-0 flex-1">
            {headerMeta}
            <DialogTitle
              render={(props) => (
                <h1
                  {...props}
                  className="mt-1.5 mb-0 text-lg font-semibold leading-snug tracking-tight text-text-primary"
                >
                  {title}
                </h1>
              )}
            />
            {description ? (
              <DialogDescription className="mt-1 mb-0 text-sm text-text-secondary">
                {description}
              </DialogDescription>
            ) : null}
          </div>
          <DialogClose size="sm" variant="ghost">
            <X className="size-3.5 shrink-0" aria-hidden="true" />
            <span>{closeLabel}</span>
          </DialogClose>
        </div>

        <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto overscroll-contain px-5 py-4">
          {children}
        </div>

        {footer ? (
          <div className="flex shrink-0 flex-wrap items-center justify-end gap-2 border-t border-border-subtle bg-surface-muted/40 px-5 py-3">
            {footer}
          </div>
        ) : null}
      </DialogContent>
    </SdkDialog>
  );
}
