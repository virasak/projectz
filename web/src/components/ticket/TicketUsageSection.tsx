import { createUniqueId, For, Show } from "solid-js";
import type { ActorRole, AgentUsageEventRecord, UsageSummary } from "../../api";
import { formatTokenBreakdownTitle, formatTokenCount, formatUsd } from "../../lib/format";
import { PILL_BASE, PILL_NEUTRAL, ROLE_PILL_CLASSES } from "../StatusBadge";
import { cx } from "../ui/classes";
import { Timestamp } from "./Timestamp";

const ROLE_LABELS: Record<ActorRole, string> = {
  builder_agent: "Builder",
  reviewer_agent: "Reviewer",
  triage_agent: "Triage",
  human: "Human",
  system: "System",
};

export interface TicketUsageSectionProps {
  usageSummary?: UsageSummary;
  usageEvents?: readonly AgentUsageEventRecord[];
}

export function TicketUsageSection(props: TicketUsageSectionProps) {
  const headingId = createUniqueId();
  const captionId = createUniqueId();
  const events = () => props.usageEvents ?? [];
  const hasSummary = () => Boolean(props.usageSummary && props.usageSummary.runCount > 0);

  return (
    <section
      aria-labelledby={headingId}
      class="flex flex-col gap-3 rounded-xl border border-border-subtle bg-surface p-4 sm:p-5"
    >
      <div class="flex flex-wrap items-center justify-between gap-2">
        <h2 id={headingId} class="m-0 text-base font-semibold text-text-primary">
          Agent Usage &amp; Runs ({events().length})
        </h2>
        <Show when={hasSummary() ? props.usageSummary : undefined}>
          {(summary) => (
            <div class="flex flex-wrap items-center gap-2 text-xs text-text-secondary tabular-nums">
              <span
                title={formatTokenBreakdownTitle(
                  summary().inputTokens,
                  summary().outputTokens,
                  summary().cachedTokens
                )}
              >
                {formatTokenCount(summary().inputTokens)} in ·{" "}
                {formatTokenCount(summary().outputTokens)} out ·{" "}
                {formatTokenCount(summary().cachedTokens)} cached
              </span>
              <Show when={summary().unpricedRunCount > 0}>
                <span
                  class={cx(PILL_BASE, "bg-status-active-bg text-status-active-fg")}
                  data-cost-source="unpriced"
                >
                  {summary().unpricedRunCount} unpriced
                </span>
              </Show>
            </div>
          )}
        </Show>
      </div>

      <Show
        when={events().length > 0}
        fallback={<p class="m-0 text-xs text-text-muted">No agent usage runs recorded yet.</p>}
      >
        <section
          tabindex={0}
          aria-labelledby={captionId}
          class="responsive-table-wrap overflow-x-auto rounded-lg border border-border-subtle"
        >
          <table data-responsive-table="true" class="w-full border-collapse text-left text-sm">
            <caption id={captionId} class="sr-only">
              Agent Usage &amp; Runs ({events().length})
            </caption>
            <thead>
              <tr class="border-b border-border-subtle bg-surface-muted/60 text-xs font-semibold text-text-secondary">
                <th scope="col" class="px-2 py-2">
                  Timestamp
                </th>
                <th scope="col" class="px-2 py-2">
                  Actor / Role
                </th>
                <th scope="col" class="px-2 py-2">
                  Runtime
                </th>
                <th scope="col" class="px-2 py-2">
                  Model
                </th>
                <th scope="col" class="px-2 py-2">
                  Effort
                </th>
                <th scope="col" class="px-2 py-2">
                  Turns
                </th>
                <th scope="col" class="px-2 py-2">
                  Tokens
                </th>
                <th scope="col" class="px-2 py-2">
                  Spend
                </th>
              </tr>
            </thead>
            <tbody class="divide-y divide-border-subtle">
              <For each={events()}>
                {(ev) => {
                  const hasTokens = () =>
                    ev.inputTokens > 0 || ev.outputTokens > 0 || ev.cachedTokens > 0;
                  const isUnpriced = () => ev.costSource === "unpriced";
                  return (
                    <tr class="transition-colors hover:bg-surface-muted/40">
                      <th
                        scope="row"
                        class="max-w-28 px-2 py-2 text-xs font-normal text-text-secondary"
                      >
                        <Timestamp iso={ev.createdAt} />
                      </th>
                      <td data-label="Actor / Role" data-stack="true" class="px-2 py-2">
                        <div class="flex flex-wrap items-center gap-1">
                          <span class="font-mono text-xs text-text-primary">{ev.actorId}</span>
                          <span
                            class={cx(PILL_BASE, ROLE_PILL_CLASSES[ev.role])}
                            data-actor-role={ev.role}
                          >
                            {ROLE_LABELS[ev.role]}
                          </span>
                          <Show when={ev.reviewFocus}>
                            {(focus) => (
                              <span
                                class={cx(PILL_NEUTRAL, "font-mono text-[11px]")}
                                data-review-focus={focus()}
                              >
                                {focus()}
                              </span>
                            )}
                          </Show>
                        </div>
                      </td>
                      <td data-label="Runtime" class="px-2 py-2 whitespace-nowrap">
                        <span class={cx(PILL_NEUTRAL, "font-mono")}>{ev.runtime}</span>
                      </td>
                      <td
                        data-label="Model"
                        class="px-2 py-2 font-mono text-xs text-text-secondary break-all"
                      >
                        {ev.model ?? "—"}
                      </td>
                      <td
                        data-label="Effort"
                        class="px-2 py-2 font-mono text-xs text-text-secondary whitespace-nowrap"
                      >
                        {ev.effort ?? "—"}
                      </td>
                      <td
                        data-label="Turns"
                        class="px-2 py-2 font-mono text-xs tabular-nums text-text-secondary"
                      >
                        {ev.turnsDelta}
                      </td>
                      <td
                        data-label="Tokens (In / Out / Cached)"
                        data-stack="true"
                        class="px-2 py-2 font-mono text-xs tabular-nums text-text-secondary whitespace-nowrap"
                      >
                        <Show when={hasTokens()} fallback={<span>—</span>}>
                          <span
                            title={formatTokenBreakdownTitle(
                              ev.inputTokens,
                              ev.outputTokens,
                              ev.cachedTokens
                            )}
                          >
                            {formatTokenCount(ev.inputTokens)} / {formatTokenCount(ev.outputTokens)}{" "}
                            / {formatTokenCount(ev.cachedTokens)}
                          </span>
                        </Show>
                      </td>
                      <td
                        data-label="Spend"
                        class="px-2 py-2 font-mono text-xs tabular-nums text-text-primary whitespace-nowrap"
                      >
                        <Show
                          when={isUnpriced()}
                          fallback={<span>{formatUsd(ev.costUsdDelta)}</span>}
                        >
                          <span
                            class={cx(
                              PILL_BASE,
                              "font-sans bg-status-active-bg text-status-active-fg"
                            )}
                            data-cost-source="unpriced"
                          >
                            Unpriced
                          </span>
                        </Show>
                      </td>
                    </tr>
                  );
                }}
              </For>
            </tbody>
          </table>
        </section>
      </Show>
    </section>
  );
}
