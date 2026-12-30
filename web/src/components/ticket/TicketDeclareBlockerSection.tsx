import { createEffect, createSignal, Show } from "solid-js";
import { BANNER_TONE_CLASSES } from "../StatusBadge";
import { Button } from "../ui/Button";
import { cx } from "../ui/classes";
import { Field, FieldLabel, TextArea } from "../ui/Field";
import { AlertCircle } from "../ui/icons";

export interface TicketDeclareBlockerSectionProps {
  variant: "page" | "dialog";
  workItemId: string;
  offered: boolean;
  canWriteTasks: boolean;
  isLeaseHolder: boolean;
  recordedReason: string | null;
  actionBusy: boolean;
  onDeclare: (reason: string) => void;
}

export function TicketDeclareBlockerSection(props: TicketDeclareBlockerSectionProps) {
  const [reason, setReason] = createSignal("");
  createEffect(
    () => props.workItemId,
    () => {
      setReason("");
    }
  );

  const trimmedReason = () => reason().trim();
  const sectionClass = () =>
    props.variant === "dialog"
      ? "flex flex-col gap-2.5 rounded-lg border border-border-subtle bg-canvas p-3.5"
      : "flex flex-col gap-3 rounded-xl border border-border-subtle bg-surface p-4 sm:p-5";
  const headingClass = () =>
    props.variant === "dialog"
      ? "m-0 text-xs font-semibold uppercase tracking-wider text-text-muted"
      : "m-0 text-base font-semibold text-text-primary";

  return (
    <>
      <Show when={props.recordedReason}>
        {(recorded) => (
          <section class={sectionClass()} data-declare-blocker="reason">
            <h2 class={headingClass()}>Declared blocker</h2>
            <p class="m-0 text-sm text-text-primary">
              <span class="font-medium">Declared blocker reason</span>
              <span class="mt-1 block whitespace-pre-wrap">{recorded()}</span>
            </p>
          </section>
        )}
      </Show>
      <Show when={props.offered}>
        <section class={sectionClass()} data-declare-blocker="form">
          <h2 class={headingClass()}>Declare blocker</h2>
          <p class="m-0 text-sm text-text-secondary">
            Use this when you hold the lease and cannot continue because a human decision,
            credential, or asset is missing. There is no check command. This is not a CI pause, a
            review defect, or a dependency block.
          </p>
          <Show
            when={props.canWriteTasks}
            fallback={
              <div
                class={cx(
                  "flex items-center gap-2 rounded-lg border px-3 py-2 text-xs",
                  BANNER_TONE_CLASSES.info
                )}
                role="status"
                data-scope-note="tasks:write"
              >
                <AlertCircle class="size-3.5 shrink-0" aria-hidden="true" />
                <span>
                  Read-only mode: your actor lacks <code class="font-mono">tasks:write</code> scope.
                  A blocker cannot be declared.
                </span>
              </div>
            }
          >
            <Show when={!props.isLeaseHolder}>
              <p class="m-0 text-sm text-text-secondary" data-declare-blocker="holder">
                Only the active lease holder can declare a blocker.
              </p>
            </Show>
            <Field name="blockerReason">
              <FieldLabel>
                Blocker reason <span aria-hidden="true">*</span>
              </FieldLabel>
              <TextArea
                required
                rows={3}
                maxlength={2000}
                value={reason()}
                disabled={!props.isLeaseHolder || props.actionBusy}
                aria-label="Blocker reason"
                onValueChange={setReason}
              />
            </Field>
            <div class="flex flex-wrap gap-2">
              <Button
                type="button"
                variant="primary"
                size="sm"
                disabled={
                  !props.isLeaseHolder || props.actionBusy || trimmedReason().length === 0
                }
                onClick={() => {
                  const nextReason = trimmedReason();
                  if (!props.isLeaseHolder || props.actionBusy || nextReason.length === 0) {
                    return;
                  }
                  props.onDeclare(nextReason);
                }}
              >
                Declare blocker
              </Button>
            </div>
          </Show>
        </section>
      </Show>
    </>
  );
}
