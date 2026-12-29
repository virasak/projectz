import { createUniqueId, For, Show } from "solid-js";
import type { WorkItemDetail } from "../../api";
import type { TicketPacketEntry } from "../../machines/ticketPageMachine";
import { isSafeLinkUrl, toArtifactHref } from "../../router";
import {
  BANNER_TONE_CLASSES,
  PILL_BASE,
  PILL_BOUNDARY,
  PILL_NEUTRAL,
  STATUS_PILL_CLASSES,
} from "../StatusBadge";
import { cx } from "../ui/classes";
import { AlertCircle } from "../ui/icons";
import { Timestamp } from "./Timestamp";

export interface TicketVerificationSectionProps {
  packetEntry: TicketPacketEntry | null;
  packetBoundarySet: Set<string>;
  artifactUris: WorkItemDetail["artifactUris"];
}

export function TicketVerificationSection(props: TicketVerificationSectionProps) {
  const commandsCaptionId = createUniqueId();
  const packet = () => props.packetEntry?.packet ?? null;

  return (
    <Show when={props.packetEntry !== null || props.artifactUris.length > 0}>
      <section class="flex flex-col gap-4 rounded-xl border border-border-subtle bg-surface p-4 sm:p-5">
        <h2 class="m-0 text-base font-semibold text-text-primary">
          Verification Packet &amp; Artifacts
        </h2>

        <Show when={props.packetEntry?.error}>
          {(err) => (
            <div
              class={cx(
                "flex items-center gap-2 rounded-lg border px-3 py-2 text-xs font-medium",
                BANNER_TONE_CLASSES.error
              )}
              data-tone="error"
              role="alert"
            >
              <AlertCircle class="size-4 shrink-0" aria-hidden="true" />
              <span>Failed to load R2 verification packet: {err()}</span>
            </div>
          )}
        </Show>

        <Show when={packet()}>
          {(p) => (
            <div class="flex flex-col gap-3">
              <div class="flex flex-wrap items-center gap-1.5">
                <span class={cx(PILL_NEUTRAL, "font-mono")}>{p().actorId}</span>
                <span class={cx(PILL_NEUTRAL, "font-mono")}>token #{p().fencingToken}</span>
                <span class="text-xs text-text-muted">
                  <Timestamp iso={p().createdAt} />
                </span>
              </div>

              <div class="text-sm text-text-primary">
                <strong>Summary:</strong> {p().summary}
                <Show when={p().diffSummary}>
                  {(diff) => <div class="mt-0.5 text-xs text-text-muted">{diff()}</div>}
                </Show>
              </div>

              <section
                tabindex={0}
                aria-labelledby={commandsCaptionId}
                class="responsive-table-wrap overflow-x-auto rounded-lg border border-border-subtle"
              >
                <table
                  data-responsive-table="true"
                  class="w-full border-collapse text-left text-xs"
                >
                  <caption
                    id={commandsCaptionId}
                    class="border-b border-border-subtle bg-surface-muted/40 px-3 py-2 text-left text-xs font-semibold text-text-secondary"
                  >
                    Commands Executed ({p().testsRun.length})
                  </caption>
                  <thead>
                    <tr class="border-b border-border-subtle bg-surface-muted/60 text-xs font-semibold text-text-secondary">
                      <th scope="col" class="px-3 py-2">
                        Command
                      </th>
                      <th scope="col" class="px-3 py-2">
                        Exit Code
                      </th>
                      <th scope="col" class="px-3 py-2">
                        Summary
                      </th>
                    </tr>
                  </thead>
                  <tbody class="divide-y divide-border-subtle">
                    <For each={p().testsRun}>
                      {(run) => {
                        const exitCode = run.exitCode ?? (run.passed ? 0 : 1);
                        const statusKey = run.passed ? "done" : "quarantined";
                        return (
                          <tr>
                            <th
                              scope="row"
                              class="px-3 py-2 font-mono font-medium text-text-primary"
                            >
                              {run.command}
                            </th>
                            <td data-label="Exit Code" class="px-3 py-2 whitespace-nowrap">
                              <span
                                class={cx(
                                  PILL_BASE,
                                  STATUS_PILL_CLASSES[statusKey],
                                  "font-mono tabular-nums"
                                )}
                                data-status={statusKey}
                              >
                                {run.passed ? "PASS" : "FAIL"} (exit {exitCode})
                              </span>
                            </td>
                            <td data-label="Summary" class="px-3 py-2 text-text-secondary">
                              {run.outputSummary ?? "—"}
                            </td>
                          </tr>
                        );
                      }}
                    </For>
                  </tbody>
                </table>
              </section>

              <Show when={p().filesChanged.length > 0}>
                <div class="flex flex-col gap-1.5">
                  <div class="text-xs font-medium text-text-muted">
                    Files Changed ({p().filesChanged.length})
                  </div>
                  <ul class="m-0 flex list-none flex-wrap gap-1.5 p-0">
                    <For each={p().filesChanged}>
                      {(file) => (
                        <li>
                          <span
                            class={cx(
                              "font-mono",
                              props.packetBoundarySet.has(file.replace(/^\.\//, ""))
                                ? PILL_BOUNDARY
                                : PILL_NEUTRAL
                            )}
                          >
                            {file}
                          </span>
                        </li>
                      )}
                    </For>
                  </ul>
                </div>
              </Show>
            </div>
          )}
        </Show>

        <Show when={props.artifactUris.length > 0}>
          <div class="flex flex-col gap-2 border-t border-border-subtle pt-4">
            <h3 class="m-0 text-sm font-semibold text-text-primary">
              Artifact URIs ({props.artifactUris.length})
            </h3>
            <ul class="m-0 flex list-none flex-col gap-1.5 p-0">
              <For each={props.artifactUris}>
                {(artifact) => {
                  const href = () => artifact.uri || toArtifactHref(artifact.r2Key);
                  return (
                    <li class="rounded-md border border-border-subtle bg-canvas px-3 py-2">
                      <Show
                        when={isSafeLinkUrl(href())}
                        fallback={
                          <span class="font-mono text-xs text-text-secondary">
                            {artifact.r2Key}
                          </span>
                        }
                      >
                        <a
                          href={href()}
                          target="_blank"
                          rel="noopener noreferrer"
                          class="font-mono text-xs text-accent underline underline-offset-2"
                        >
                          {artifact.r2Key}
                        </a>
                      </Show>
                    </li>
                  );
                }}
              </For>
            </ul>
          </div>
        </Show>
      </section>
    </Show>
  );
}
