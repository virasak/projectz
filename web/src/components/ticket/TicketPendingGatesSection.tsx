import { For, Show } from "solid-js";
import type { ApprovalGateRecord } from "../../api";
import {
  BANNER_TONE_CLASSES,
  PILL_BASE,
  PILL_BOUNDARY,
  PILL_NEUTRAL,
  STATUS_PILL_CLASSES,
} from "../StatusBadge";
import { Button } from "../ui/Button";
import { cx } from "../ui/classes";
import { Field, FieldLabel, TextInput } from "../ui/Field";
import { AlertCircle, CheckCircle2 } from "../ui/icons";
import { Timestamp } from "./Timestamp";

export interface TicketPendingGatesSectionProps {
  pendingGates: ApprovalGateRecord[];
  canApproveGates: boolean;
  decideEnabled?: boolean;
  decisionNote: string;
  actionBusy: boolean;
  variant?: "card" | "inline";
  onDecisionNoteChange: (value: string) => void;
  onDecideGate: (gateId: string, decision: "approved" | "rejected") => void;
}

export function TicketPendingGatesSection(props: TicketPendingGatesSectionProps) {
  const isCard = () => (props.variant ?? "card") === "card";
  const canDecide = () => props.canApproveGates && (props.decideEnabled ?? true);

  return (
    <Show when={props.pendingGates.length > 0}>
      <section
        class={
          isCard()
            ? "flex flex-col gap-3 rounded-xl border border-status-approval-fg/30 bg-surface p-4 sm:p-5"
            : "flex flex-col gap-2.5 rounded-lg border border-status-approval-fg/30 bg-status-approval-bg/30 p-3.5"
        }
      >
        <h2
          class={
            isCard()
              ? "m-0 text-base font-semibold text-text-primary"
              : "m-0 text-xs font-semibold uppercase tracking-wider text-status-approval-fg"
          }
        >
          {isCard()
            ? `Pending Approval Gates (${props.pendingGates.length})`
            : "Pending Approval Gate"}
        </h2>
        <For each={props.pendingGates}>
          {(gate) => (
            <div
              class={
                isCard()
                  ? "flex flex-col gap-3 rounded-lg border border-status-approval-fg/30 bg-status-approval-bg/20 p-3.5 text-sm"
                  : "flex flex-col gap-3 rounded-md border border-border-subtle bg-surface p-3.5"
              }
            >
              <div class="flex flex-wrap items-center gap-1.5">
                <Show when={isCard()}>
                  <span
                    class={cx(PILL_BASE, STATUS_PILL_CLASSES.awaiting_human_approval)}
                    data-status="awaiting_human_approval"
                  >
                    Pending
                  </span>
                </Show>
                <span class={PILL_BOUNDARY}>{gate.gateType}</span>
                <span class={cx(PILL_NEUTRAL, "font-mono")}>Requested by {gate.requestedBy}</span>
                <Show when={isCard()}>
                  <span class="text-xs text-text-muted">
                    <Timestamp iso={gate.createdAt} />
                  </span>
                </Show>
              </div>
              <p class={isCard() ? "m-0 text-text-primary" : "m-0 text-sm text-text-primary"}>
                {gate.reason}
              </p>
              <Show
                when={canDecide()}
                fallback={
                  <Show when={!props.canApproveGates}>
                    <div
                      class={cx(
                        "flex items-center gap-2 rounded-lg border px-3 py-2 text-xs",
                        BANNER_TONE_CLASSES.info
                      )}
                      role="status"
                      data-scope-note="approvals:decide"
                    >
                      <AlertCircle class="size-3.5 shrink-0" aria-hidden="true" />
                      <span>
                        Read-only mode: approving or rejecting gates requires a human actor with{" "}
                        <code class="font-mono">approvals:decide</code> scope.
                      </span>
                    </div>
                  </Show>
                }
              >
                <Field>
                  <FieldLabel>{isCard() ? "Decision Note" : "Decision note (optional)"}</FieldLabel>
                  <TextInput
                    type="text"
                    value={props.decisionNote}
                    onValueChange={(value) => props.onDecisionNoteChange(value)}
                    placeholder="Rationale for approval or requested changes"
                  />
                </Field>
                <div class="flex flex-wrap gap-2">
                  <Button
                    type="button"
                    variant="approve"
                    size={isCard() ? undefined : "sm"}
                    disabled={props.actionBusy}
                    onClick={() => props.onDecideGate(gate.id, "approved")}
                  >
                    <Show when={isCard()}>
                      <CheckCircle2 class="size-4 shrink-0" aria-hidden="true" />
                    </Show>
                    <span>Approve Gate</span>
                  </Button>
                  <Button
                    type="button"
                    variant="danger"
                    size={isCard() ? undefined : "sm"}
                    disabled={props.actionBusy}
                    onClick={() => props.onDecideGate(gate.id, "rejected")}
                  >
                    Request Changes
                  </Button>
                </div>
              </Show>
            </div>
          )}
        </For>
      </section>
    </Show>
  );
}
