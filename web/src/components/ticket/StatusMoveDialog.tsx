import { createEffect, createMemo, createSignal, createUniqueId, Show } from "solid-js";
import type { UpdateWorkItemPayload, WorkItemStatus } from "../../api";
import { formatStatusLabel, StatusBadge } from "../StatusBadge";
import { Button, type ButtonVariant } from "../ui/Button";
import { Dialog, DialogClose } from "../ui/Dialog";
import { Field, FieldDescription, FieldLabel, TextArea } from "../ui/Field";
import { ArrowRight } from "../ui/icons";

export interface StatusMoveItem {
  id: string;
  itemKey: string;
  title: string;
  status: WorkItemStatus;
}

export interface StatusMoveDialogProps {
  item: StatusMoveItem | null;
  targetStatus: WorkItemStatus | null;
  pending: boolean;
  onOpenChange: (open: boolean) => void;
  onConfirm: (reason: string | undefined) => void;
}

const TERMINAL_DESCRIPTION =
  "Terminal states cannot be reverted from the board or detail view.";

export function statusMovePatch(
  status: WorkItemStatus,
  expectedStatus: WorkItemStatus,
  reason: string | undefined
): UpdateWorkItemPayload {
  const trimmed = reason?.trim() ?? "";
  return {
    status,
    expectedStatus,
    ...(trimmed.length > 0 ? { reason: trimmed } : {}),
  };
}

function primaryLabel(status: WorkItemStatus, pending: boolean): string {
  if (pending) {
    return "Updating…";
  }
  if (status === "done") {
    return "Mark as Done";
  }
  if (status === "canceled") {
    return "Cancel Work Item";
  }
  return `Move to ${formatStatusLabel(status)}`;
}

function primaryVariant(status: WorkItemStatus): ButtonVariant {
  if (status === "canceled") {
    return "danger";
  }
  if (status === "done") {
    return "approve";
  }
  return "primary";
}

export function StatusMoveDialog(props: StatusMoveDialogProps) {
  const reasonId = createUniqueId();
  const [reason, setReason] = createSignal("");
  const sessionKey = createMemo(() => {
    const item = props.item;
    const target = props.targetStatus;
    return item && target ? `${item.id}:${target}` : "";
  });

  createEffect(sessionKey, (key) => {
    if (key.length > 0) {
      setReason("");
    }
  });

  const open = () => props.item !== null && props.targetStatus !== null;

  return (
    <Dialog
      open={open()}
      onOpenChange={(next) => {
        if (next || props.pending) {
          return;
        }
        props.onOpenChange(false);
      }}
      class="max-w-lg"
      title={
        props.item && props.targetStatus
          ? `Move ${props.item.itemKey} to ${formatStatusLabel(props.targetStatus)}?`
          : ""
      }
      description={
        props.targetStatus === "done" || props.targetStatus === "canceled"
          ? TERMINAL_DESCRIPTION
          : undefined
      }
      footer={
        <Show when={props.item && props.targetStatus}>
          <DialogClose disabled={props.pending}>Cancel</DialogClose>
          <Button
            type="button"
            variant={props.targetStatus ? primaryVariant(props.targetStatus) : "primary"}
            disabled={props.pending}
            onClick={() => {
              if (props.pending) {
                return;
              }
              const trimmed = reason().trim();
              props.onConfirm(trimmed.length > 0 ? trimmed : undefined);
            }}
          >
            {props.targetStatus ? primaryLabel(props.targetStatus, props.pending) : "Updating…"}
          </Button>
        </Show>
      }
    >
      <Show when={props.item}>
        {(item) => (
          <Show when={props.targetStatus}>
            {(target) => (
              <div class="flex flex-col gap-3">
                <p class="m-0 text-sm text-text-primary">
                  <strong class="font-mono">{item().itemKey}</strong> · {item().title}
                </p>
                <div class="flex flex-wrap items-center gap-2 rounded-lg border border-border-subtle bg-canvas p-3">
                  <StatusBadge status={item().status} />
                  <ArrowRight class="size-4 text-text-muted" aria-hidden="true" />
                  <StatusBadge status={target()} />
                </div>
                <Field>
                  <FieldLabel for={reasonId}>Reason (optional)</FieldLabel>
                  <TextArea
                    id={reasonId}
                    rows={3}
                    maxlength={2000}
                    value={reason()}
                    disabled={props.pending}
                    aria-label="Reason (optional)"
                    onValueChange={setReason}
                  />
                  <FieldDescription>
                    This note is stored on the transition and shown on the state trajectory.
                  </FieldDescription>
                </Field>
              </div>
            )}
          </Show>
        )}
      </Show>
    </Dialog>
  );
}
