import {
  Toast as SdkToast,
  ToastAction,
  ToastClose,
  ToastDescription,
  ToastRegion as SdkToastRegion,
  ToastTitle,
  createToaster,
  toast,
  type ToastType,
} from "@ui-sdk/react/toast";
import { AlertTriangle, CheckCircle2, Info, X, XCircle } from "lucide-react";
import type { ComponentProps } from "react";
import { buttonClassName } from "./Button";
import { cx } from "./classes";

function ToastStatusIcon({ type }: { type: ToastType }) {
  switch (type) {
    case "success":
      return (
        <CheckCircle2
          className="mt-0.5 size-4 shrink-0 text-status-done-fg"
          aria-hidden="true"
        />
      );
    case "error":
      return (
        <XCircle
          className="mt-0.5 size-4 shrink-0 text-status-quarantine-fg"
          aria-hidden="true"
        />
      );
    case "warning":
      return (
        <AlertTriangle
          className="mt-0.5 size-4 shrink-0 text-status-approval-fg"
          aria-hidden="true"
        />
      );
    case "loading":
    case "info":
    case "default":
      return <Info className="mt-0.5 size-4 shrink-0 text-accent" aria-hidden="true" />;
  }
}

export interface AppToastRegionProps
  extends Omit<ComponentProps<typeof SdkToastRegion>, "children" | "className"> {
  className?: string;
}

export function ToastRegion({
  side = "bottom",
  align = "end",
  className,
  ...props
}: AppToastRegionProps) {
  return (
    <SdkToastRegion
      {...props}
      side={side}
      align={align}
      aria-label="Notifications"
      className={cx(
        "fixed inset-auto z-120 m-4 w-[min(24rem,calc(100vw-2rem))] max-w-[calc(100vw-2rem)] overflow-visible border-0 bg-transparent p-0 data-[side=bottom]:bottom-[calc(var(--keyboard-inset,0px)+env(safe-area-inset-bottom,0px))] data-[side=top]:top-[env(safe-area-inset-top,0px)] data-[align=end]:end-[env(safe-area-inset-right,0px)] data-[align=start]:start-[env(safe-area-inset-left,0px)] data-[align=center]:left-1/2 data-[align=center]:mx-0 data-[align=center]:-translate-x-1/2 [&_[data-slot=toast-list]]:m-0 [&_[data-slot=toast-list]]:flex [&_[data-slot=toast-list]]:list-none [&_[data-slot=toast-list]]:flex-col [&_[data-slot=toast-list]]:gap-2 [&_[data-slot=toast-list]]:p-0 data-[side=bottom]:[&_[data-slot=toast-list]]:flex-col-reverse",
        className
      )}
    >
      {(item) => (
        <SdkToast className="flex items-start gap-2.5 rounded-lg border border-border-strong bg-elevated p-3.5 text-sm text-text-primary shadow-xl opacity-100 [transform:translate(var(--toast-swipe-x,0px),var(--toast-swipe-y,0px))] transition-[opacity,transform] duration-150 data-[starting-style]:translate-y-2 data-[starting-style]:opacity-0 data-[ending-style]:translate-y-2 data-[ending-style]:opacity-0 data-[swiping]:transition-none data-[swiping]:select-none data-[type=success]:border-status-done-fg/50 data-[type=warning]:border-status-approval-fg/50 data-[type=error]:border-status-quarantine-fg/60 data-[type=error]:bg-status-quarantine-bg data-[type=error]:text-status-quarantine-fg">
          <ToastStatusIcon type={item.type} />
          <div className="flex min-w-0 flex-1 flex-col gap-0.5">
            <ToastTitle className="m-0 text-sm font-semibold" />
            <ToastDescription className="m-0 text-xs text-text-secondary [[data-type=error]_&]:text-current" />
          </div>
          {item.action ? (
            <ToastAction className={buttonClassName({ size: "sm" })} />
          ) : null}
          <ToastClose
            className="inline-flex size-6.5 shrink-0 cursor-pointer items-center justify-center rounded-md border border-transparent bg-transparent text-text-secondary transition-colors hover:bg-surface-muted hover:text-text-primary"
            aria-label="Dismiss notification"
          >
            <X className="size-3.5" aria-hidden="true" />
          </ToastClose>
        </SdkToast>
      )}
    </SdkToastRegion>
  );
}

export {
  SdkToast as Toast,
  ToastAction,
  ToastClose,
  ToastDescription,
  ToastTitle,
  createToaster,
  toast,
};
