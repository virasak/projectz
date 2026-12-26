import {
  createEffect,
  createMemo,
  createStore,
  createUniqueId,
  For,
  Show,
  untrack,
} from "solid-js";
import {
  decideApprovalGate,
  fetchVerificationPacket,
  fetchWorkItemDetail,
  formatPrLabel,
  getTrustBoundaryMatches,
  type ProjectInbox,
  type ProjectRepositoryRecord,
  resetQuarantine,
  type VerificationPacket,
  type WorkItemDetail,
} from "../api";
import {
  BANNER_TONE_CLASSES,
  BudgetMeter,
  PILL_BASE,
  PILL_BOUNDARY,
  PILL_NEUTRAL,
  PriorityBadge,
  STATUS_PILL_CLASSES,
  StatusBadge,
} from "../components/StatusBadge";
import { VerdictSummaryPills } from "../components/VerdictSummaryPills";
import { Button } from "../components/ui/Button";
import { cx } from "../components/ui/classes";
import { Field, FieldLabel, TextInput } from "../components/ui/Field";
import { AlertCircle, CheckCircle2, ExternalLink, Inbox } from "../components/ui/icons";
import { toast } from "../components/ui/Toast";
import { isSafeLinkUrl } from "../router";

interface InboxViewProps {
  inbox: ProjectInbox;
  repositories?: readonly ProjectRepositoryRecord[];
  canApproveGates?: boolean;
  refreshNonce: number;
  onSelectWorkItem: (id: string) => void;
  onMutated: (message: string) => Promise<void> | void;
}

interface PacketEntry {
  key: string;
  packet: VerificationPacket | null;
  error: string | null;
}

function isAbortError(err: unknown): boolean {
  return (
    (err instanceof DOMException && err.name === "AbortError") ||
    (err instanceof Error && err.name === "AbortError")
  );
}

interface InboxDataState {
  detailsById: Record<string, WorkItemDetail>;
  packetsById: Record<string, PacketEntry>;
  detailErrorsById: Record<string, string>;
  loading: boolean;
  busyId: string | null;
  actionError: string | null;
}

interface InboxDraftState {
  notesByGateId: Record<string, string>;
  overridesByItemId: Record<string, { turns: string; cost: string }>;
}

