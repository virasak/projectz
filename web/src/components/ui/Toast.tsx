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
import type { ComponentProps } from "react";
import { cx } from "./classes";

function ToastStatusIcon({ type }: { type: ToastType }) {
  switch (type) {
    case "success":
      return (
        <svg
          className="toast-icon"
          viewBox="0 0 16 16"
          width="16"
          height="16"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.8"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <circle cx="8" cy="8" r="6.5" />
          <path d="M5.2 8.2l2 2 3.6-4" />
        </svg>
      );
    case "error":
      return (
        <svg
          className="toast-icon"
          viewBox="0 0 16 16"
          width="16"
          height="16"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.8"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <circle cx="8" cy="8" r="6.5" />
          <path d="M5.8 5.8l4.4 4.4M10.2 5.8l-4.4 4.4" />
        </svg>
      );
    case "warning":
      return (
        <svg
          className="toast-icon"
          viewBox="0 0 16 16"
          width="16"
          height="16"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.8"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <path d="M8 2.2l6 11H2l6-11z" />
          <path d="M8 6.5v3" />
          <circle cx="8" cy="11.4" r="0.6" fill="currentColor" stroke="none" />
        </svg>
      );
    case "loading":
    case "info":
    case "default":
      return (
        <svg
          className="toast-icon"
          viewBox="0 0 16 16"
          width="16"
          height="16"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.8"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <circle cx="8" cy="8" r="6.5" />
          <path d="M8 7.5v3.5" />
          <circle cx="8" cy="5.1" r="0.6" fill="currentColor" stroke="none" />
        </svg>
      );
  }
}

function CloseIcon() {
  return (
    <svg
      viewBox="0 0 16 16"
      width="14"
      height="14"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      aria-hidden="true"
    >
      <path d="M4 4l8 8M12 4l-8 8" />
    </svg>
  );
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
      className={cx("toast-region", className)}
    >
      {(item) => (
        <SdkToast className="toast-item">
          <ToastStatusIcon type={item.type} />
          <div className="toast-body">
            <ToastTitle className="toast-title" />
            <ToastDescription className="toast-description" />
          </div>
          {item.action ? (
            <ToastAction className="ui-btn" data-size="sm" />
          ) : null}
          <ToastClose className="toast-close" aria-label="Dismiss notification">
            <CloseIcon />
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
