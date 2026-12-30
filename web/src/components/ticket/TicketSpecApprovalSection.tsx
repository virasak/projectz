import { createEffect, createSignal, Show } from "solid-js";
import { Button } from "../ui/Button";
import { Field, FieldLabel, TextArea } from "../ui/Field";
import { CheckCircle2 } from "../ui/icons";

export interface TicketSpecApprovalSectionProps {
  variant: "page" | "dialog" | "inbox";
  workItemId: string;
  specFeedback: string | null;
  showApprove: boolean;
  showRequestChanges: boolean;
  actionBusy: boolean;
  onApprove: () => void;
  onRequestChanges: (reason: string) => void;
}

export function TicketSpecApprovalSection(props: TicketSpecApprovalSectionProps) {
  const [reason, setReason] = createSignal("");
  const [touched, setTouched] = createSignal(false);
  createEffect(
    () => props.workItemId,
    () => {
      setReason("");
      setTouched(false);
    }
  );

  const trimmedReason = () => reason().trim();
  const sectionClass = () =>
    props.variant === "page"
      ? "flex flex-col gap-3 rounded-xl border border-border-subtle bg-surface p-4 sm:p-5"
      : "flex flex-col gap-2.5 rounded-lg border border-border-subtle bg-canvas p-3.5";
  const headingClass = () =>
    props.variant === "page"
      ? "m-0 text-base font-semibold text-text-primary"
      : "m-0 text-xs font-semibold uppercase tracking-wider text-text-muted";

  const submitRequest = () => {
    setTouched(true);
    const note = trimmedReason();
    if (note.length === 0 || props.actionBusy) {
      return;
    }
    props.onRequestChanges(note);
  };

  return (
    <>
      <Show when={props.specFeedback}>
        {(note) => (
          <section class={sectionClass()} data-spec-feedback="banner">
            <h2 class={headingClass()}>Spec feedback</h2>
            <p class="m-0 text-sm text-text-primary">
              <span class="font-medium">Spec change feedback</span>
              <span class="mt-1 block whitespace-pre-wrap">{note()}</span>
            </p>
          </section>
        )}
      </Show>
      <Show when={props.showApprove || props.showRequestChanges}>
        <section class={sectionClass()} data-spec-approval="actions">
          <h2 class={headingClass()}>Spec approval</h2>
          <p class="m-0 text-sm text-text-secondary">
            A human with tasks:write approves this spec into the claimable queue, or sends it back
            to the backlog with a required note.
          </p>
          <Show when={props.showApprove}>
            <div class="flex flex-wrap gap-2">
              <Button
                type="button"
                variant="approve"
                size="sm"
                disabled={props.actionBusy}
                onClick={() => props.onApprove()}
              >
                <CheckCircle2 class="size-3.5 shrink-0" aria-hidden="true" />
                <span>Approve spec</span>
              </Button>
            </div>
          </Show>
          <Show when={props.showRequestChanges}>
            <Field name="specChangeReason">
              <FieldLabel>
                Request changes note <span aria-hidden="true">*</span>
              </FieldLabel>
              <TextArea
                required
                rows={3}
                value={reason()}
                disabled={props.actionBusy}
                aria-label="Request changes note"
                placeholder="What should the spec change?"
                onValueChange={(next) => {
                  setReason(next);
                  setTouched(true);
                }}
              />
            </Field>
            <Show when={touched() && trimmedReason().length === 0}>
              <p class="m-0 text-xs text-status-quarantine-fg" role="alert">
                Spec change feedback is required.
              </p>
            </Show>
            <div class="flex flex-wrap gap-2">
              <Button
                type="button"
                variant="danger"
                size="sm"
                disabled={props.actionBusy || trimmedReason().length === 0}
                onClick={submitRequest}
              >
                Request changes
              </Button>
            </div>
          </Show>
        </section>
      </Show>
    </>
  );
}
