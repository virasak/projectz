import { createEffect, createMemo, createSignal, createUniqueId, For, Show } from "solid-js";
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
import { BudgetMeter, PriorityBadge, StatusBadge } from "../components/StatusBadge";
import { Button } from "../components/ui/Button";
import { Field, FieldLabel, TextInput } from "../components/ui/Field";
import { toast } from "../components/ui/Toast";

interface InboxViewProps {
  inbox: ProjectInbox;
  repositories?: readonly ProjectRepositoryRecord[];
  refreshNonce: number;
  onSelectWorkItem: (id: string) => void;
  onMutated: (message: string) => Promise<void> | void;
}

interface PacketEntry {
  key: string;
  packet: VerificationPacket | null;
  error: string | null;
}

export function InboxView(props: InboxViewProps) {
  const headingId = createUniqueId();
  const [detailsById, setDetailsById] = createSignal<Record<string, WorkItemDetail>>({});
  const [packetsById, setPacketsById] = createSignal<Record<string, PacketEntry>>({});
  const [loading, setLoading] = createSignal(false);
  const [notesByGateId, setNotesByGateId] = createSignal<Record<string, string>>({});
  const [overridesByItemId, setOverridesByItemId] = createSignal<
    Record<string, { turns: string; cost: string }>
  >({});
  const [busyId, setBusyId] = createSignal<string | null>(null);
  const [actionError, setActionError] = createSignal<string | null>(null);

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

  createEffect(
    () => [props.refreshNonce, uniqueItemIds()] as const,
    ([nonce, ids]) => {
      if (nonce < 0 || ids.length === 0) {
        setDetailsById({});
        setPacketsById({});
        return;
      }

      let cancelled = false;
      setLoading(true);

      Promise.all(
        ids.map(async (id) => {
          const detail = await fetchWorkItemDetail(id);
          const packetKey =
            detail.pullRequests.find((pr) => pr.verificationR2Key)?.verificationR2Key ??
            detail.artifactUris.find((u) => u.r2Key.includes("verification-"))?.r2Key ??
            null;

          let packetEntry: PacketEntry | null = null;
          if (packetKey) {
            try {
              const packet = await fetchVerificationPacket(packetKey);
              packetEntry = { key: packetKey, packet, error: null };
            } catch (err: unknown) {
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
          if (cancelled) {
            return;
          }
          const nextDetails: Record<string, WorkItemDetail> = {};
          const nextPackets: Record<string, PacketEntry> = {};
          for (const res of results) {
            nextDetails[res.id] = res.detail;
            if (res.packetEntry) {
              nextPackets[res.id] = res.packetEntry;
            }
          }
          setDetailsById(nextDetails);
          setPacketsById(nextPackets);
        })
        .catch((err: unknown) => {
          if (!cancelled) {
            setActionError(
              err instanceof Error ? err.message : "Failed to load inbox verification packets"
            );
          }
        })
        .finally(() => {
          if (!cancelled) {
            setLoading(false);
          }
        });

      return () => {
        cancelled = true;
      };
    }
  );

  const handleGateDecision = async (
    gateId: string,
    itemKey: string,
    decision: "approved" | "rejected"
  ) => {
    setBusyId(gateId);
    setActionError(null);
    try {
      const note = notesByGateId()[gateId];
      await decideApprovalGate(gateId, decision, note);
      await props.onMutated(
        decision === "approved"
          ? `Approved gate for ${itemKey}`
          : `Requested changes for ${itemKey}`
      );
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : "Failed to decide gate";
      setActionError(message);
      toast.error("Gate decision failed", { description: message });
    } finally {
      setBusyId(null);
    }
  };

  const handleResetQuarantine = async (workItemId: string, itemKey: string) => {
    const item = props.inbox.quarantinedItems.find((entry) => entry.id === workItemId);
    const override = overridesByItemId()[workItemId];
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

    setBusyId(workItemId);
    setActionError(null);
    try {
      await resetQuarantine(workItemId, budgetOverride);
      await props.onMutated(`Reset quarantine budget and requeued ${itemKey}`);
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : "Failed to reset quarantine";
      setActionError(message);
      toast.error("Failed to reset quarantine", { description: message });
    } finally {
      setBusyId(null);
    }
  };

  const totalCount = () => props.inbox.pendingGates.length + props.inbox.quarantinedItems.length;

  return (
    <section aria-labelledby={headingId}>
      <div class="page-header">
        <div>
          <h1 id={headingId}>Human Review &amp; Approval Inbox</h1>
          <p class="page-subtitle">
            {props.inbox.pendingGates.length} pending approval gate(s) ·{" "}
            {props.inbox.quarantinedItems.length} quarantined item(s)
          </p>
        </div>
      </div>

      <Show when={actionError()}>
        {(err) => (
          <div class="status-banner" data-tone="error" role="alert">
            <span>{err()}</span>
          </div>
        )}
      </Show>

      <Show when={totalCount() === 0}>
        <div class="empty-state">
          <h2>Inbox Clear</h2>
          <p>
            No work items are currently awaiting human approval or quarantined for budget breaches.
          </p>
        </div>
      </Show>

      <Show when={loading() && Object.keys(detailsById()).length === 0}>
        <p>Loading verification packets and review findings…</p>
      </Show>

      <div class="inbox-grid">
        <For each={props.inbox.pendingGates}>
          {(gate) => {
            const detail = () => detailsById()[gate.workItemId];
            const packetEntry = () => packetsById()[gate.workItemId];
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
                class="inbox-card"
                data-kind="approval"
                aria-labelledby={`gate-title-${gate.id}`}
              >
                <div class="inbox-card-header">
                  <div>
                    <div class="inbox-meta">
                      <span class="pill pill-neutral mono">{gate.itemKey}</span>
                      <Show when={detail()}>
                        {(d) => <PriorityBadge priority={d().workItem.priority} />}
                      </Show>
                      <StatusBadge status="awaiting_human_approval" />
                      <span class="pill pill-boundary">{gate.gateType}</span>
                      <span class="pill pill-neutral mono">
                        Blast radius: {uniqueFiles().length} file(s) · {boundaryMatches().length}{" "}
                        trust-boundary
                      </span>
                    </div>
                    <h2 id={`gate-title-${gate.id}`}>{gate.workItemTitle}</h2>
                  </div>
                  <Button size="sm" onClick={() => props.onSelectWorkItem(gate.workItemId)}>
                    Inspect Full Context
                  </Button>
                </div>

                <div>
                  <strong>Gate Reason:</strong> {gate.reason}{" "}
                  <span class="field-hint">(Requested by {gate.requestedBy})</span>
                </div>

                <Show when={boundaryMatches().length > 0}>
                  <div>
                    <div class="field-hint">Trust-Boundary Matched Files</div>
                    <ul class="inline-list">
                      <For each={boundaryMatches()}>
                        {(file) => (
                          <li>
                            <span class="pill pill-boundary mono">{file}</span>
                          </li>
                        )}
                      </For>
                    </ul>
                  </div>
                </Show>

                <Show when={primaryPr()}>
                  {(pr) => (
                    <div class="inbox-meta">
                      <Button
                        size="sm"
                        render={(renderProps) => (
                          <a
                            {...renderProps}
                            href={pr().prUrl}
                            target="_blank"
                            rel="noopener noreferrer"
                          >
                            Open{" "}
                            {formatPrLabel(
                              pr().prNumber,
                              props.repositories?.find((r) => r.id === pr().repoId)?.provider ??
                                (detail()?.targetRepo?.id === pr().repoId
                                  ? (detail()?.targetRepo?.provider ?? null)
                                  : null),
                              pr().prUrl
                            )}{" "}
                            Diff
                          </a>
                        )}
                      />
                      <span class="pill pill-neutral mono">{pr().branchName}</span>
                      <span class="pill pill-neutral mono">{pr().headSha.slice(0, 8)}</span>
                      <span
                        class="pill pill-status"
                        data-status={
                          pr().ciStatus === "success"
                            ? "done"
                            : pr().ciStatus === "failure"
                              ? "quarantined"
                              : "in_progress"
                        }
                      >
                        CI: {pr().ciStatus}
                      </span>
                    </div>
                  )}
                </Show>

                <Show when={packetEntry()?.error}>
                  {(err) => (
                    <div class="status-banner" data-tone="error">
                      <span>Failed to load R2 verification packet: {err()}</span>
                    </div>
                  )}
                </Show>

                <Show when={!packetEntry()}>
                  <p class="field-hint">No R2 verification packet attached to this gate.</p>
                </Show>

                <Show when={packet()}>
                  {(p) => (
                    <>
                      <div>
                        <strong>Verification Packet Summary:</strong> {p().summary}
                        <Show when={p().diffSummary}>
                          {(diff) => <span class="field-hint"> ({diff()})</span>}
                        </Show>
                      </div>

                      <section
                        tabindex={0}
                        aria-labelledby={commandsCaptionId}
                        class="table-wrapper"
                      >
                        <table class="commands-table">
                          <caption id={commandsCaptionId}>
                            Commands Executed ({p().testsRun.length})
                          </caption>
                          <thead>
                            <tr>
                              <th scope="col">Command</th>
                              <th scope="col">Exit Code</th>
                              <th scope="col">Summary</th>
                            </tr>
                          </thead>
                          <tbody>
                            <For each={p().testsRun}>
                              {(run) => {
                                const exitCode = run.exitCode ?? (run.passed ? 0 : 1);
                                return (
                                  <tr>
                                    <th scope="row" class="mono">
                                      {run.command}
                                    </th>
                                    <td>
                                      <span
                                        class="pill pill-status mono"
                                        data-status={run.passed ? "done" : "quarantined"}
                                      >
                                        {run.passed ? "PASS" : "FAIL"} (exit {exitCode})
                                      </span>
                                    </td>
                                    <td>{run.outputSummary ?? "—"}</td>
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
                    <section tabindex={0} aria-labelledby={criteriaCaptionId} class="table-wrapper">
                      <table class="criteria-table">
                        <caption id={criteriaCaptionId}>
                          Acceptance Criteria Verification ({d().workItem.acceptanceCriteria.length}
                          )
                        </caption>
                        <thead>
                          <tr>
                            <th scope="col">Acceptance Criterion</th>
                            <th scope="col">Status</th>
                            <th scope="col">Evidence</th>
                          </tr>
                        </thead>
                        <tbody>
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
                                  <th scope="row">{criterion}</th>
                                  <td>
                                    <span class="pill pill-status" data-status={status}>
                                      {label}
                                    </span>
                                  </td>
                                  <td>{evidence}</td>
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
                    <div>
                      <strong>Review Findings ({d().reviewFindings.length})</strong>
                      <ul class="findings-list">
                        <For each={d().reviewFindings}>
                          {(finding) => (
                            <li class="finding-item">
                              <div class="inbox-meta">
                                <span class="pill pill-neutral mono">{finding.actorId}</span>
                                <span class="pill pill-neutral">{finding.verdict}</span>
                                <span class="pill pill-neutral">{finding.severity}</span>
                                <Show when={finding.filePath}>
                                  <span class="pill pill-boundary mono">
                                    {finding.filePath}
                                    {finding.lineNumber !== null ? `:${finding.lineNumber}` : ""}
                                  </span>
                                </Show>
                              </div>
                              <div>{finding.body}</div>
                            </li>
                          )}
                        </For>
                      </ul>
                    </div>
                  )}
                </Show>

                <div class="inbox-actions">
                  <Field class="field-stack" style={{ flex: "1 1 260px" }}>
                    <FieldLabel>Decision Note</FieldLabel>
                    <TextInput
                      type="text"
                      value={notesByGateId()[gate.id] ?? ""}
                      onValueChange={(next) =>
                        setNotesByGateId((prev) => ({
                          ...prev,
                          [gate.id]: next,
                        }))
                      }
                      placeholder="Optional approval or change-request rationale"
                    />
                  </Field>
                  <Button
                    variant="approve"
                    disabled={busyId() === gate.id}
                    onClick={() => handleGateDecision(gate.id, gate.itemKey, "approved")}
                  >
                    Approve Gate
                  </Button>
                  <Button
                    variant="danger"
                    disabled={busyId() === gate.id}
                    onClick={() => handleGateDecision(gate.id, gate.itemKey, "rejected")}
                  >
                    Request Changes
                  </Button>
                </div>
              </article>
            );
          }}
        </For>

        <For each={props.inbox.quarantinedItems}>
          {(item) => {
            const detail = () => detailsById()[item.id];
            const defaultTurns = String(
              Math.max(item.budget.maxAgentTurns * 2, item.turnsUsed + 40)
            );
            const defaultCost = Math.max(item.budget.maxCostUsd * 2, item.costUsdUsed + 3).toFixed(
              2
            );
            const override = () =>
              overridesByItemId()[item.id] ?? {
                turns: defaultTurns,
                cost: defaultCost,
              };

            return (
              <article
                class="inbox-card"
                data-kind="quarantine"
                aria-labelledby={`quarantine-title-${item.id}`}
              >
                <div class="inbox-card-header">
                  <div>
                    <div class="inbox-meta">
                      <span class="pill pill-neutral mono">{item.itemKey}</span>
                      <PriorityBadge priority={item.priority} />
                      <StatusBadge status="quarantined" />
                      <span class="pill pill-neutral">{item.type}</span>
                    </div>
                    <h2 id={`quarantine-title-${item.id}`}>{item.title}</h2>
                  </div>
                  <Button size="sm" onClick={() => props.onSelectWorkItem(item.id)}>
                    Inspect Full Context
                  </Button>
                </div>

                <div class="form-grid">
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

                <Show
                  when={(() => {
                    const d = detail();
                    return d && d.checkpoints.length > 0 ? d : null;
                  })()}
                >
                  {(d) => (
                    <div>
                      <strong>Checkpoint Runaway History ({d().checkpoints.length})</strong>
                      <ol class="checkpoint-list">
                        <For each={d().checkpoints}>
                          {(cp) => (
                            <li class="checkpoint-item">
                              <div class="inbox-meta">
                                <span class="pill pill-neutral mono">{cp.actorId}</span>
                                <span class="pill pill-boundary mono tabular">
                                  +{cp.turnsUsedDelta} turns · +${cp.costUsdDelta.toFixed(2)}
                                </span>
                                <Show when={cp.gitBranch}>
                                  <span class="pill pill-neutral mono">{cp.gitBranch}</span>
                                </Show>
                              </div>
                              <strong>{cp.summary}</strong>
                              <div class="field-hint">Next: {cp.nextStep}</div>
                            </li>
                          )}
                        </For>
                      </ol>
                    </div>
                  )}
                </Show>

                <div class="inbox-actions">
                  <Field class="field-stack">
                    <FieldLabel>New Max Agent Turns</FieldLabel>
                    <TextInput
                      type="number"
                      min={1}
                      max={10000}
                      value={override().turns}
                      onValueChange={(next) =>
                        setOverridesByItemId((prev) => ({
                          ...prev,
                          [item.id]: {
                            turns: next,
                            cost: override().cost,
                          },
                        }))
                      }
                    />
                  </Field>
                  <Field class="field-stack">
                    <FieldLabel>New Max Cost USD</FieldLabel>
                    <TextInput
                      type="number"
                      min={0.1}
                      step={0.5}
                      value={override().cost}
                      onValueChange={(next) =>
                        setOverridesByItemId((prev) => ({
                          ...prev,
                          [item.id]: {
                            turns: override().turns,
                            cost: next,
                          },
                        }))
                      }
                    />
                  </Field>
                  <Button
                    variant="primary"
                    disabled={busyId() === item.id}
                    onClick={() => handleResetQuarantine(item.id, item.itemKey)}
                  >
                    Reset Quarantine Budget
                  </Button>
                </div>
              </article>
            );
          }}
        </For>
      </div>
    </section>
  );
}