export function InboxView(props: InboxViewProps) {
  const canApproveGates = () => props.canApproveGates !== false;
  const headingId = createUniqueId();
  const [inboxData, setInboxData] = createStore<InboxDataState>({
    detailsById: {},
    packetsById: {},
    detailErrorsById: {},
    loading: false,
    busyId: null,
    actionError: null,
  });
  const [drafts, setDrafts] = createStore<InboxDraftState>({
    notesByGateId: {},
    overridesByItemId: {},
  });

  const uniqueItemIds = createMemo(() => {
    const ids = new Set<string>();
    for (const gate of props.inbox.pendingGates) {
      ids.add(gate.workItemId);
    }
    for (const item of props.inbox.quarantinedItems) {
      ids.add(item.id);
    }
    return Array.from(ids);
  });

  const fetchKey = createMemo(() => `${props.refreshNonce}:${uniqueItemIds().join(",")}`);

  createEffect(fetchKey, () => {
    const nonce = untrack(() => props.refreshNonce);
    const ids = untrack(uniqueItemIds);
    if (nonce < 0 || ids.length === 0) {
      setInboxData((draft) => {
        draft.detailsById = {};
        draft.packetsById = {};
        draft.detailErrorsById = {};
        draft.loading = false;
      });
      return;
    }

    const controller = new AbortController();
    setInboxData((draft) => {
      draft.loading = true;
    });

    Promise.allSettled(
      ids.map(async (id) => {
        const detail = await fetchWorkItemDetail(id, { signal: controller.signal });
        const packetKey =
          detail.pullRequests.find((pr) => pr.verificationR2Key)?.verificationR2Key ??
          detail.artifactUris.find((u) => u.r2Key.includes("verification-"))?.r2Key ??
          null;

        let packetEntry: PacketEntry | null = null;
        if (packetKey) {
          try {
            const packet = await fetchVerificationPacket(packetKey, { signal: controller.signal });
            packetEntry = { key: packetKey, packet, error: null };
          } catch (err: unknown) {
            if (controller.signal.aborted || isAbortError(err)) {
              throw err;
            }
            packetEntry = {
              key: packetKey,
              packet: null,
              error: err instanceof Error ? err.message : "Failed to load verification packet",
            };
          }
        }

        return { id, detail, packetEntry };
      })
    )
      .then((results) => {
        if (controller.signal.aborted) {
          return;
        }
        const nextDetails: Record<string, WorkItemDetail> = {};
        const nextPackets: Record<string, PacketEntry> = {};
        const nextDetailErrors: Record<string, string> = {};
        for (let index = 0; index < results.length; index += 1) {
          const result = results[index];
          const id = ids[index];
          if (!result || id === undefined) {
            continue;
          }
          if (result.status === "fulfilled") {
            nextDetails[result.value.id] = result.value.detail;
            if (result.value.packetEntry) {
              nextPackets[result.value.id] = result.value.packetEntry;
            }
          } else if (!controller.signal.aborted && !isAbortError(result.reason)) {
            nextDetailErrors[id] =
              result.reason instanceof Error
                ? result.reason.message
                : "Failed to load work item details";
          }
        }
        if (!controller.signal.aborted) {
          setInboxData((draft) => {
            draft.detailsById = nextDetails;
            draft.packetsById = nextPackets;
            draft.detailErrorsById = nextDetailErrors;
          });
        }
      })
      .finally(() => {
        if (!controller.signal.aborted) {
          setInboxData((draft) => {
            draft.loading = false;
          });
        }
      });

    return () => {
      controller.abort();
    };
  });

  const handleGateDecision = async (
    gateId: string,
    itemKey: string,
    decision: "approved" | "rejected"
  ) => {
    if (!canApproveGates()) {
      return;
    }
    setInboxData((draft) => {
      draft.busyId = gateId;
      draft.actionError = null;
    });
    try {
      const note = drafts.notesByGateId[gateId];
      await decideApprovalGate(gateId, decision, note);
      setDrafts((draft) => {
        delete draft.notesByGateId[gateId];
      });
      await props.onMutated(
        decision === "approved"
          ? `Approved gate for ${itemKey}`
          : `Requested changes for ${itemKey}`
      );
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : "Failed to decide gate";
      setInboxData((draft) => {
        draft.actionError = message;
      });
      toast.error("Gate decision failed", { description: message });
    } finally {
      setInboxData((draft) => {
        draft.busyId = null;
      });
    }
  };

  const handleResetQuarantine = async (workItemId: string, itemKey: string) => {
    if (!canApproveGates()) {
      return;
    }
    const item = props.inbox.quarantinedItems.find((entry) => entry.id === workItemId);
    const override = drafts.overridesByItemId[workItemId];
    const defaultTurns = item ? Math.max(item.budget.maxAgentTurns * 2, item.turnsUsed + 40) : 100;
    const defaultCost = item ? Math.max(item.budget.maxCostUsd * 2, item.costUsdUsed + 3) : 10;

    const turnsVal = Number.parseInt(override?.turns ?? String(defaultTurns), 10);
    const costVal = Number.parseFloat(override?.cost ?? defaultCost.toFixed(2));
    const budgetOverride: { maxAgentTurns?: number; maxCostUsd?: number } = {};
    if (Number.isInteger(turnsVal) && turnsVal > 0) {
      budgetOverride.maxAgentTurns = turnsVal;
    }
    if (Number.isFinite(costVal) && costVal > 0) {
      budgetOverride.maxCostUsd = costVal;
    }

    setInboxData((draft) => {
      draft.busyId = workItemId;
      draft.actionError = null;
    });
    try {
      await resetQuarantine(workItemId, budgetOverride);
      await props.onMutated(`Reset quarantine budget and requeued ${itemKey}`);
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : "Failed to reset quarantine";
      setInboxData((draft) => {
        draft.actionError = message;
      });
      toast.error("Failed to reset quarantine", { description: message });
    } finally {
      setInboxData((draft) => {
        draft.busyId = null;
      });
    }
  };

  const totalCount = () => props.inbox.pendingGates.length + props.inbox.quarantinedItems.length;

  return (
    <section aria-labelledby={headingId} class="flex flex-col gap-4">
      <div class="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 id={headingId} class="m-0 text-xl font-semibold tracking-tight text-text-primary">
            Human Review &amp; Approval Inbox
          </h1>
          <p class="mt-0.5 mb-0 text-xs text-text-secondary">
            <span class="tabular-nums">{props.inbox.pendingGates.length}</span> pending approval
            gate(s) · <span class="tabular-nums">{props.inbox.quarantinedItems.length}</span>{" "}
            quarantined item(s)
          </p>
        </div>
      </div>

      <Show when={!canApproveGates()}>
        <div
          class={cx(
            "flex items-center gap-2 rounded-lg border px-3.5 py-2.5 text-xs",
            BANNER_TONE_CLASSES.info
          )}
          role="status"
          data-scope-note="approvals:decide"
        >
          <AlertCircle class="size-3.5 shrink-0" aria-hidden="true" />
          <span>
            Read-only mode: approving gates and resetting quarantined items require a human actor
            with <code class="font-mono">approvals:decide</code> scope.
          </span>
        </div>
      </Show>

      <Show when={inboxData.actionError}>
        {(err) => (
          <div
            class={cx(
              "flex items-center gap-2 rounded-lg border px-3.5 py-2.5 text-sm font-medium",
              BANNER_TONE_CLASSES.error
            )}
            data-tone="error"
            role="alert"
          >
            <AlertCircle class="size-4 shrink-0" aria-hidden="true" />
            <span>{err()}</span>
          </div>
        )}
      </Show>

      <Show when={totalCount() === 0}>
        <div class="flex flex-col items-start gap-2 rounded-xl border border-border-subtle bg-surface p-6">
          <div class="inline-flex size-9 items-center justify-center rounded-lg bg-surface-muted text-text-secondary">
            <Inbox class="size-4" aria-hidden="true" />
          </div>
          <h2 class="m-0 text-base font-semibold text-text-primary">Inbox Clear</h2>
          <p class="m-0 text-sm text-text-secondary">
            No work items are currently awaiting human approval or quarantined for budget breaches.
          </p>
        </div>
      </Show>

      <Show when={inboxData.loading && Object.keys(inboxData.detailsById).length === 0}>
        <p class="m-0 text-sm text-text-secondary">
          Loading verification packets and review findings…
        </p>
      </Show>

      <div class="flex flex-col gap-4">
        <For each={props.inbox.pendingGates}>
          {(gate) => {
            const detail = () => inboxData.detailsById[gate.workItemId];
            const packetEntry = () => inboxData.packetsById[gate.workItemId];
            const packet = () => packetEntry()?.packet ?? null;
            const globs = () =>
              props.inbox.trustBoundaryGlobs ?? detail()?.project.trustBoundaryGlobs ?? [];
            const filesChanged = () =>
              packet()?.filesChanged ??
              detail()?.checkpoints.flatMap((cp) => cp.filesTouched) ??
              [];
            const uniqueFiles = createMemo(() => Array.from(new Set(filesChanged())));
            const boundaryMatches = createMemo(() =>
              getTrustBoundaryMatches(uniqueFiles(), globs())
            );
            const primaryPr = () => detail()?.pullRequests[0] ?? null;
            const criteriaCaptionId = `criteria-caption-${gate.id}`;
            const commandsCaptionId = `commands-caption-${gate.id}`;

            const allTestsPassed = () => {
              const p = packet();
              return p !== null && p.testsRun.length > 0 && p.testsRun.every((test) => test.passed);
            };
            const hasBlockingFinding = () =>
              detail()?.reviewFindings.some(
                (f) =>
                  !f.isResolved &&
                  (f.verdict === "changes_requested" ||
                    f.severity === "error" ||
                    f.severity === "critical")
              ) ?? false;

            return (
              <article
                class="flex flex-col gap-4 rounded-xl border border-border-subtle border-l-4 border-l-status-approval-fg bg-surface p-4 shadow-2xs sm:p-5"
                data-kind="approval"
                aria-labelledby={`gate-title-${gate.id}`}
              >
                <div class="flex flex-wrap items-start justify-between gap-3">
                  <div class="flex min-w-0 flex-col gap-1.5">
                    <div class="flex flex-wrap items-center gap-1.5">
                      <span class={cx(PILL_NEUTRAL, "font-mono")}>{gate.itemKey}</span>
                      <Show when={detail()}>
                        {(d) => <PriorityBadge priority={d().workItem.priority} />}
                      </Show>
                      <StatusBadge status="awaiting_human_approval" />
                      <span class={PILL_BOUNDARY}>{gate.gateType}</span>
                      <span class={cx(PILL_NEUTRAL, "font-mono tabular-nums")}>
                        Blast radius: {uniqueFiles().length} file(s) · {boundaryMatches().length}{" "}
                        trust-boundary
                      </span>
                    </div>
                    <h2
                      id={`gate-title-${gate.id}`}
                      class="m-0 text-base font-semibold tracking-tight text-text-primary"
                    >
                      {gate.workItemTitle}
                    </h2>
                  </div>
                  <Button size="sm" onClick={() => props.onSelectWorkItem(gate.workItemId)}>
                    Inspect Full Context
                  </Button>
                </div>

                <div class="text-sm text-text-primary">
                  <strong>Gate Reason:</strong> {gate.reason}{" "}
                  <span class="text-xs text-text-muted">(Requested by {gate.requestedBy})</span>
                </div>

                <Show when={boundaryMatches().length > 0}>
                  <div class="flex flex-col gap-1.5">
                    <div class="text-xs font-medium text-text-muted">
                      Trust-Boundary Matched Files
                    </div>
                    <ul class="m-0 flex list-none flex-wrap gap-1.5 p-0">
                      <For each={boundaryMatches()}>
                        {(file) => (
                          <li>
                            <span class={cx(PILL_BOUNDARY, "font-mono")}>{file}</span>
                          </li>
                        )}
                      </For>
                    </ul>
                  </div>
                </Show>

                <Show when={primaryPr()}>
                  {(pr) => {
                    const ciStatusKey = () =>
                      pr().ciStatus === "success"
                        ? "done"
                        : pr().ciStatus === "failure"
                          ? "quarantined"
                          : "in_progress";
                    const prLabel = () =>
                      formatPrLabel(
                        pr().prNumber,
                        props.repositories?.find((r) => r.id === pr().repoId)?.provider ??
                          (detail()?.targetRepo?.id === pr().repoId
                            ? (detail()?.targetRepo?.provider ?? null)
                            : null),
                        pr().prUrl
                      );
                    return (
                      <div class="flex flex-wrap items-center gap-2">
                        <Show
                          when={isSafeLinkUrl(pr().prUrl)}
                          fallback={
                            <span class={cx(PILL_NEUTRAL, "font-mono")}>
                              {prLabel()} (unsafe link suppressed)
                            </span>
                          }
                        >
                          <Button
                            size="sm"
                            render={(renderProps) => (
                              <a
                                {...renderProps}
                                href={pr().prUrl}
                                target="_blank"
                                rel="noopener noreferrer"
                              >
                                <ExternalLink class="size-3.5 shrink-0" aria-hidden="true" />
                                <span>Open {prLabel()} Diff</span>
                              </a>
                            )}
                          />
                        </Show>
                        <span class={cx(PILL_NEUTRAL, "font-mono")}>{pr().branchName}</span>
                        <span class={cx(PILL_NEUTRAL, "font-mono")}>
                          {pr().headSha.slice(0, 8)}
                        </span>
                        <span
                          class={cx(PILL_BASE, STATUS_PILL_CLASSES[ciStatusKey()])}
                          data-status={ciStatusKey()}
                        >
                          CI: {pr().ciStatus}
                        </span>
                      </div>
                    );
                  }}
                </Show>

                <Show when={inboxData.detailErrorsById[gate.workItemId]}>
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
                      <span>Failed to load ticket details: {err()}</span>
                    </div>
                  )}
                </Show>

                <Show when={packetEntry()?.error}>
                  {(err) => (
                    <div
                      class={cx(
                        "flex items-center gap-2 rounded-lg border px-3 py-2 text-xs font-medium",
                        BANNER_TONE_CLASSES.error
                      )}
                      data-tone="error"
                    >
                      <AlertCircle class="size-4 shrink-0" aria-hidden="true" />
                      <span>Failed to load R2 verification packet: {err()}</span>
                    </div>
                  )}
                </Show>

                <Show when={!packetEntry() && !inboxData.detailErrorsById[gate.workItemId]}>
                  <p class="m-0 text-xs text-text-muted">
                    No R2 verification packet attached to this gate.
                  </p>
                </Show>

                <Show when={packet()}>
                  {(p) => (
                    <>
                      <div class="text-sm text-text-primary">
                        <strong>Verification Packet Summary:</strong> {p().summary}
                        <Show when={p().diffSummary}>
                          {(diff) => <span class="text-xs text-text-muted"> ({diff()})</span>}
                        </Show>
                      </div>

                      <section
                        tabindex={0}
                        aria-labelledby={commandsCaptionId}
                        class="responsive-table-wrap overflow-x-auto rounded-lg border border-border-subtle"
                      >
                        <table data-responsive-table="true" class="w-full border-collapse text-left text-xs">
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
                    </>
                  )}
                </Show>

                <Show
                  when={(() => {
                    const d = detail();
                    return d && d.workItem.acceptanceCriteria.length > 0 ? d : null;
                  })()}
                >
                  {(d) => (
                    <section
                      tabindex={0}
                      aria-labelledby={criteriaCaptionId}
                      class="responsive-table-wrap overflow-x-auto rounded-lg border border-border-subtle"
                    >
                      <table data-responsive-table="true" class="w-full border-collapse text-left text-xs">
                        <caption
                          id={criteriaCaptionId}
                          class="border-b border-border-subtle bg-surface-muted/40 px-3 py-2 text-left text-xs font-semibold text-text-secondary"
                        >
                          Acceptance Criteria Verification ({d().workItem.acceptanceCriteria.length}
                          )
                        </caption>
                        <thead>
                          <tr class="border-b border-border-subtle bg-surface-muted/60 text-xs font-semibold text-text-secondary">
                            <th scope="col" class="px-3 py-2">
                              Acceptance Criterion
                            </th>
                            <th scope="col" class="px-3 py-2">
                              Status
                            </th>
                            <th scope="col" class="px-3 py-2">
                              Evidence
                            </th>
                          </tr>
                        </thead>
                        <tbody class="divide-y divide-border-subtle">
                          <For each={d().workItem.acceptanceCriteria}>
                            {(criterion) => {
                              const p = packet();
                              const status = !p
                                ? "blocked"
                                : allTestsPassed() && !hasBlockingFinding()
                                  ? "done"
                                  : "quarantined";
                              const label = !p
                                ? "Pending Packet"
                                : allTestsPassed() && !hasBlockingFinding()
                                  ? "Pass"
                                  : "Needs Review";
                              const evidence = !p
                                ? "No verification packet linked"
                                : hasBlockingFinding()
                                  ? "Open blocking review finding"
                                  : `${p.testsRun.filter((t) => t.passed).length}/${p.testsRun.length} test commands passed`;
                              return (
                                <tr>
                                  <th scope="row" class="px-3 py-2 font-medium text-text-primary">
                                    {criterion}
                                  </th>
                                  <td data-label="Status" class="px-3 py-2 whitespace-nowrap">
                                    <span
                                      class={cx(PILL_BASE, STATUS_PILL_CLASSES[status])}
                                      data-status={status}
                                    >
                                      {label}
                                    </span>
                                  </td>
                                  <td data-label="Evidence" class="px-3 py-2 text-text-secondary">{evidence}</td>
                                </tr>
                              );
                            }}
                          </For>
                        </tbody>
                      </table>
                    </section>
                  )}
                </Show>

                <Show
                  when={(() => {
                    const d = detail();
                    return d && d.reviewFindings.length > 0 ? d : null;
                  })()}
                >
                  {(d) => (
                    <div class="flex flex-col gap-2">
                      <strong class="text-xs font-semibold uppercase tracking-wider text-text-muted">
                        Review Findings ({d().reviewFindings.length})
                      </strong>
                      <ul class="m-0 flex list-none flex-col gap-2 p-0">
                        <For each={d().reviewFindings}>
                          {(finding) => (
                            <li class="flex flex-col gap-1.5 rounded-lg border border-border-subtle bg-canvas p-3 text-sm">
                              <div class="flex flex-wrap items-center gap-1.5">
                                <span class={cx(PILL_NEUTRAL, "font-mono")}>{finding.actorId}</span>
                                <span class={PILL_NEUTRAL}>{finding.verdict}</span>
                                <span class={PILL_NEUTRAL}>{finding.severity}</span>
                                <Show when={finding.filePath}>
                                  <span class={cx(PILL_BOUNDARY, "font-mono")}>
                                    {finding.filePath}
                                    {finding.lineNumber !== null ? `:${finding.lineNumber}` : ""}
                                  </span>
                                </Show>
                              </div>
                              <div class="text-text-primary">{finding.body}</div>
                            </li>
                          )}
                        </For>
                      </ul>
                    </div>
                  )}
                </Show>

                <div class="flex flex-col gap-2">
                  <strong class="text-xs font-semibold uppercase tracking-wider text-text-muted">
                    Latest Reviewer Verdicts
                  </strong>
                  <Show
                    when={(props.inbox.verdictsByWorkItemId[gate.workItemId] ?? []).length > 0}
                    fallback={
                      <p class="m-0 text-xs text-text-muted">No reviewer verdicts recorded yet</p>
                    }
                  >
                    <VerdictSummaryPills
                      verdicts={props.inbox.verdictsByWorkItemId[gate.workItemId] ?? []}
                      mode="detailed"
                    />
                  </Show>
                </div>

                <Show when={canApproveGates()}>
                  <div class="flex flex-wrap items-end gap-3 border-t border-border-subtle pt-3">
                    <Field class="min-w-0 w-full sm:min-w-64 sm:flex-1">
                      <FieldLabel>Decision Note</FieldLabel>
                      <TextInput
                        type="text"
                        value={drafts.notesByGateId[gate.id] ?? ""}
                        onValueChange={(next) =>
                          setDrafts((draft) => {
                            draft.notesByGateId[gate.id] = next;
                          })
                        }
                        placeholder="Optional approval or change-request rationale"
                      />
                    </Field>
                    <div class="flex w-full items-center gap-2 sm:w-auto">
                      <Button
                        variant="approve"
                        class="flex-1 sm:flex-none"
                        disabled={inboxData.busyId === gate.id}
                        onClick={() => handleGateDecision(gate.id, gate.itemKey, "approved")}
                      >
                        <CheckCircle2 class="size-4 shrink-0" aria-hidden="true" />
                        <span>Approve Gate</span>
                      </Button>
                      <Button
                        variant="danger"
                        class="flex-1 sm:flex-none"
                        disabled={inboxData.busyId === gate.id}
                        onClick={() => handleGateDecision(gate.id, gate.itemKey, "rejected")}
                      >
                        Request Changes
                      </Button>
                    </div>
                  </div>
                </Show>
              </article>
            );
          }}
        </For>

        <For each={props.inbox.quarantinedItems}>
          {(item) => {
            const detail = () => inboxData.detailsById[item.id];
            const defaultTurns = String(
              Math.max(item.budget.maxAgentTurns * 2, item.turnsUsed + 40)
            );
            const defaultCost = Math.max(item.budget.maxCostUsd * 2, item.costUsdUsed + 3).toFixed(
              2
            );
            const override = () =>
              drafts.overridesByItemId[item.id] ?? {
                turns: defaultTurns,
                cost: defaultCost,
              };

            return (
              <article
                class="flex flex-col gap-4 rounded-xl border border-border-subtle border-l-4 border-l-status-quarantine-fg bg-surface p-4 shadow-2xs sm:p-5"
                data-kind="quarantine"
                aria-labelledby={`quarantine-title-${item.id}`}
              >
                <div class="flex flex-wrap items-start justify-between gap-3">
                  <div class="flex min-w-0 flex-col gap-1.5">
                    <div class="flex flex-wrap items-center gap-1.5">
                      <span class={cx(PILL_NEUTRAL, "font-mono")}>{item.itemKey}</span>
                      <PriorityBadge priority={item.priority} />
                      <StatusBadge status="quarantined" />
                      <span class={PILL_NEUTRAL}>{item.type}</span>
                    </div>
                    <h2
                      id={`quarantine-title-${item.id}`}
                      class="m-0 text-base font-semibold tracking-tight text-text-primary"
                    >
                      {item.title}
                    </h2>
                  </div>
                  <Button size="sm" onClick={() => props.onSelectWorkItem(item.id)}>
                    Inspect Full Context
                  </Button>
                </div>

                <div class="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
                  <BudgetMeter
                    label="Attempts"
                    used={item.attemptsUsed}
                    max={item.budget.maxAttempts}
                    formatValue={(v) => String(v)}
                  />
                  <BudgetMeter
                    label="Fix Rounds"
                    used={item.fixRoundsUsed}
                    max={item.budget.maxFixRounds}
                    formatValue={(v) => String(v)}
                  />
                  <BudgetMeter
                    label="Agent Turns"
                    used={item.turnsUsed}
                    max={item.budget.maxAgentTurns}
                    formatValue={(v) => String(v)}
                  />
                  <BudgetMeter
                    label="Spend USD"
                    used={item.costUsdUsed}
                    max={item.budget.maxCostUsd}
                    formatValue={(v) => `$${v.toFixed(2)}`}
                  />
                </div>

                <Show when={inboxData.detailErrorsById[item.id]}>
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
                      <span>Failed to load ticket details: {err()}</span>
                    </div>
                  )}
                </Show>

                <Show
                  when={(() => {
                    const d = detail();
                    return d && d.checkpoints.length > 0 ? d : null;
                  })()}
                >
                  {(d) => (
                    <div class="flex flex-col gap-2">
                      <strong class="text-xs font-semibold uppercase tracking-wider text-text-muted">
                        Checkpoint Runaway History ({d().checkpoints.length})
                      </strong>
                      <ol class="m-0 flex list-none flex-col gap-2 p-0">
                        <For each={d().checkpoints}>
                          {(cp) => (
                            <li class="flex flex-col gap-1.5 rounded-lg border border-border-subtle bg-canvas p-3 text-sm">
                              <div class="flex flex-wrap items-center gap-1.5">
                                <span class={cx(PILL_NEUTRAL, "font-mono")}>{cp.actorId}</span>
                                <span class={cx(PILL_BOUNDARY, "font-mono tabular-nums")}>
                                  +{cp.turnsUsedDelta} turns · +${cp.costUsdDelta.toFixed(2)}
                                </span>
                                <Show when={cp.gitBranch}>
                                  <span class={cx(PILL_NEUTRAL, "font-mono")}>{cp.gitBranch}</span>
                                </Show>
                              </div>
                              <strong class="text-text-primary">{cp.summary}</strong>
                              <div class="text-xs text-text-muted">Next: {cp.nextStep}</div>
                            </li>
                          )}
                        </For>
                      </ol>
                    </div>
                  )}
                </Show>

                <div class="flex flex-col gap-2">
                  <strong class="text-xs font-semibold uppercase tracking-wider text-text-muted">
                    Latest Reviewer Verdicts
                  </strong>
                  <Show
                    when={(props.inbox.verdictsByWorkItemId[item.id] ?? []).length > 0}
                    fallback={
                      <p class="m-0 text-xs text-text-muted">No reviewer verdicts recorded yet</p>
                    }
                  >
                    <VerdictSummaryPills
                      verdicts={props.inbox.verdictsByWorkItemId[item.id] ?? []}
                      mode="detailed"
                    />
                  </Show>
                </div>

                <Show when={canApproveGates()}>
                  <div class="flex flex-wrap items-end gap-3 border-t border-border-subtle pt-3">
                    <div class="grid w-full grid-cols-2 gap-2.5 sm:flex sm:flex-1 sm:gap-3">
                      <Field class="min-w-0 sm:min-w-44 sm:flex-1">
                        <FieldLabel>New Max Agent Turns</FieldLabel>
                        <TextInput
                          type="number"
                          min={1}
                          max={10000}
                          value={override().turns}
                          onValueChange={(next) =>
                            setDrafts((draft) => {
                              draft.overridesByItemId[item.id] = {
                                turns: next,
                                cost: override().cost,
                              };
                            })
                          }
                        />
                      </Field>
                      <Field class="min-w-0 sm:min-w-44 sm:flex-1">
                        <FieldLabel>New Max Cost USD</FieldLabel>
                        <TextInput
                          type="number"
                          min={0.1}
                          step={0.5}
                          value={override().cost}
                          onValueChange={(next) =>
                            setDrafts((draft) => {
                              draft.overridesByItemId[item.id] = {
                                turns: override().turns,
                                cost: next,
                              };
                            })
                          }
                        />
                      </Field>
                    </div>
                    <Button
                      variant="primary"
                      class="w-full sm:w-auto"
                      disabled={inboxData.busyId === item.id}
                      onClick={() => handleResetQuarantine(item.id, item.itemKey)}
                    >
                      Reset Quarantine Budget
                    </Button>
                  </div>
                </Show>
              </article>
            );
          }}
        </For>
      </div>
    </section>
  );
}
