import { Show } from "solid-js";
import {
  formatPrLabel,
  type WorkItemMergeEligibility,
  type WorkItemMergeEligibilityPr,
} from "../../api";
import { isSafeLinkUrl } from "../../router";
import { PILL_BASE, PILL_NEUTRAL } from "../StatusBadge";
import { Button } from "../ui/Button";
import { cx } from "../ui/classes";
import { Dialog, DialogClose } from "../ui/Dialog";

export interface MergePrConfirmDialogProps {
  open: boolean;
  itemKey: string;
  eligibility: WorkItemMergeEligibility | null | undefined;
  pending: boolean;
  onOpenChange: (open: boolean) => void;
  onConfirm: () => void;
}

export function MergePrConfirmDialog(props: MergePrConfirmDialogProps) {
  const pr = (): WorkItemMergeEligibilityPr | null => props.eligibility?.pr ?? null;
  const prLabel = () => {
    const currentPr = pr();
    return currentPr ? formatPrLabel(currentPr.prNumber, currentPr.provider, currentPr.prUrl) : "";
  };

  return (
    <Dialog
      open={props.open && pr() !== null}
      onOpenChange={(next) => {
        if (next || props.pending) {
          return;
        }
        props.onOpenChange(false);
      }}
      class="max-w-lg"
      title={pr() ? `Merge ${prLabel()} for ${props.itemKey}?` : ""}
      description="This merges the pull request on the connected VCS provider for the current head commit."
      footer={
        <Show when={pr()}>
          <DialogClose disabled={props.pending}>Cancel</DialogClose>
          <Button
            type="button"
            variant="approve"
            disabled={props.pending}
            onClick={() => {
              if (props.pending) {
                return;
              }
              props.onConfirm();
            }}
          >
            {props.pending ? "Merging…" : "Confirm Merge"}
          </Button>
        </Show>
      }
    >
      <Show when={pr()}>
        {(currentPr) => (
          <dl class="m-0 grid grid-cols-1 gap-2.5 rounded-lg border border-border-subtle bg-canvas p-3.5 text-sm sm:grid-cols-[auto_minmax(0,1fr)] sm:items-center sm:gap-x-4 sm:gap-y-2">
            <dt class="text-xs font-medium uppercase tracking-wider text-text-muted">
              Pull Request
            </dt>
            <dd class="m-0 font-mono text-xs font-semibold text-text-primary">
              <Show when={isSafeLinkUrl(currentPr().prUrl)} fallback={<span>{prLabel()}</span>}>
                <a
                  href={currentPr().prUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  class="text-accent underline underline-offset-2"
                >
                  {prLabel()}
                </a>
              </Show>
            </dd>

            <dt class="text-xs font-medium uppercase tracking-wider text-text-muted">Repository</dt>
            <dd class="m-0 break-all font-mono text-xs text-text-primary">
              {currentPr().owner}/{currentPr().repo}
            </dd>

            <dt class="text-xs font-medium uppercase tracking-wider text-text-muted">Branch</dt>
            <dd class="m-0 break-all font-mono text-xs text-text-primary">
              {currentPr().branchName} → {currentPr().defaultBranch}
            </dd>

            <dt class="text-xs font-medium uppercase tracking-wider text-text-muted">Head SHA</dt>
            <dd class="m-0">
              <span class={cx(PILL_NEUTRAL, "font-mono")}>{currentPr().headSha.slice(0, 8)}</span>
            </dd>

            <dt class="text-xs font-medium uppercase tracking-wider text-text-muted">
              Merge Method
            </dt>
            <dd class="m-0">
              <span class={cx(PILL_BASE, "bg-status-done-bg text-status-done-fg font-mono")}>
                {props.eligibility?.defaultMergeMethod}
              </span>
            </dd>
          </dl>
        )}
      </Show>
    </Dialog>
  );
}
