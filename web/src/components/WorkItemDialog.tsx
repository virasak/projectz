import { useEffect, useId, useRef, useState } from "react";
import {
  decideApprovalGate,
  fetchWorkItemDetail,
  getTrustBoundaryMatches,
  resetQuarantine,
  type WorkItemDetail,
} from "../api";
import {
  BudgetMeter,
  LeaseCountdown,
  PriorityBadge,
  StatusBadge,
  useDialogModal,
} from "./StatusBadge";

interface WorkItemDialogProps {
  workItemId: string | null;
  refreshNonce: number;
  onClose: () => void;
  onSelectWorkItem: (id: string) => void;
  onMutated: (message: string) => Promise<void> | void;
}

export function WorkItemDialog({
  workItemId,
  refreshNonce,
  onClose,
  onSelectWorkItem,
  onMutated,
}: WorkItemDialogProps) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const noteId = useId();
  const turnsOverrideId = useId();
  const costOverrideId = useId();

  const [detail, setDetail] = useState<WorkItemDetail | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [actionBusy, setActionBusy] = useState(false);
  const [decisionNote, setDecisionNote] = useState("");
  const [maxTurnsInput, setMaxTurnsInput] = useState("");
  const [maxCostInput, setMaxCostInput] = useState("");
  const [nowMs, setNowMs] = useState(() => Date.now());

  useDialogModal(dialogRef, workItemId !== null, onClose);

  useEffect(() => {
    if (!workItemId) {
      setDetail(null);
      setError(null);
      return;
    }

    let cancelled = false;
    setLoading(true);
    setError(null);
    setDecisionNote("");

    fetchWorkItemDetail(workItemId)
      .then((loaded) => {
        if (!cancelled) {
          setDetail(loaded);
          setMaxTurnsInput(String(Math.max(loaded.workItem.budget.maxAgentTurns * 2, loaded.workItem.turnsUsed + 40)));
          setMaxCostInput(
            (Math.max(loaded.workItem.budget.maxCostUsd * 2, loaded.workItem.costUsdUsed + 3)).toFixed(2)
          );
        }
      })
      .catch((err: unknown) => {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : "Failed to load work item details");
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
  }, [workItemId, refreshNonce]);

  useEffect(() => {
    if (!workItemId || !detail?.workItem.leaseExpiresAt) {
      return;
    }
    const timer = window.setInterval(() => {
      setNowMs(Date.now());
    }, 1000);
    return () => window.clearInterval(timer);
  }, [workItemId, detail?.workItem.leaseExpiresAt]);

  const handleGateDecision = async (gateId: string, decision: "approved" | "rejected") => {
    setActionBusy(true);
    setError(null);
    try {
      await decideApprovalGate(gateId, decision, decisionNote);
      setDecisionNote("");
      await onMutated(
        decision === "approved"
          ? `Approved gate on ${detail?.workItem.itemKey ?? "work item"}`
          : `Requested changes on ${detail?.workItem.itemKey ?? "work item"}`
      );
      if (workItemId) {
        const refreshed = await fetchWorkItemDetail(workItemId);
        setDetail(refreshed);
      }
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : "Failed to decide approval gate");
    } finally {
      setActionBusy(false);
    }
  };

  const handleResetQuarantine = async () => {
    if (!detail) {
      return;
    }
    const parsedTurns = Number.parseInt(maxTurnsInput.trim(), 10);
    const parsedCost = Number.parseFloat(maxCostInput.trim());
    const budgetOverride: {
      maxAgentTurns?: number;
      maxCostUsd?: number;
    } = {};
    if (Number.isInteger(parsedTurns) && parsedTurns > 0) {
      budgetOverride.maxAgentTurns = parsedTurns;
    }
    if (Number.isFinite(parsedCost) && parsedCost > 0) {
      budgetOverride.maxCostUsd = parsedCost;
    }

    setActionBusy(true);
    setError(null);
    try {
      await resetQuarantine(detail.workItem.id, budgetOverride);
      await onMutated(`Reset quarantine budget for ${detail.workItem.itemKey}`);
      const refreshed = await fetchWorkItemDetail(detail.workItem.id);
      setDetail(refreshed);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : "Failed to reset quarantine");
    } finally {
      setActionBusy(false);
    }
  };

  const item = detail?.workItem ?? null;
  const pendingGates = detail?.approvalGates.filter((g) => g.status === "pending") ?? [];

  return (
    <dialog
      ref={dialogRef}
      className="control-dialog"
      aria-labelledby={titleId}
    >
      <div className="dialog-header">
        <div>
          {item ? (
            <div className="work-card-badges">
              <span className="pill pill-neutral mono">{item.itemKey}</span>
              <PriorityBadge priority={item.priority} />
              <StatusBadge status={item.status} />
              <span className="pill pill-neutral">{item.type}</span>
            </div>
          ) : null}
          <h1 id={titleId}>{item ? item.title : "Work Item Details"}</h1>
        </div>
        <form method="dialog">
          <button type="submit" className="btn btn-sm" autoFocus>
            Close
          </button>
        </form>
      </div>

      <div className="dialog-body">
        {loading && !detail ? <p>Loading work item context…</p> : null}
        {error ? (
          <div className="status-banner" data-tone="error" role="alert">
            <span>{error}</span>
          </div>
        ) : null}

        {detail && item ? (
          <>
            {item.activeLeaseActorId && item.leaseExpiresAt ? (
              <section className="dialog-section">
                <h2>Active Lease</h2>
                <div className="inbox-meta">
                  <LeaseCountdown
                    actorId={item.activeLeaseActorId}
                    expiresAt={item.leaseExpiresAt}
                    nowMs={nowMs}
                  />
                  <span className="pill pill-neutral mono">
                    Fencing token #{item.activeFencingToken}
                  </span>
                </div>
              </section>
            ) : null}

            <section className="dialog-section">
              <h2>Specification</h2>
              <pre className="spec-block">{item.specMarkdown}</pre>
            </section>

            {item.acceptanceCriteria.length > 0 ? (
              <section className="dialog-section">
                <h2>Acceptance Criteria</h2>
                <ul>
                  {item.acceptanceCriteria.map((criterion, idx) => (
                    <li key={`${idx}-${criterion}`}>{criterion}</li>
                  ))}
                </ul>
              </section>
            ) : null}

            <section className="dialog-section">
              <h2>Budget Utilization</h2>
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
            </section>

            {detail.blockers.length > 0 || detail.blockedItems.length > 0 ? (
              <section className="dialog-section">
                <h2>Dependencies</h2>
                <div className="form-grid">
                  <div>
                    <div className="field-hint">Blocked By</div>
                    {detail.blockers.length === 0 ? (
                      <p className="field-hint">No blockers</p>
                    ) : (
                      <ul className="inline-list">
                        {detail.blockers.map((blocker) => (
                          <li key={blocker.id}>
                            <button
                              type="button"
                              className="btn btn-sm"
                              onClick={() => onSelectWorkItem(blocker.id)}
                            >
                              <span className="mono">{blocker.itemKey}</span>
                              <span>({blocker.status})</span>
                            </button>
                          </li>
                        ))}
                      </ul>
                    )}
                  </div>
                  <div>
                    <div className="field-hint">Unlocks</div>
                    {detail.blockedItems.length === 0 ? (
                      <p className="field-hint">No downstream items</p>
                    ) : (
                      <ul className="inline-list">
                        {detail.blockedItems.map((dep) => (
                          <li key={dep.id}>
                            <button
                              type="button"
                              className="btn btn-sm"
                              onClick={() => onSelectWorkItem(dep.id)}
                            >
                              <span className="mono">{dep.itemKey}</span>
                              <span>({dep.status})</span>
                            </button>
                          </li>
                        ))}
                      </ul>
                    )}
                  </div>
                </div>
              </section>
            ) : null}

            {detail.pullRequests.length > 0 ? (
              <section className="dialog-section">
                <h2>Pull Requests</h2>
                <ul className="findings-list">
                  {detail.pullRequests.map((pr) => (
                    <li key={pr.id} className="finding-item">
                      <div className="inbox-meta">
                        <a
                          href={pr.prUrl}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="mono"
                        >
                          PR #{pr.prNumber}
                        </a>
                        <span className="pill pill-neutral">{pr.prState}</span>
                        <span
                          className="pill pill-status"
                          data-status={
                            pr.ciStatus === "success"
                              ? "done"
                              : pr.ciStatus === "failure"
                                ? "quarantined"
                                : "in_progress"
                          }
                        >
                          CI: {pr.ciStatus}
                        </span>
                        <span className="pill pill-neutral mono">{pr.branchName}</span>
                        <span className="pill pill-neutral mono">
                          {pr.headSha.slice(0, 8)}
                        </span>
                      </div>
                    </li>
                  ))}
                </ul>
              </section>
            ) : null}

            {detail.reviewFindings.length > 0 ? (
              <section className="dialog-section">
                <h2>Review Findings</h2>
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
              </section>
            ) : null}

            <section className="dialog-section">
              <h2>Checkpoint Timeline ({detail.checkpoints.length})</h2>
              {detail.checkpoints.length === 0 ? (
                <p className="field-hint">No checkpoints recorded yet.</p>
              ) : (
                <ol className="checkpoint-list">
                  {detail.checkpoints.map((cp) => {
                    const boundaryMatches = getTrustBoundaryMatches(
                      cp.filesTouched,
                      detail.project.trustBoundaryGlobs
                    );
                    const boundarySet = new Set(boundaryMatches);
                    return (
                      <li key={cp.id} className="checkpoint-item">
                        <div className="inbox-meta">
                          <span className="pill pill-neutral mono">{cp.actorId}</span>
                          <span className="pill pill-neutral mono">
                            token #{cp.fencingToken}
                          </span>
                          <span className="pill pill-neutral mono tabular">
                            +{cp.turnsUsedDelta} turns · +${cp.costUsdDelta.toFixed(2)}
                          </span>
                          {cp.gitBranch ? (
                            <span className="pill pill-neutral mono">{cp.gitBranch}</span>
                          ) : null}
                          {cp.gitHeadSha ? (
                            <span className="pill pill-neutral mono">
                              {cp.gitHeadSha.slice(0, 8)}
                            </span>
                          ) : null}
                        </div>
                        <strong>{cp.summary}</strong>
                        {cp.decisions.length > 0 ? (
                          <ul>
                            {cp.decisions.map((decision, i) => (
                              <li key={`${cp.id}-d-${i}`}>{decision}</li>
                            ))}
                          </ul>
                        ) : null}
                        {cp.filesTouched.length > 0 ? (
                          <ul className="inline-list">
                            {cp.filesTouched.map((file) => (
                              <li key={file}>
                                <span
                                  className={`pill mono ${
                                    boundarySet.has(file.replace(/^\.\//, ""))
                                      ? "pill-boundary"
                                      : "pill-neutral"
                                  }`}
                                >
                                  {file}
                                </span>
                              </li>
                            ))}
                          </ul>
                        ) : null}
                        <div className="field-hint">Next: {cp.nextStep}</div>
                      </li>
                    );
                  })}
                </ol>
              )}
            </section>

            {pendingGates.length > 0 ? (
              <section className="dialog-section">
                <h2>Pending Approval Gate</h2>
                {pendingGates.map((gate) => (
                  <div key={gate.id} className="finding-item">
                    <div className="inbox-meta">
                      <span className="pill pill-boundary">{gate.gateType}</span>
                      <span className="pill pill-neutral mono">
                        Requested by {gate.requestedBy}
                      </span>
                    </div>
                    <p>{gate.reason}</p>
                    <div className="field-stack">
                      <label htmlFor={noteId}>Decision note (optional)</label>
                      <input
                        id={noteId}
                        type="text"
                        value={decisionNote}
                        onChange={(e) => setDecisionNote(e.target.value)}
                        placeholder="Rationale for approval or requested changes"
                      />
                    </div>
                    <div className="inbox-actions">
                      <button
                        type="button"
                        className="btn btn-approve"
                        disabled={actionBusy}
                        onClick={() => handleGateDecision(gate.id, "approved")}
                      >
                        Approve Gate
                      </button>
                      <button
                        type="button"
                        className="btn btn-danger"
                        disabled={actionBusy}
                        onClick={() => handleGateDecision(gate.id, "rejected")}
                      >
                        Request Changes
                      </button>
                    </div>
                  </div>
                ))}
              </section>
            ) : null}

            {item.status === "quarantined" ? (
              <section className="dialog-section">
                <h2>Reset Quarantine Budget</h2>
                <div className="form-grid">
                  <div className="field-stack">
                    <label htmlFor={turnsOverrideId}>New Max Agent Turns</label>
                    <input
                      id={turnsOverrideId}
                      type="number"
                      min={1}
                      max={10000}
                      value={maxTurnsInput}
                      onChange={(e) => setMaxTurnsInput(e.target.value)}
                    />
                  </div>
                  <div className="field-stack">
                    <label htmlFor={costOverrideId}>New Max Cost USD</label>
                    <input
                      id={costOverrideId}
                      type="number"
                      min={0.1}
                      step={0.5}
                      value={maxCostInput}
                      onChange={(e) => setMaxCostInput(e.target.value)}
                    />
                  </div>
                </div>
                <div className="inbox-actions">
                  <button
                    type="button"
                    className="btn btn-primary"
                    disabled={actionBusy}
                    onClick={handleResetQuarantine}
                  >
                    Reset Quarantine Budget
                  </button>
                </div>
              </section>
            ) : null}
          </>
        ) : null}
      </div>

      <div className="dialog-footer">
        <form method="dialog">
          <button type="submit" className="btn">
            Close
          </button>
        </form>
      </div>
    </dialog>
  );
}
