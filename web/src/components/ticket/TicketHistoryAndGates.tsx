import { For, Show } from "solid-js";
import { type ApprovalGateRecord, getTrustBoundaryMatches, type WorkItemDetail } from "../../api";
import { isSafeLinkUrl, toArtifactHref } from "../../router";
import {
  PILL_BASE,
  PILL_BOUNDARY,
  PILL_LANE,
  PILL_NEUTRAL,
  STATUS_PILL_CLASSES,
} from "../StatusBadge";
import { cx } from "../ui/classes";
import { GATE_STATUS_STYLE } from "./helpers";
import { Timestamp } from "./Timestamp";

export interface TicketHistoryAndGatesProps {
  checkpoints: WorkItemDetail["checkpoints"];
  trustBoundaryGlobs: WorkItemDetail["project"]["trustBoundaryGlobs"];
  artifactUriByKey: Map<string, string>;
  decidedGates: ApprovalGateRecord[];
  events: WorkItemDetail["events"];
  roleMessages: WorkItemDetail["roleMessages"];
}

export function TicketHistoryAndGates(props: TicketHistoryAndGatesProps) {
  return (
    <>
      <section class="flex flex-col gap-3 rounded-xl border border-border-subtle bg-surface p-4 sm:p-5">
        <h2 class="m-0 text-base font-semibold text-text-primary">
          Checkpoint Timeline ({props.checkpoints.length})
        </h2>
        <Show
          when={props.checkpoints.length > 0}
          fallback={<p class="m-0 text-xs text-text-muted">No checkpoints recorded yet.</p>}
        >
          <ol class="m-0 flex list-none flex-col gap-2.5 p-0">
            <For each={props.checkpoints}>
              {(cp) => {
                const boundarySet = () =>
                  new Set(getTrustBoundaryMatches(cp.filesTouched, props.trustBoundaryGlobs));
                const cpArtifactHref = () =>
                  cp.artifactR2Key
                    ? props.artifactUriByKey.get(cp.artifactR2Key) ||
                      toArtifactHref(cp.artifactR2Key)
                    : null;
                return (
                  <li class="flex flex-col gap-2 rounded-lg border border-border-subtle bg-canvas p-3.5 text-sm">
                    <div class="flex flex-wrap items-center gap-1.5">
                      <span class="text-xs text-text-muted">
                        <Timestamp iso={cp.createdAt} />
                      </span>
                      <span class={cx(PILL_NEUTRAL, "font-mono")}>{cp.actorId}</span>
                      <span class={cx(PILL_NEUTRAL, "font-mono")}>token #{cp.fencingToken}</span>
                      <span class={cx(PILL_NEUTRAL, "font-mono tabular-nums")}>
                        +{cp.turnsUsedDelta} turns · +${cp.costUsdDelta.toFixed(2)}
                      </span>
                      <Show when={cp.gitBranch}>
                        <span class={cx(PILL_NEUTRAL, "font-mono")}>{cp.gitBranch}</span>
                      </Show>
                      <Show when={cp.gitHeadSha}>
                        {(sha) => (
                          <span class={cx(PILL_NEUTRAL, "font-mono")}>{sha().slice(0, 8)}</span>
                        )}
                      </Show>
                    </div>
                    <strong class="font-semibold text-text-primary">{cp.summary}</strong>
                    <Show when={cp.decisions.length > 0}>
                      <ul class="m-0 list-disc space-y-0.5 pl-5 text-xs text-text-secondary">
                        <For each={cp.decisions}>{(decision) => <li>{decision}</li>}</For>
                      </ul>
                    </Show>
                    <Show when={cp.filesTouched.length > 0}>
                      <ul class="m-0 flex list-none flex-wrap gap-1.5 p-0">
                        <For each={cp.filesTouched}>
                          {(file) => (
                            <li>
                              <span
                                class={cx(
                                  "font-mono",
                                  boundarySet().has(file.replace(/^\.\//, ""))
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
                    </Show>
                    <div class="text-xs text-text-muted">Next: {cp.nextStep}</div>
                    <Show when={cp.artifactR2Key && cpArtifactHref()}>
                      {(href) => (
                        <div class="text-xs text-text-muted">
                          Artifact:{" "}
                          <Show
                            when={isSafeLinkUrl(href())}
                            fallback={
                              <span class="font-mono text-text-secondary">{cp.artifactR2Key}</span>
                            }
                          >
                            <a
                              href={href()}
                              target="_blank"
                              rel="noopener noreferrer"
                              class="font-mono text-accent underline underline-offset-2"
                            >
                              {cp.artifactR2Key}
                            </a>
                          </Show>
                        </div>
                      )}
                    </Show>
                  </li>
                );
              }}
            </For>
          </ol>
        </Show>
      </section>

      <Show when={props.decidedGates.length > 0}>
        <section class="flex flex-col gap-4 rounded-xl border border-border-subtle bg-surface p-4 sm:p-5">
          <h2 class="m-0 text-base font-semibold text-text-primary">
            Approval Gate History ({props.decidedGates.length})
          </h2>

          <div class="flex flex-col gap-2">
            <h3 class="m-0 text-sm font-semibold text-text-primary">
              Decided Gates ({props.decidedGates.length})
            </h3>
            <ul class="m-0 flex list-none flex-col gap-2 p-0">
              <For each={props.decidedGates}>
                {(gate) => {
                  const gateStyle = GATE_STATUS_STYLE[gate.status];
                  return (
                    <li class="flex flex-col gap-1.5 rounded-lg border border-border-subtle bg-canvas p-3 text-sm">
                      <div class="flex flex-wrap items-center gap-1.5">
                        <span
                          class={cx(PILL_BASE, STATUS_PILL_CLASSES[gateStyle])}
                          data-status={gateStyle}
                        >
                          {gate.status}
                        </span>
                        <span class={PILL_BOUNDARY}>{gate.gateType}</span>
                        <span class={cx(PILL_NEUTRAL, "font-mono")}>
                          Requested by {gate.requestedBy}
                        </span>
                        <Show when={gate.decidedBy}>
                          {(decidedBy) => (
                            <span class={cx(PILL_NEUTRAL, "font-mono")}>
                              Decided by {decidedBy()}
                            </span>
                          )}
                        </Show>
                      </div>
                      <div class="text-text-primary">{gate.reason}</div>
                      <Show when={gate.decisionNote}>
                        {(note) => <div class="text-xs text-text-muted">Note: {note()}</div>}
                      </Show>
                      <div class="flex flex-wrap gap-2 text-xs text-text-muted">
                        <span>
                          Created <Timestamp iso={gate.createdAt} />
                        </span>
                        <Show when={gate.decidedAt}>
                          {(decidedAt) => (
                            <span>
                              · Decided <Timestamp iso={decidedAt()} />
                            </span>
                          )}
                        </Show>
                      </div>
                    </li>
                  );
                }}
              </For>
            </ul>
          </div>
        </section>
      </Show>

      <section class="flex flex-col gap-4 rounded-xl border border-border-subtle bg-surface p-4 sm:p-5">
        <h2 class="m-0 text-base font-semibold text-text-primary">Activity &amp; Role Messages</h2>

        <div class="flex flex-col gap-2">
          <h3 class="m-0 text-sm font-semibold text-text-primary">
            Project Events ({props.events.length})
          </h3>
          <Show
            when={props.events.length > 0}
            fallback={
              <p class="m-0 text-xs text-text-muted">No project events recorded for this ticket.</p>
            }
          >
            <ul class="m-0 flex list-none flex-col gap-2 p-0">
              <For each={props.events}>
                {(ev) => (
                  <li class="flex flex-col gap-1 rounded-lg border border-border-subtle bg-canvas p-3 text-sm">
                    <div class="flex flex-wrap items-center gap-1.5">
                      <span class={cx(PILL_NEUTRAL, "font-mono")}>#{ev.seq}</span>
                      <span class={PILL_NEUTRAL}>{ev.source}</span>
                      <span class={cx(PILL_LANE, "font-mono")}>{ev.eventType}</span>
                      <span class="text-xs text-text-muted">
                        <Timestamp iso={ev.createdAt} />
                      </span>
                    </div>
                    <div class="text-text-primary">{ev.eventLine}</div>
                  </li>
                )}
              </For>
            </ul>
          </Show>
        </div>

        <div class="flex flex-col gap-2 border-t border-border-subtle pt-4">
          <h3 class="m-0 text-sm font-semibold text-text-primary">
            Linked Role Messages ({props.roleMessages.length})
          </h3>
          <Show
            when={props.roleMessages.length > 0}
            fallback={<p class="m-0 text-xs text-text-muted">No linked role messages.</p>}
          >
            <ul class="m-0 flex list-none flex-col gap-2 p-0">
              <For each={props.roleMessages}>
                {(msg) => (
                  <li class="flex flex-col gap-1 rounded-lg border border-border-subtle bg-canvas p-3 text-sm">
                    <div class="flex flex-wrap items-center gap-1.5">
                      <span class={cx(PILL_NEUTRAL, "font-mono")}>
                        {msg.fromRole} → {msg.toRole}
                      </span>
                      <span class={PILL_NEUTRAL}>{msg.status}</span>
                      <span class="text-xs text-text-muted">
                        <Timestamp iso={msg.createdAt} />
                      </span>
                    </div>
                    <strong class="font-semibold text-text-primary">{msg.subject}</strong>
                    <div class="text-text-secondary">{msg.body}</div>
                  </li>
                )}
              </For>
            </ul>
          </Show>
        </div>
      </section>
    </>
  );
}
