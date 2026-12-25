import { For, Match, Show, Switch } from "solid-js";
import type { ReviewGateVerdict, ReviewVerdictSummary } from "../api";
import { PILL_BASE, PILL_BOUNDARY, PILL_NEUTRAL } from "./StatusBadge";
import { cx } from "./ui/classes";

const VERDICT_META: Record<ReviewGateVerdict, { label: string; pillClass: string }> = {
  pass: { label: "PASS", pillClass: "bg-status-done-bg text-status-done-fg" },
  block: { label: "BLOCK", pillClass: "bg-status-quarantine-bg text-status-quarantine-fg" },
  error: { label: "ERROR", pillClass: "bg-status-approval-bg text-status-approval-fg" },
};

function formatBlockerCount(count: number): string {
  return `${count} ${count === 1 ? "blocker" : "blockers"}`;
}

function formatVerdictTitle(verdict: ReviewVerdictSummary): string {
  const parts = [`${verdict.focus}: ${VERDICT_META[verdict.verdict].label}`];
  if (verdict.isAdvisory) {
    parts.push("advisory");
  }
  if (verdict.blockerCount > 0) {
    parts.push(formatBlockerCount(verdict.blockerCount));
  }
  parts.push(`SHA ${verdict.reviewedSha.slice(0, 7)}`);
  parts.push(`by ${verdict.actorId}`);
  if (verdict.summary.trim().length > 0) {
    parts.push(`— ${verdict.summary}`);
  }
  return parts.join(" · ");
}

export interface VerdictSummaryPillsProps {
  verdicts: readonly ReviewVerdictSummary[];
  mode?: "compact" | "detailed";
  class?: string;
}

export function VerdictSummaryPills(props: VerdictSummaryPillsProps) {
  return (
    <Show when={props.verdicts.length > 0}>
      <Switch>
        <Match when={(props.mode ?? "compact") === "detailed"}>
          <ul class={cx("m-0 flex list-none flex-col gap-2 p-0", props.class)}>
            <For each={props.verdicts}>
              {(v) => (
                <li class="flex flex-col gap-1.5 rounded-lg border border-border-subtle bg-canvas p-2.5">
                  <div class="flex flex-wrap items-center gap-1.5">
                    <span
                      class={cx(PILL_BASE, VERDICT_META[v.verdict].pillClass)}
                      data-verdict={v.verdict}
                      data-focus={v.focus}
                      data-advisory={String(v.isAdvisory)}
                    >
                      {v.focus}: {VERDICT_META[v.verdict].label}
                    </span>
                    <Show when={v.isAdvisory}>
                      <span class={PILL_NEUTRAL}>advisory</span>
                    </Show>
                    <Show when={v.blockerCount > 0}>
                      <span class={cx(PILL_BOUNDARY, "tabular-nums")}>
                        {formatBlockerCount(v.blockerCount)}
                      </span>
                    </Show>
                    <span class={cx(PILL_NEUTRAL, "font-mono")}>
                      {v.reviewedSha.slice(0, 7)}
                    </span>
                    <span class={cx(PILL_NEUTRAL, "font-mono")}>{v.actorId}</span>
                  </div>
                  <Show when={v.summary.trim().length > 0}>
                    <p class="m-0 text-xs text-text-secondary break-words">{v.summary}</p>
                  </Show>
                </li>
              )}
            </For>
          </ul>
        </Match>
        <Match when={(props.mode ?? "compact") === "compact"}>
          <ul class={cx("m-0 flex list-none flex-wrap items-center gap-1 p-0", props.class)}>
            <For each={props.verdicts}>
              {(v) => (
                <li class="max-w-full">
                  <span
                    role="note"
                    class={cx(
                      "inline-flex max-w-full flex-wrap items-center gap-1 rounded-md px-1.5 py-0.5 text-[11px] font-medium leading-tight",
                      VERDICT_META[v.verdict].pillClass
                    )}
                    data-verdict={v.verdict}
                    data-focus={v.focus}
                    data-advisory={String(v.isAdvisory)}
                    title={formatVerdictTitle(v)}
                    aria-label={formatVerdictTitle(v)}
                  >
                    <span class="whitespace-nowrap">
                      {v.focus}: {VERDICT_META[v.verdict].label}
                    </span>
                    <Show when={v.isAdvisory}>
                      <span
                        class={cx(
                          PILL_NEUTRAL,
                          "whitespace-nowrap px-1 py-0 text-[10px] leading-tight"
                        )}
                      >
                        advisory
                      </span>
                    </Show>
                    <Show when={v.blockerCount > 0}>
                      <span
                        class={cx(
                          PILL_BOUNDARY,
                          "whitespace-nowrap px-1 py-0 text-[10px] leading-tight tabular-nums"
                        )}
                      >
                        {formatBlockerCount(v.blockerCount)}
                      </span>
                    </Show>
                  </span>
                </li>
              )}
            </For>
          </ul>
        </Match>
      </Switch>
    </Show>
  );
}
