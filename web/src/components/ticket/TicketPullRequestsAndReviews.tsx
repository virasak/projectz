import { For, Show } from "solid-js";
import { formatPrLabel, type ReviewFinding, type WorkItemDetail } from "../../api";
import { isSafeLinkUrl } from "../../router";
import {
  getVerdictPillClass,
  PILL_BASE,
  PILL_BOUNDARY,
  PILL_NEUTRAL,
  STATUS_PILL_CLASSES,
} from "../StatusBadge";
import { cx } from "../ui/classes";
import { Timestamp } from "./Timestamp";

export interface TicketPullRequestsAndReviewsProps {
  pullRequests: WorkItemDetail["pullRequests"];
  targetRepo: WorkItemDetail["targetRepo"];
  reviewVerdicts: WorkItemDetail["reviewVerdicts"];
  reviewFindings: WorkItemDetail["reviewFindings"];
  lastReviewedSha: WorkItemDetail["lastReviewedSha"];
  findingsByVerdictId: Map<string, ReviewFinding[]>;
  ungroupedFindings: ReviewFinding[];
  media: WorkItemDetail["media"];
}

export function TicketPullRequestsAndReviews(props: TicketPullRequestsAndReviewsProps) {
  return (
    <>
      <Show when={props.pullRequests.length > 0}>
        <section class="flex flex-col gap-3 rounded-xl border border-border-subtle bg-surface p-4 sm:p-5">
          <h2 class="m-0 text-base font-semibold text-text-primary">
            Pull Requests ({props.pullRequests.length})
          </h2>
          <ul class="m-0 flex list-none flex-col gap-2 p-0">
            <For each={props.pullRequests}>
              {(pr) => {
                const prProvider = () =>
                  props.targetRepo?.id === pr.repoId ? (props.targetRepo?.provider ?? null) : null;
                const prLabel = () => formatPrLabel(pr.prNumber, prProvider(), pr.prUrl);
                const ciStatusKey =
                  pr.ciStatus === "success"
                    ? "done"
                    : pr.ciStatus === "failure"
                      ? "quarantined"
                      : "in_progress";
                return (
                  <li class="rounded-lg border border-border-subtle bg-canvas p-3 text-sm">
                    <div class="flex flex-wrap items-center gap-1.5">
                      <Show
                        when={isSafeLinkUrl(pr.prUrl)}
                        fallback={<span class="font-mono text-xs font-semibold">{prLabel()}</span>}
                      >
                        <a
                          href={pr.prUrl}
                          target="_blank"
                          rel="noopener noreferrer"
                          class="font-mono text-xs font-semibold text-accent underline underline-offset-2"
                        >
                          {prLabel()}
                        </a>
                      </Show>
                      <span class={PILL_NEUTRAL}>{pr.prState}</span>
                      <span
                        class={cx(PILL_BASE, STATUS_PILL_CLASSES[ciStatusKey])}
                        data-status={ciStatusKey}
                      >
                        CI: {pr.ciStatus}
                      </span>
                      <span class={cx(PILL_NEUTRAL, "font-mono")}>{pr.branchName}</span>
                      <span class={cx(PILL_NEUTRAL, "font-mono")}>{pr.headSha.slice(0, 8)}</span>
                      <span class="text-xs text-text-muted">
                        Synced <Timestamp iso={pr.lastSyncedAt} />
                      </span>
                    </div>
                  </li>
                );
              }}
            </For>
          </ul>
        </section>
      </Show>

      <Show when={props.reviewVerdicts.length > 0 || props.reviewFindings.length > 0}>
        <section class="flex flex-col gap-4 rounded-xl border border-border-subtle bg-surface p-4 sm:p-5">
          <div class="flex flex-wrap items-center justify-between gap-2 border-b border-border-subtle pb-3">
            <h2 class="m-0 text-base font-semibold text-text-primary">
              Review Verdicts &amp; Findings ({props.reviewVerdicts.length} verdict
              {props.reviewVerdicts.length === 1 ? "" : "s"} · {props.reviewFindings.length} finding
              {props.reviewFindings.length === 1 ? "" : "s"})
            </h2>
            <Show when={props.lastReviewedSha}>
              {(sha) => (
                <span class={cx(PILL_NEUTRAL, "font-mono")}>
                  Last reviewed SHA: {sha().slice(0, 9)}
                </span>
              )}
            </Show>
          </div>

          <Show when={props.reviewVerdicts.length > 0}>
            <ul class="m-0 flex list-none flex-col gap-3 p-0">
              <For each={props.reviewVerdicts}>
                {(v) => {
                  const groupedFindings = () => props.findingsByVerdictId.get(v.id) ?? [];
                  const providerModel = [v.provider, v.model].filter(Boolean).join(" / ");
                  return (
                    <li class="flex flex-col gap-2 rounded-lg border border-border-subtle bg-canvas p-3.5 text-sm">
                      <div class="flex flex-wrap items-center gap-1.5">
                        <span
                          class={cx(PILL_BASE, getVerdictPillClass(v.verdict))}
                          data-verdict={v.verdict}
                        >
                          {v.verdict.toUpperCase()}
                        </span>
                        <span class={PILL_NEUTRAL}>{v.focus}</span>
                        <Show when={v.isAdvisory}>
                          <span class={PILL_NEUTRAL}>Advisory</span>
                        </Show>
                        <span class={cx(PILL_NEUTRAL, "font-mono")}>
                          {v.reviewedSha.slice(0, 9)}
                        </span>
                        <Show when={providerModel}>
                          <span class={cx(PILL_NEUTRAL, "font-mono")}>{providerModel}</span>
                        </Show>
                        <span class="text-xs text-text-muted">
                          <Timestamp iso={v.createdAt} />
                        </span>
                      </div>
                      <Show when={v.summary}>
                        <div class="text-text-primary">{v.summary}</div>
                      </Show>
                      <Show when={v.errorMessage}>
                        <div class="text-xs font-medium text-status-quarantine-fg">
                          {v.errorMessage}
                        </div>
                      </Show>
                      <Show when={groupedFindings().length > 0}>
                        <ul class="m-0 flex list-none flex-col gap-2 border-t border-border-subtle p-0 pt-2">
                          <For each={groupedFindings()}>
                            {(finding) => (
                              <li class="flex flex-col gap-1.5 rounded-md border border-border-subtle bg-surface p-2.5 text-xs">
                                <div class="flex flex-wrap items-center gap-1.5">
                                  <span class={PILL_NEUTRAL}>{finding.severity}</span>
                                  <Show when={finding.ruleName}>
                                    <span class={cx(PILL_NEUTRAL, "font-mono")}>
                                      {finding.ruleName}
                                    </span>
                                  </Show>
                                  <Show when={finding.filePath}>
                                    <span class={cx(PILL_BOUNDARY, "font-mono")}>
                                      {finding.filePath}
                                      {finding.lineNumber !== null ? `:${finding.lineNumber}` : ""}
                                    </span>
                                  </Show>
                                  <Show when={finding.isResolved}>
                                    <span class={PILL_NEUTRAL}>Resolved</span>
                                  </Show>
                                </div>
                                <div class="text-sm text-text-primary">{finding.body}</div>
                              </li>
                            )}
                          </For>
                        </ul>
                      </Show>
                    </li>
                  );
                }}
              </For>
            </ul>
          </Show>

          <Show when={props.ungroupedFindings.length > 0}>
            <div class="flex flex-col gap-2 border-t border-border-subtle pt-4">
              <h3 class="m-0 text-sm font-semibold text-text-primary">
                {props.reviewVerdicts.length > 0 ? "Additional Review Findings" : "Review Findings"}
              </h3>
              <ul class="m-0 flex list-none flex-col gap-2 p-0">
                <For each={props.ungroupedFindings}>
                  {(finding) => (
                    <li class="flex flex-col gap-1.5 rounded-lg border border-border-subtle bg-canvas p-3 text-sm">
                      <div class="flex flex-wrap items-center gap-1.5">
                        <span class={cx(PILL_NEUTRAL, "font-mono")}>{finding.actorId}</span>
                        <span class={PILL_NEUTRAL}>{finding.verdict}</span>
                        <span class={PILL_NEUTRAL}>{finding.severity}</span>
                        <Show when={finding.ruleName}>
                          <span class={cx(PILL_NEUTRAL, "font-mono")}>{finding.ruleName}</span>
                        </Show>
                        <Show when={finding.filePath}>
                          <span class={cx(PILL_BOUNDARY, "font-mono")}>
                            {finding.filePath}
                            {finding.lineNumber !== null ? `:${finding.lineNumber}` : ""}
                          </span>
                        </Show>
                        <Show when={finding.isResolved}>
                          <span class={PILL_NEUTRAL}>Resolved</span>
                        </Show>
                      </div>
                      <div class="text-text-primary">{finding.body}</div>
                    </li>
                  )}
                </For>
              </ul>
            </div>
          </Show>
        </section>
      </Show>

      <Show when={props.media.length > 0}>
        <section class="flex flex-col gap-3 rounded-xl border border-border-subtle bg-surface p-4 sm:p-5">
          <h2 class="m-0 text-base font-semibold text-text-primary">
            Screenshots &amp; Media ({props.media.length})
          </h2>
          <div class="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <For each={props.media}>
              {(m) => {
                const pairBadge = [m.pairGroup, m.pairRole].filter(Boolean).join(" · ");
                return (
                  <figure class="m-0 flex flex-col overflow-hidden rounded-lg border border-border-subtle bg-canvas">
                    <Show
                      when={isSafeLinkUrl(m.url)}
                      fallback={
                        <div class="flex aspect-video items-center justify-center bg-surface-muted px-3 text-center text-xs text-text-muted">
                          Invalid media URL
                        </div>
                      }
                    >
                      <a
                        href={m.url}
                        target="_blank"
                        rel="noopener noreferrer"
                        class="block aspect-video overflow-hidden bg-surface-muted"
                      >
                        <img
                          src={m.url}
                          alt={m.label}
                          loading="lazy"
                          class="h-full w-full object-cover"
                        />
                      </a>
                    </Show>
                    <figcaption class="flex flex-col gap-1.5 p-2.5">
                      <div class="text-xs font-medium text-text-primary">{m.label}</div>
                      <div class="flex flex-wrap items-center justify-between gap-1.5">
                        <Show when={pairBadge}>
                          <span class={cx(PILL_NEUTRAL, "font-mono")}>{pairBadge}</span>
                        </Show>
                        <Show when={isSafeLinkUrl(m.url)} fallback={null}>
                          <a
                            href={m.url}
                            target="_blank"
                            rel="noopener noreferrer"
                            class="text-xs font-medium text-accent underline underline-offset-2"
                          >
                            Open in new tab
                          </a>
                        </Show>
                      </div>
                    </figcaption>
                  </figure>
                );
              }}
            </For>
          </div>
        </section>
      </Show>
    </>
  );
}
