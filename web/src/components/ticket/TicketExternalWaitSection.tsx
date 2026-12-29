import { Show } from "solid-js";
import type { ExternalWaitInfo } from "../../api";
import { BANNER_TONE_CLASSES, PILL_NEUTRAL } from "../StatusBadge";
import { Button } from "../ui/Button";
import { cx } from "../ui/classes";
import { AlertCircle } from "../ui/icons";
import { Timestamp } from "./Timestamp";

export interface TicketExternalWaitSectionProps {
  wait: ExternalWaitInfo;
  canWriteTasks: boolean;
  resumeEnabled: boolean;
  actionBusy: boolean;
  onResume: () => void;
}

export function TicketExternalWaitSection(props: TicketExternalWaitSectionProps) {
  return (
    <section class="flex flex-col gap-3 rounded-xl border border-border-subtle bg-surface p-4 sm:p-5">
      <h2 class="m-0 text-base font-semibold text-text-primary">External Wait</h2>
      <div class="flex flex-col gap-2.5 rounded-lg border border-border-subtle bg-canvas p-3.5 text-sm">
        <div class="flex flex-wrap items-center gap-1.5">
          <span class={cx(PILL_NEUTRAL, "font-mono")}>Ref: {props.wait.externalRef}</span>
          <Show when={props.wait.gitHeadSha}>
            {(sha) => <span class={cx(PILL_NEUTRAL, "font-mono")}>SHA: {sha().slice(0, 9)}</span>}
          </Show>
          <span class={cx(PILL_NEUTRAL, "font-mono")}>Paused by {props.wait.actorId}</span>
          <span class="text-xs text-text-muted">
            <Timestamp iso={props.wait.pausedAt} />
          </span>
        </div>
        <div class="text-xs text-text-muted">
          Check command:{" "}
          <code class="rounded bg-surface-muted px-1 py-0.5 font-mono text-text-primary">
            {props.wait.checkCommand}
          </code>
        </div>
        <div class="text-text-primary">
          <strong>Remaining work:</strong> {props.wait.remainingWork}
        </div>
        <Show
          when={props.canWriteTasks && props.resumeEnabled}
          fallback={
            <Show when={!props.canWriteTasks}>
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
                  External wait cannot be resumed.
                </span>
              </div>
            </Show>
          }
        >
          <div class="flex flex-wrap gap-2">
            <Button
              type="button"
              variant="primary"
              size="sm"
              disabled={props.actionBusy}
              onClick={() => props.onResume()}
            >
              Resume to Ready
            </Button>
          </div>
        </Show>
      </div>
    </section>
  );
}
