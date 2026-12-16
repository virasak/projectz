import { AlertCircle, CheckCircle2, ExternalLink, Inbox } from "lucide-react";
import { useEffect, useId, useMemo, useState } from "react";
import {
  decideApprovalGate,
  fetchVerificationPacket,
  fetchWorkItemDetail,
  formatPrLabel,
  getTrustBoundaryMatches,
  resetQuarantine,
  type ProjectInbox,
  type ProjectRepositoryRecord,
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
  StatusBadge,
  STATUS_PILL_CLASSES,
} from "../components/StatusBadge";
import { Button } from "../components/ui/Button";
import { cx } from "../components/ui/classes";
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

export function InboxView({
  inbox,
  repositories,
  refreshNonce,
  onSelectWorkItem,
  onMutated,
}: InboxViewProps) {
  const headingId = useId();
  const [detailsById, setDetailsById] = useState<Record<string, WorkItemDetail>>({});
  const [packetsById, setPacketsById] = useState<Record<string, PacketEntry>>({});
  const [loading, setLoading] = useState(false);
  const [notesByGateId, setNotesByGateId] = useState<Record<string, string>>({});
  const [overridesByItemId, setOverridesByItemId] = useState<
    Record<string, { turns: string; cost: string }>
  >({});
  const [busyId, setBusyId] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const uniqueItemIds = useMemo(() => {
    const ids = new Set<string>();
    for (const gate of inbox.pendingGates) {
      ids.add(gate.workItemId);
    }
    for (const item of inbox.quarantinedItems) {
      ids.add(item.id);
    }
    return Array.from(ids);
  }, [inbox.pendingGates, inbox.quarantinedItems]);

  useEffect(() => {
    if (refreshNonce < 0 || uniqueItemIds.length === 0) {
      setDetailsById({});
      setPacketsById({});
      return;
    }

    let cancelled = false;
    setLoading(true);

    Promise.all(
      uniqueItemIds.map(async (id) => {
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
  }, [uniqueItemIds, refreshNonce]);

  const handleGateDecision = async (
    gateId: string,
    itemKey: string,
    decision: "approved" | "rejected"
  ) => {
    setBusyId(gateId);
    setActionError(null);
    try {
      const note = notesByGateId[gateId];
      await decideApprovalGate(gateId, decision, note);
      await onMutated(
        decision === "approved"
          ? `Approved gate for ${itemKey}`
          : `Requested changes for ${itemKey}`
      );
    } catch (err: unknown) {
      const message =
        err instanceof Error ? err.message : "Failed to decide gate";
      setActionError(message);
      toast.error("Gate decision failed", { description: message });
    } finally {
      setBusyId(null);
    }
  };

  const handleResetQuarantine = async (workItemId: string, itemKey: string) => {
    const item = inbox.quarantinedItems.find((entry) => entry.id === workItemId);
    const override = overridesByItemId[workItemId];
    const defaultTurns = item
      ? Math.max(item.budget.maxAgentTurns * 2, item.turnsUsed + 40)
      : 100;
    const defaultCost = item
      ? Math.max(item.budget.maxCostUsd * 2, item.costUsdUsed + 3)
      : 10;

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
      await onMutated(`Reset quarantine budget and requeued ${itemKey}`);
    } catch (err: unknown) {
      const message =
        err instanceof Error ? err.message : "Failed to reset quarantine";
      setActionError(message);
      toast.error("Failed to reset quarantine", { description: message });
    } finally {
      setBusyId(null);
    }
  };

  const totalCount = inbox.pendingGates.length + inbox.quarantinedItems.length;

  return (
    <section aria-labelledby={headingId} className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1
            id={headingId}
            className="m-0 text-xl font-semibold tracking-tight text-text-primary"
          >
            Human Review &amp; Approval Inbox
          </h1>
          <p className="mt-0.5 mb-0 text-xs text-text-secondary">
            <span className="tabular-nums">{inbox.pendingGates.length}</span> pending approval
            gate(s) · <span className="tabular-nums">{inbox.quarantinedItems.length}</span>{" "}
            quarantined item(s)
          </p>
        </div>
      </div>

      {actionError ? (
        <div
          className={cx(
            "flex items-center gap-2 rounded-lg border px-3.5 py-2.5 text-sm font-medium",
            BANNER_TONE_CLASSES.error
          )}
          data-tone="error"
          role="alert"
        >
          <AlertCircle className="size-4 shrink-0" aria-hidden="true" />
          <span>{actionError}</span>
        </div>
      ) : null}

      {totalCount === 0 ? (
        <div className="flex flex-col items-start gap-2 rounded-xl border border-border-subtle bg-surface p-6">
          <div className="inline-flex size-9 items-center justify-center rounded-lg bg-surface-muted text-text-secondary">
            <Inbox className="size-4" aria-hidden="true" />
          </div>
          <h2 className="m-0 text-base font-semibold text-text-primary">Inbox Clear</h2>
          <p className="m-0 text-sm text-text-secondary">
            No work items are currently awaiting human approval or quarantined for budget
            breaches.
          </p>
        </div>
      ) : null}

      {loading && Object.keys(detailsById).length === 0 ? (
        <p className="m-0 text-sm text-text-secondary">
          Loading verification packets and review findings…
        </p>
      ) : null}

      <div className="flex flex-col gap-4">
        {inbox.pendingGates.map((gate) => {
          const detail = detailsById[gate.workItemId];
          const packetEntry = packetsById[gate.workItemId];
          const packet = packetEntry?.packet ?? null;
          const globs = inbox.trustBoundaryGlobs ?? detail?.project.trustBoundaryGlobs ?? [];
          const filesChanged =
            packet?.filesChanged ??
            detail?.checkpoints.flatMap((cp) => cp.filesTouched) ??
            [];
          const uniqueFiles = Array.from(new Set(filesChanged));
          const boundaryMatches = getTrustBoundaryMatches(uniqueFiles, globs);
          const primaryPr = detail?.pullRequests[0] ?? null;
          const criteriaCaptionId = `criteria-caption-${gate.id}`;
          const commandsCaptionId = `commands-caption-${gate.id}`;

          const allTestsPassed =
            packet !== null &&
            packet.testsRun.length > 0 &&
            packet.testsRun.every((test) => test.passed);
          const hasBlockingFinding =
            detail?.reviewFindings.some(
              (f) =>
                !f.isResolved &&
                (f.verdict === "changes_requested" ||
                  f.severity === "error" ||
                  f.severity === "critical")
            ) ?? false;
          const primaryPrCiStatus =
            primaryPr?.ciStatus === "success"
              ? "done"
              : primaryPr?.ciStatus === "failure"
                ? "quarantined"
                : "in_progress";

          return (
            <article
              key={gate.id}
              className="flex flex-col gap-4 rounded-xl border border-border-subtle border-l-4 border-l-status-approval-fg bg-surface p-5 shadow-2xs"
              data-kind="approval"
              aria-labelledby={`gate-title-${gate.id}`}
            >
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div className="flex min-w-0 flex-col gap-1.5">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className={cx(PILL_NEUTRAL, "font-mono")}>{gate.itemKey}</span>
                    {detail ? (
                      <PriorityBadge priority={detail.workItem.priority} />
                    ) : null}
                    <StatusBadge status="awaiting_human_approval" />
                    <span className={PILL_BOUNDARY}>{gate.gateType}</span>
                    <span className={cx(PILL_NEUTRAL, "font-mono tabular-nums")}>
                      Blast radius: {uniqueFiles.length} file(s) · {boundaryMatches.length}{" "}
                      trust-boundary
                    </span>
                  </div>
                  <h2
                    id={`gate-title-${gate.id}`}
                    className="m-0 text-base font-semibold tracking-tight text-text-primary"
                  >
                    {gate.workItemTitle}
                  </h2>
                </div>
                <Button
                  size="sm"
                  onClick={() => onSelectWorkItem(gate.workItemId)}
                >
                  Inspect Full Context
                </Button>
              </div>

              <div className="text-sm text-text-primary">
                <strong>Gate Reason:</strong> {gate.reason}{" "}
                <span className="text-xs text-text-muted">(Requested by {gate.requestedBy})</span>
              </div>

              {boundaryMatches.length > 0 ? (
                <div className="flex flex-col gap-1.5">
                  <div className="text-xs font-medium text-text-muted">
                    Trust-Boundary Matched Files
                  </div>
                  <ul className="m-0 flex list-none flex-wrap gap-1.5 p-0">
                    {boundaryMatches.map((file) => (
                      <li key={file}>
                        <span className={cx(PILL_BOUNDARY, "font-mono")}>{file}</span>
                      </li>
                    ))}
                  </ul>
                </div>
              ) : null}

              {primaryPr ? (
                <div className="flex flex-wrap items-center gap-2">
                  <Button
                    size="sm"
                    render={
                      <a
                        href={primaryPr.prUrl}
                        target="_blank"
                        rel="noopener noreferrer"
                      />
                    }
                  >
                    <ExternalLink className="size-3.5 shrink-0" aria-hidden="true" />
                    <span>
                      Open{" "}
                      {formatPrLabel(
                        primaryPr.prNumber,
                        repositories?.find((r) => r.id === primaryPr.repoId)?.provider ??
                          (detail?.targetRepo?.id === primaryPr.repoId
                            ? detail.targetRepo.provider
                            : null),
                        primaryPr.prUrl
                      )}{" "}
                      Diff
                    </span>
                  </Button>
                  <span className={cx(PILL_NEUTRAL, "font-mono")}>{primaryPr.branchName}</span>
                  <span className={cx(PILL_NEUTRAL, "font-mono")}>
                    {primaryPr.headSha.slice(0, 8)}
                  </span>
                  <span
                    className={cx(PILL_BASE, STATUS_PILL_CLASSES[primaryPrCiStatus])}
                    data-status={primaryPrCiStatus}
                  >
                    CI: {primaryPr.ciStatus}
                  </span>
                </div>
              ) : null}

              {packetEntry?.error ? (
                <div
                  className={cx(
                    "flex items-center gap-2 rounded-lg border px-3 py-2 text-xs font-medium",
                    BANNER_TONE_CLASSES.error
                  )}
                  data-tone="error"
                >
                  <AlertCircle className="size-4 shrink-0" aria-hidden="true" />
                  <span>Failed to load R2 verification packet: {packetEntry.error}</span>
                </div>
              ) : null}

              {!packetEntry ? (
                <p className="m-0 text-xs text-text-muted">
                  No R2 verification packet attached to this gate.
                </p>
              ) : null}

              {packet ? (
                <>
                  <div className="text-sm text-text-primary">
                    <strong>Verification Packet Summary:</strong> {packet.summary}
                    {packet.diffSummary ? (
                      <span className="text-xs text-text-muted"> ({packet.diffSummary})</span>
                    ) : null}
                  </div>

                  <section
                    tabIndex={0}
                    aria-labelledby={commandsCaptionId}
                    className="overflow-x-auto rounded-lg border border-border-subtle"
                  >
                    <table className="w-full border-collapse text-left text-xs">
                      <caption
                        id={commandsCaptionId}
                        className="border-b border-border-subtle bg-surface-muted/40 px-3 py-2 text-left text-xs font-semibold text-text-secondary"
                      >
                        Commands Executed ({packet.testsRun.length})
                      </caption>
                      <thead>
                        <tr className="border-b border-border-subtle bg-surface-muted/60 text-xs font-semibold text-text-secondary">
                          <th scope="col" className="px-3 py-2">
                            Command
                          </th>
                          <th scope="col" className="px-3 py-2">
                            Exit Code
                          </th>
                          <th scope="col" className="px-3 py-2">
                            Summary
                          </th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-border-subtle">
                        {packet.testsRun.map((run, idx) => {
                          const exitCode = run.exitCode ?? (run.passed ? 0 : 1);
                          const statusKey = run.passed ? "done" : "quarantined";
                          return (
                            <tr key={`${idx}-${run.command}`}>
                              <th scope="row" className="px-3 py-2 font-mono font-medium text-text-primary">
                                {run.command}
                              </th>
                              <td className="px-3 py-2 whitespace-nowrap">
                                <span
                                  className={cx(
                                    PILL_BASE,
                                    STATUS_PILL_CLASSES[statusKey],
                                    "font-mono tabular-nums"
                                  )}
                                  data-status={statusKey}
                                >
                                  {run.passed ? "PASS" : "FAIL"} (exit {exitCode})
                                </span>
                              </td>
                              <td className="px-3 py-2 text-text-secondary">
                                {run.outputSummary ?? "—"}
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </section>
                </>
              ) : null}

              {detail && detail.workItem.acceptanceCriteria.length > 0 ? (
                <section
                  tabIndex={0}
                  aria-labelledby={criteriaCaptionId}
                  className="overflow-x-auto rounded-lg border border-border-subtle"
                >
                  <table className="w-full border-collapse text-left text-xs">
                    <caption
                      id={criteriaCaptionId}
                      className="border-b border-border-subtle bg-surface-muted/40 px-3 py-2 text-left text-xs font-semibold text-text-secondary"
                    >
                      Acceptance Criteria Verification ({detail.workItem.acceptanceCriteria.length})
                    </caption>
                    <thead>
                      <tr className="border-b border-border-subtle bg-surface-muted/60 text-xs font-semibold text-text-secondary">
                        <th scope="col" className="px-3 py-2">
                          Acceptance Criterion
                        </th>
                        <th scope="col" className="px-3 py-2">
                          Status
                        </th>
                        <th scope="col" className="px-3 py-2">
                          Evidence
                        </th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-border-subtle">
                      {detail.workItem.acceptanceCriteria.map((criterion, idx) => {
                        const status = !packet
                          ? "blocked"
                          : allTestsPassed && !hasBlockingFinding
                            ? "done"
                            : "quarantined";
                        const label = !packet
                          ? "Pending Packet"
                          : allTestsPassed && !hasBlockingFinding
                            ? "Pass"
                            : "Needs Review";
                        const evidence = !packet
                          ? "No verification packet linked"
                          : hasBlockingFinding
                            ? "Open blocking review finding"
                            : `${packet.testsRun.filter((t) => t.passed).length}/${packet.testsRun.length} test commands passed`;
                        return (
                          <tr key={`${idx}-${criterion}`}>
                            <th scope="row" className="px-3 py-2 font-medium text-text-primary">
                              {criterion}
                            </th>
                            <td className="px-3 py-2 whitespace-nowrap">
                              <span
                                className={cx(PILL_BASE, STATUS_PILL_CLASSES[status])}
                                data-status={status}
                              >
                                {label}
                              </span>
                            </td>
                            <td className="px-3 py-2 text-text-secondary">{evidence}</td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </section>
              ) : null}

              {detail && detail.reviewFindings.length > 0 ? (
                <div className="flex flex-col gap-2">
                  <strong className="text-xs font-semibold uppercase tracking-wider text-text-muted">
                    Review Findings ({detail.reviewFindings.length})
                  </strong>
                  <ul className="m-0 flex list-none flex-col gap-2 p-0">
                    {detail.reviewFindings.map((finding) => (
                      <li
                        key={finding.id}
                        className="flex flex-col gap-1.5 rounded-lg border border-border-subtle bg-canvas p-3 text-sm"
                      >
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className={cx(PILL_NEUTRAL, "font-mono")}>{finding.actorId}</span>
                          <span className={PILL_NEUTRAL}>{finding.verdict}</span>
                          <span className={PILL_NEUTRAL}>{finding.severity}</span>
                          {finding.filePath ? (
                            <span className={cx(PILL_BOUNDARY, "font-mono")}>
                              {finding.filePath}
                              {finding.lineNumber !== null ? `:${finding.lineNumber}` : ""}
                            </span>
                          ) : null}
                        </div>
                        <div className="text-text-primary">{finding.body}</div>
                      </li>
                    ))}
                  </ul>
                </div>
              ) : null}

              <div className="flex flex-wrap items-end gap-3 border-t border-border-subtle pt-3">
                <Field className="min-w-64 flex-1">
                  <FieldLabel>Decision Note</FieldLabel>
                  <TextInput
                    type="text"
                    value={notesByGateId[gate.id] ?? ""}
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
                  disabled={busyId === gate.id}
                  onClick={() => handleGateDecision(gate.id, gate.itemKey, "approved")}
                >
                  <CheckCircle2 className="size-4 shrink-0" aria-hidden="true" />
                  <span>Approve Gate</span>
                </Button>
                <Button
                  variant="danger"
                  disabled={busyId === gate.id}
                  onClick={() => handleGateDecision(gate.id, gate.itemKey, "rejected")}
                >
                  Request Changes
                </Button>
              </div>
            </article>
          );
        })}

        {inbox.quarantinedItems.map((item) => {
          const detail = detailsById[item.id];
          const defaultTurns = String(
            Math.max(item.budget.maxAgentTurns * 2, item.turnsUsed + 40)
          );
          const defaultCost = Math.max(
            item.budget.maxCostUsd * 2,
            item.costUsdUsed + 3
          ).toFixed(2);
          const override = overridesByItemId[item.id] ?? {
            turns: defaultTurns,
            cost: defaultCost,
          };

          return (
            <article
              key={item.id}
              className="flex flex-col gap-4 rounded-xl border border-border-subtle border-l-4 border-l-status-quarantine-fg bg-surface p-5 shadow-2xs"
              data-kind="quarantine"
              aria-labelledby={`quarantine-title-${item.id}`}
            >
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div className="flex min-w-0 flex-col gap-1.5">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className={cx(PILL_NEUTRAL, "font-mono")}>{item.itemKey}</span>
                    <PriorityBadge priority={item.priority} />
                    <StatusBadge status="quarantined" />
                    <span className={PILL_NEUTRAL}>{item.type}</span>
                  </div>
                  <h2
                    id={`quarantine-title-${item.id}`}
                    className="m-0 text-base font-semibold tracking-tight text-text-primary"
                  >
                    {item.title}
                  </h2>
                </div>
                <Button
                  size="sm"
                  onClick={() => onSelectWorkItem(item.id)}
                >
                  Inspect Full Context
                </Button>
              </div>

              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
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

              {detail && detail.checkpoints.length > 0 ? (
                <div className="flex flex-col gap-2">
                  <strong className="text-xs font-semibold uppercase tracking-wider text-text-muted">
                    Checkpoint Runaway History ({detail.checkpoints.length})
                  </strong>
                  <ol className="m-0 flex list-none flex-col gap-2 p-0">
                    {detail.checkpoints.map((cp) => (
                      <li
                        key={cp.id}
                        className="flex flex-col gap-1.5 rounded-lg border border-border-subtle bg-canvas p-3 text-sm"
                      >
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className={cx(PILL_NEUTRAL, "font-mono")}>{cp.actorId}</span>
                          <span className={cx(PILL_BOUNDARY, "font-mono tabular-nums")}>
                            +{cp.turnsUsedDelta} turns · +${cp.costUsdDelta.toFixed(2)}
                          </span>
                          {cp.gitBranch ? (
                            <span className={cx(PILL_NEUTRAL, "font-mono")}>{cp.gitBranch}</span>
                          ) : null}
                        </div>
                        <strong className="text-text-primary">{cp.summary}</strong>
                        <div className="text-xs text-text-muted">Next: {cp.nextStep}</div>
                      </li>
                    ))}
                  </ol>
                </div>
              ) : null}

              <div className="flex flex-wrap items-end gap-3 border-t border-border-subtle pt-3">
                <Field className="min-w-44 flex-1">
                  <FieldLabel>New Max Agent Turns</FieldLabel>
                  <TextInput
                    type="number"
                    min={1}
                    max={10000}
                    value={override.turns}
                    onValueChange={(next) =>
                      setOverridesByItemId((prev) => ({
                        ...prev,
                        [item.id]: {
                          turns: next,
                          cost: override.cost,
                        },
                      }))
                    }
                  />
                </Field>
                <Field className="min-w-44 flex-1">
                  <FieldLabel>New Max Cost USD</FieldLabel>
                  <TextInput
                    type="number"
                    min={0.1}
                    step={0.5}
                    value={override.cost}
                    onValueChange={(next) =>
                      setOverridesByItemId((prev) => ({
                        ...prev,
                        [item.id]: {
                          turns: override.turns,
                          cost: next,
                        },
                      }))
                    }
                  />
                </Field>
                <Button
                  variant="primary"
                  disabled={busyId === item.id}
                  onClick={() => handleResetQuarantine(item.id, item.itemKey)}
                >
                  Reset Quarantine Budget
                </Button>
              </div>
            </article>
          );
        })}
      </div>
    </section>
  );
}
