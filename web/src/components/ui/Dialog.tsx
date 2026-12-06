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
import type { ComponentProps, ReactNode } from "react";
import type { ButtonSize, ButtonVariant } from "./Button";
import { cx } from "./classes";

export interface DialogProps {
  open: boolean;
  onOpenChange: (open: boolean, details: DialogOpenChangeDetails) => void;
  title: ReactNode;
  description?: ReactNode;
  headerMeta?: ReactNode;
  footer?: ReactNode;
  initialFocus?: DialogInitialFocus;
  closeLabel?: string;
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
      ? (state: Parameters<typeof className>[0]) => cx("ui-btn", className(state))
      : cx("ui-btn", className);

  return (
    <SdkDialogClose
      {...props}
      className={resolvedClassName}
      data-variant={variant}
      data-size={size}
    />
  );
}

export function Dialog({
  open,
  onOpenChange,
  title,
  description,
  headerMeta,
  footer,
  initialFocus,
  closeLabel = "Close",
  className,
  children,
}: DialogProps) {
  return (
    <SdkDialog open={open} onOpenChange={onOpenChange}>
      <DialogBackdrop className="control-dialog-backdrop" />
      <DialogContent
        className={cx("control-dialog", className)}
        initialFocus={initialFocus}
      >
        <div className="dialog-header">
          <div className="dialog-header-main">
            {headerMeta}
            <DialogTitle render={(props) => <h1 {...props}>{title}</h1>} />
            {description ? <DialogDescription>{description}</DialogDescription> : null}
          </div>
          <DialogClose size="sm">{closeLabel}</DialogClose>
        </div>

        <div className="dialog-body">{children}</div>

        {footer ? <div className="dialog-footer">{footer}</div> : null}
      </DialogContent>
    </SdkDialog>
  );
}
