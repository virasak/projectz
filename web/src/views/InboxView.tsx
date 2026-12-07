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
    if (uniqueItemIds.length === 0) {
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
    <section aria-labelledby={headingId}>
      <div className="page-header">
        <div>
          <h1 id={headingId}>Human Review &amp; Approval Inbox</h1>
          <p className="page-subtitle">
            {inbox.pendingGates.length} pending approval gate(s) ·{" "}
            {inbox.quarantinedItems.length} quarantined item(s)
          </p>
        </div>
      </div>

      {actionError ? (
        <div className="status-banner" data-tone="error" role="alert">
          <span>{actionError}</span>
        </div>
      ) : null}

      {totalCount === 0 ? (
        <div className="empty-state">
          <h2>Inbox Clear</h2>
          <p>
            No work items are currently awaiting human approval or quarantined for budget
            breaches.
          </p>
        </div>
      ) : null}

      {loading && Object.keys(detailsById).length === 0 ? (
        <p>Loading verification packets and review findings…</p>
      ) : null}

      <div className="inbox-grid">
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

          return (
            <article
              key={gate.id}
              className="inbox-card"
              data-kind="approval"
              aria-labelledby={`gate-title-${gate.id}`}
            >
              <div className="inbox-card-header">
                <div>
                  <div className="inbox-meta">
                    <span className="pill pill-neutral mono">{gate.itemKey}</span>
                    {detail ? (
                      <PriorityBadge priority={detail.workItem.priority} />
                    ) : null}
                    <StatusBadge status="awaiting_human_approval" />
                    <span className="pill pill-boundary">{gate.gateType}</span>
                    <span className="pill pill-neutral mono">
                      Blast radius: {uniqueFiles.length} file(s) · {boundaryMatches.length}{" "}
                      trust-boundary
                    </span>
                  </div>
                  <h2 id={`gate-title-${gate.id}`}>{gate.workItemTitle}</h2>
                </div>
                <Button
                  size="sm"
                  onClick={() => onSelectWorkItem(gate.workItemId)}
                >
                  Inspect Full Context
                </Button>
              </div>

              <div>
                <strong>Gate Reason:</strong> {gate.reason}{" "}
                <span className="field-hint">(Requested by {gate.requestedBy})</span>
              </div>

              {boundaryMatches.length > 0 ? (
                <div>
                  <div className="field-hint">Trust-Boundary Matched Files</div>
                  <ul className="inline-list">
                    {boundaryMatches.map((file) => (
                      <li key={file}>
                        <span className="pill pill-boundary mono">{file}</span>
                      </li>
                    ))}
                  </ul>
                </div>
              ) : null}

              {primaryPr ? (
                <div className="inbox-meta">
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
                  </Button>
                  <span className="pill pill-neutral mono">{primaryPr.branchName}</span>
                  <span className="pill pill-neutral mono">
                    {primaryPr.headSha.slice(0, 8)}
                  </span>
                  <span
                    className="pill pill-status"
                    data-status={
                      primaryPr.ciStatus === "success"
                        ? "done"
                        : primaryPr.ciStatus === "failure"
                          ? "quarantined"
                          : "in_progress"
                    }
                  >
                    CI: {primaryPr.ciStatus}
                  </span>
                </div>
              ) : null}

              {packetEntry?.error ? (
                <div className="status-banner" data-tone="error">
                  <span>Failed to load R2 verification packet: {packetEntry.error}</span>
                </div>
              ) : null}

              {!packetEntry ? (
                <p className="field-hint">No R2 verification packet attached to this gate.</p>
              ) : null}

              {packet ? (
                <>
                  <div>
                    <strong>Verification Packet Summary:</strong> {packet.summary}
                    {packet.diffSummary ? (
                      <span className="field-hint"> ({packet.diffSummary})</span>
                    ) : null}
                  </div>

                  <div
                    tabIndex={0}
                    role="region"
                    aria-labelledby={commandsCaptionId}
                    className="table-wrapper"
                  >
                    <table className="commands-table">
                      <caption id={commandsCaptionId}>
                        Commands Executed ({packet.testsRun.length})
                      </caption>
                      <thead>
                        <tr>
                          <th scope="col">Command</th>
                          <th scope="col">Exit Code</th>
                          <th scope="col">Summary</th>
                        </tr>
                      </thead>
                      <tbody>
                        {packet.testsRun.map((run, idx) => {
                          const exitCode = run.exitCode ?? (run.passed ? 0 : 1);
                          return (
                            <tr key={`${idx}-${run.command}`}>
                              <th scope="row" className="mono">
                                {run.command}
                              </th>
                              <td>
                                <span
                                  className="pill pill-status mono"
                                  data-status={run.passed ? "done" : "quarantined"}
                                >
                                  {run.passed ? "PASS" : "FAIL"} (exit {exitCode})
                                </span>
                              </td>
                              <td>{run.outputSummary ?? "—"}</td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                </>
              ) : null}

              {detail && detail.workItem.acceptanceCriteria.length > 0 ? (
                <div
                  tabIndex={0}
                  role="region"
                  aria-labelledby={criteriaCaptionId}
                  className="table-wrapper"
                >
                  <table className="criteria-table">
                    <caption id={criteriaCaptionId}>
                      Acceptance Criteria Verification ({detail.workItem.acceptanceCriteria.length})
                    </caption>
                    <thead>
                      <tr>
                        <th scope="col">Acceptance Criterion</th>
                        <th scope="col">Status</th>
                        <th scope="col">Evidence</th>
                      </tr>
                    </thead>
                    <tbody>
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
                            <th scope="row">{criterion}</th>
                            <td>
                              <span className="pill pill-status" data-status={status}>
                                {label}
                              </span>
                            </td>
                            <td>{evidence}</td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              ) : null}

              {detail && detail.reviewFindings.length > 0 ? (
                <div>
                  <strong>Review Findings ({detail.reviewFindings.length})</strong>
                  <ul className="findings-list">
                    {detail.reviewFindings.map((finding) => (
                      <li key={finding.id} className="finding-item">
                        <div className="inbox-meta">
                          <span className="pill pill-neutral mono">{finding.actorId}</span>
                          <span className="pill pill-neutral">{finding.verdict}</span>
                          <span className="pill pill-neutral">{finding.severity}</span>
                          {finding.filePath ? (
                            <span className="pill pill-boundary mono">
                              {finding.filePath}
                              {finding.lineNumber !== null ? `:${finding.lineNumber}` : ""}
                            </span>
                          ) : null}
                        </div>
                        <div>{finding.body}</div>
                      </li>
                    ))}
                  </ul>
                </div>
              ) : null}

              <div className="inbox-actions">
                <Field className="field-stack" style={{ flex: "1 1 260px" }}>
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
                  Approve Gate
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
              className="inbox-card"
              data-kind="quarantine"
              aria-labelledby={`quarantine-title-${item.id}`}
            >
              <div className="inbox-card-header">
                <div>
                  <div className="inbox-meta">
                    <span className="pill pill-neutral mono">{item.itemKey}</span>
                    <PriorityBadge priority={item.priority} />
                    <StatusBadge status="quarantined" />
                    <span className="pill pill-neutral">{item.type}</span>
                  </div>
                  <h2 id={`quarantine-title-${item.id}`}>{item.title}</h2>
                </div>
                <Button
                  size="sm"
                  onClick={() => onSelectWorkItem(item.id)}
                >
                  Inspect Full Context
                </Button>
              </div>

              <div className="form-grid">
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
                <div>
                  <strong>Checkpoint Runaway History ({detail.checkpoints.length})</strong>
                  <ol className="checkpoint-list">
                    {detail.checkpoints.map((cp) => (
                      <li key={cp.id} className="checkpoint-item">
                        <div className="inbox-meta">
                          <span className="pill pill-neutral mono">{cp.actorId}</span>
                          <span className="pill pill-boundary mono tabular">
                            +{cp.turnsUsedDelta} turns · +${cp.costUsdDelta.toFixed(2)}
                          </span>
                          {cp.gitBranch ? (
                            <span className="pill pill-neutral mono">{cp.gitBranch}</span>
                          ) : null}
                        </div>
                        <strong>{cp.summary}</strong>
                        <div className="field-hint">Next: {cp.nextStep}</div>
                      </li>
                    ))}
                  </ol>
                </div>
              ) : null}

              <div className="inbox-actions">
                <Field className="field-stack">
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
                <Field className="field-stack">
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
