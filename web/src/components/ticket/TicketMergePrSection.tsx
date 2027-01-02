import { Show } from "solid-js";
import {
  formatPrLabel,
  type WorkItemMergeEligibility,
  type WorkItemMergeEligibilityPr,
} from "../../api";
import { isSafeLinkUrl } from "../../router";
import { BANNER_TONE_CLASSES, PILL_BASE, PILL_NEUTRAL } from "../StatusBadge";
import { Button } from "../ui/Button";
import { cx } from "../ui/classes";
import { AlertCircle } from "../ui/icons";

export interface TicketMergePrSectionProps {
  eligibility: WorkItemMergeEligibility | null | undefined;
  canApproveGates: boolean;
  actionBusy: boolean;
  variant?: "card" | "inline";
  onRequestMerge: () => void;
}

/** Returns true when the given pull request row matches the item's eligible merge candidate. */
export function isEligibleMergePrRow(
  eligibility: WorkItemMergeEligibility | null | undefined,
  pr: { prNumber: number; headSha: string }
): boolean {
  return (
    eligibility?.eligible === true &&
    eligibility.pr !== null &&
    eligibility.pr.prNumber === pr.prNumber &&
    eligibility.pr.headSha === pr.headSha
  );
}

export function TicketMergePrSection(props: TicketMergePrSectionProps) {
  const isCard = () => (props.variant ?? "card") === "card";
  const eligiblePr = (): WorkItemMergeEligibilityPr | null =>
    props.eligibility?.eligible === true ? props.eligibility.pr : null;

  return (
    <Show when={eligiblePr()}>
      {(pr) => {
        const prLabel = () => formatPrLabel(pr().prNumber, pr().provider, pr().prUrl);
        return (
          <section
            class={
              isCard()
                ? "flex flex-col gap-3 rounded-xl border border-status-done-fg/30 bg-surface p-4 sm:p-5"
                : "flex flex-col gap-2.5 rounded-lg border border-status-done-fg/30 bg-status-done-bg/25 p-3.5"
            }
          >
            <h2
              class={
                isCard()
                  ? "m-0 text-base font-semibold text-text-primary"
                  : "m-0 text-xs font-semibold uppercase tracking-wider text-status-done-fg"
              }
            >
              Ready to Merge
            </h2>
            <div
              class={
                isCard()
                  ? "flex flex-col gap-3 rounded-lg border border-status-done-fg/30 bg-status-done-bg/15 p-3.5 text-sm"
                  : "flex flex-col gap-3 rounded-md border border-border-subtle bg-surface p-3.5"
              }
            >
              <div class="flex flex-wrap items-center gap-1.5">
                <Show
                  when={isSafeLinkUrl(pr().prUrl)}
                  fallback={
                    <span class="font-mono text-xs font-semibold text-text-primary">
                      {prLabel()}
                    </span>
                  }
                >
                  <a
                    href={pr().prUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    class="font-mono text-xs font-semibold text-accent underline underline-offset-2"
                  >
                    {prLabel()}
                  </a>
                </Show>
                <span class={cx(PILL_NEUTRAL, "font-mono")}>
                  {pr().owner}/{pr().repo}
                </span>
                <span class={cx(PILL_NEUTRAL, "font-mono")}>
                  {pr().branchName} → {pr().defaultBranch}
                </span>
                <span class={cx(PILL_NEUTRAL, "font-mono")}>{pr().headSha.slice(0, 8)}</span>
                <span class={cx(PILL_BASE, "bg-status-done-bg text-status-done-fg font-mono")}>
                  {props.eligibility?.defaultMergeMethod}
                </span>
              </div>

              <Show
                when={props.canApproveGates}
                fallback={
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
                      Read-only mode: merging pull requests requires a human actor with{" "}
                      <code class="font-mono">approvals:decide</code> scope.
                    </span>
                  </div>
                }
              >
                <div class="flex flex-wrap gap-2">
                  <Button
                    type="button"
                    variant="approve"
                    size={isCard() ? undefined : "sm"}
                    disabled={props.actionBusy}
                    data-action="merge-pr"
                    onClick={() => props.onRequestMerge()}
                  >
                    Merge PR
                  </Button>
                </div>
              </Show>
            </div>
          </section>
        );
      }}
    </Show>
  );
}
