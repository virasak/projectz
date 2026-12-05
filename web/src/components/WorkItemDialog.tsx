import { useEffect, useState } from "react";
import {
  decideApprovalGate,
  fetchWorkItemDetail,
  getTrustBoundaryMatches,
  resetQuarantine,
  resumeFromExternal,
  type ReviewFinding,
  type WorkItemDetail,
} from "../api";
import {
  BudgetMeter,
  LeaseCountdown,
  PriorityBadge,
  StatusBadge,
} from "./StatusBadge";
import { Button } from "./ui/Button";
import { Dialog, DialogClose } from "./ui/Dialog";
import { Field, FieldLabel, TextInput } from "./ui/Field";
import { toast } from "./ui/Toast";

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
  const [detail, setDetail] = useState<WorkItemDetail | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [actionBusy, setActionBusy] = useState(false);
  const [decisionNote, setDecisionNote] = useState("");
  const [maxTurnsInput, setMaxTurnsInput] = useState("");
  const [maxCostInput, setMaxCostInput] = useState("");
  const [nowMs, setNowMs] = useState(() => Date.now());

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
          setMaxTurnsInput(
            String(
              Math.max(loaded.workItem.budget.maxAgentTurns * 2, loaded.workItem.turnsUsed + 40)
            )
          );
          setMaxCostInput(
            Math.max(loaded.workItem.budget.maxCostUsd * 2, loaded.workItem.costUsdUsed + 3).toFixed(2)
          );
        }
      })
      .catch((err: unknown) => {
        if (!cancelled) {
          const message = err instanceof Error ? err.message : "Failed to load work item details";
          setError(message);
          toast.error("Failed to load work item", { description: message });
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
      const message = err instanceof Error ? err.message : "Failed to decide approval gate";
      setError(message);
      toast.error("Gate decision failed", { description: message });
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
      const message = err instanceof Error ? err.message : "Failed to reset quarantine";
      setError(message);
      toast.error("Reset quarantine failed", { description: message });
    } finally {
      setActionBusy(false);
    }
  };

  const handleResumeExternal = async () => {
    if (!detail) {
      return;
    }
    setActionBusy(true);
    setError(null);
    try {
      await resumeFromExternal(detail.workItem.id);
      await onMutated(`Resumed ${detail.workItem.itemKey} to ready`);
      const refreshed = await fetchWorkItemDetail(detail.workItem.id);
      setDetail(refreshed);
    } catch (err: unknown) {
      const message =
        err instanceof Error ? err.message : "Failed to resume work item from external wait";
      setError(message);
      toast.error("Resume failed", { description: message });
    } finally {
      setActionBusy(false);
    }
  };

  const item = detail?.workItem ?? null;
  const pendingGates = detail?.approvalGates.filter((g) => g.status === "pending") ?? [];
  const verdictIds = new Set(detail?.reviewVerdicts.map((v) => v.id) ?? []);
  const findingsByVerdictId = new Map<string, ReviewFinding[]>();
  const ungroupedFindings: ReviewFinding[] = [];
  for (const finding of detail?.reviewFindings ?? []) {
    if (finding.verdictId && verdictIds.has(finding.verdictId)) {
      const bucket = findingsByVerdictId.get(finding.verdictId);
      if (bucket) {
        bucket.push(finding);
      } else {
        findingsByVerdictId.set(finding.verdictId, [finding]);
      }
    } else {
      ungroupedFindings.push(finding);
    }
  }

  return (
    <Dialog
      open={workItemId !== null}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) {
          onClose();
        }
      }}
      title={item ? item.title : "Work Item Details"}
      headerMeta={
        item ? (
          <div className="work-card-badges">
            <span className="pill pill-neutral mono">{item.itemKey}</span>
            <PriorityBadge priority={item.priority} />
            <StatusBadge status={item.status} />
            <span className="pill pill-neutral">{item.type}</span>
            {item.lane ? <span className="pill pill-lane">{item.lane}</span> : null}
            {item.isBrief ? <span className="pill pill-brief">Brief</span> : null}
          </div>
        ) : undefined
      }
      footer={<DialogClose>Close</DialogClose>}
    >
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

          {item.status === "awaiting_external" && item.externalWait ? (
            <section className="dialog-section">
              <h2>External Wait</h2>
              <div className="finding-item">
                <div className="inbox-meta">
                  <span className="pill pill-neutral mono">
                    Ref: {item.externalWait.externalRef}
                  </span>
                  {item.externalWait.gitHeadSha ? (
                    <span className="pill pill-neutral mono">
                      SHA: {item.externalWait.gitHeadSha.slice(0, 9)}
                    </span>
                  ) : null}
                  <span className="pill pill-neutral mono">
                    Paused by {item.externalWait.actorId}
                  </span>
                </div>
                <div className="field-hint">
                  Check command:{" "}
                  <code className="mono">{item.externalWait.checkCommand}</code>
                </div>
                <div>
                  <strong>Remaining work:</strong> {item.externalWait.remainingWork}
                </div>
                <div className="inbox-actions">
                  <Button
                    variant="primary"
                    disabled={actionBusy}
                    onClick={handleResumeExternal}
                  >
                    Resume to Ready
                  </Button>
                </div>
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
                          <Button size="sm" onClick={() => onSelectWorkItem(blocker.id)}>
                            <span className="mono">{blocker.itemKey}</span>
                            <span>({blocker.status})</span>
                          </Button>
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
                          <Button size="sm" onClick={() => onSelectWorkItem(dep.id)}>
                            <span className="mono">{dep.itemKey}</span>
                            <span>({dep.status})</span>
                          </Button>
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
                      <span className="pill pill-neutral mono">{pr.headSha.slice(0, 8)}</span>
                    </div>
                  </li>
                ))}
              </ul>
            </section>
          ) : null}

          {detail.reviewVerdicts.length > 0 ? (
            <section className="dialog-section">
              <h2>Review Verdicts ({detail.reviewVerdicts.length})</h2>
              <ul className="findings-list">
                {detail.reviewVerdicts.map((v) => {
                  const groupedFindings = findingsByVerdictId.get(v.id) ?? [];
                  const providerModel = [v.provider, v.model].filter(Boolean).join(" / ");
                  return (
                    <li key={v.id} className="finding-item">
                      <div className="inbox-meta">
                        <span className="pill pill-verdict" data-verdict={v.verdict}>
                          {v.verdict.toUpperCase()}
                        </span>
                        <span className="pill pill-neutral">{v.focus}</span>
                        {v.isAdvisory ? (
                          <span className="pill pill-neutral">Advisory</span>
                        ) : null}
                        <span className="pill pill-neutral mono">
                          {v.reviewedSha.slice(0, 9)}
                        </span>
                        {providerModel ? (
                          <span className="pill pill-neutral mono">{providerModel}</span>
                        ) : null}
                      </div>
                      {v.summary ? <div>{v.summary}</div> : null}
                      {v.errorMessage ? (
                        <div className="field-error">{v.errorMessage}</div>
                      ) : null}
                      {groupedFindings.length > 0 ? (
                        <ul className="findings-list">
                          {groupedFindings.map((finding) => (
                            <li key={finding.id} className="finding-item">
                              <div className="inbox-meta">
                                <span className="pill pill-neutral">{finding.severity}</span>
                                {finding.ruleName ? (
                                  <span className="pill pill-neutral mono">
                                    {finding.ruleName}
                                  </span>
                                ) : null}
                                {finding.filePath ? (
                                  <span className="pill pill-boundary mono">
                                    {finding.filePath}
                                    {finding.lineNumber !== null
                                      ? `:${finding.lineNumber}`
                                      : ""}
                                  </span>
                                ) : null}
                                {finding.isResolved ? (
                                  <span className="pill pill-neutral">Resolved</span>
                                ) : null}
                              </div>
                              <div>{finding.body}</div>
                            </li>
                          ))}
                        </ul>
                      ) : null}
                    </li>
                  );
                })}
              </ul>
            </section>
          ) : null}

          {ungroupedFindings.length > 0 ? (
            <section className="dialog-section">
              <h2>Review Findings</h2>
              <ul className="findings-list">
                {ungroupedFindings.map((finding) => (
                  <li key={finding.id} className="finding-item">
                    <div className="inbox-meta">
                      <span className="pill pill-neutral mono">{finding.actorId}</span>
                      <span className="pill pill-neutral">{finding.verdict}</span>
                      <span className="pill pill-neutral">{finding.severity}</span>
                      {finding.ruleName ? (
                        <span className="pill pill-neutral mono">{finding.ruleName}</span>
                      ) : null}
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

          {detail.media.length > 0 ? (
            <section className="dialog-section">
              <h2>Screenshots &amp; Media ({detail.media.length})</h2>
              <div className="media-grid">
                {detail.media.map((m) => {
                  const pairBadge = [m.pairGroup, m.pairRole].filter(Boolean).join(" · ");
                  return (
                    <figure key={m.id} className="media-card">
                      <a
                        href={m.url}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="media-thumb-link"
                      >
                        <img
                          src={m.url}
                          alt={m.label}
                          loading="lazy"
                          className="media-thumb"
                        />
                      </a>
                      <figcaption className="media-caption">
                        <div className="media-label">{m.label}</div>
                        <div className="inbox-meta">
                          {pairBadge ? (
                            <span className="pill pill-neutral mono">{pairBadge}</span>
                          ) : null}
                          <a
                            href={m.url}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="media-open-link"
                          >
                            Open in new tab
                          </a>
                        </div>
                      </figcaption>
                    </figure>
                  );
                })}
              </div>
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
                        <span className="pill pill-neutral mono">token #{cp.fencingToken}</span>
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
                  <Field>
                    <FieldLabel>Decision note (optional)</FieldLabel>
                    <TextInput
                      type="text"
                      value={decisionNote}
                      onValueChange={setDecisionNote}
                      placeholder="Rationale for approval or requested changes"
                    />
                  </Field>
                  <div className="inbox-actions">
                    <Button
                      variant="approve"
                      disabled={actionBusy}
                      onClick={() => handleGateDecision(gate.id, "approved")}
                    >
                      Approve Gate
                    </Button>
                    <Button
                      variant="danger"
                      disabled={actionBusy}
                      onClick={() => handleGateDecision(gate.id, "rejected")}
                    >
                      Request Changes
                    </Button>
                  </div>
                </div>
              ))}
            </section>
          ) : null}

          {item.status === "quarantined" ? (
            <section className="dialog-section">
              <h2>Reset Quarantine Budget</h2>
              <div className="form-grid">
                <Field>
                  <FieldLabel>New Max Agent Turns</FieldLabel>
                  <TextInput
                    type="number"
                    min={1}
                    max={10000}
                    value={maxTurnsInput}
                    onValueChange={setMaxTurnsInput}
                  />
                </Field>
                <Field>
                  <FieldLabel>New Max Cost USD</FieldLabel>
                  <TextInput
                    type="number"
                    min={0.1}
                    step={0.5}
                    value={maxCostInput}
                    onValueChange={setMaxCostInput}
                  />
                </Field>
              </div>
              <div className="inbox-actions">
                <Button
                  variant="primary"
                  disabled={actionBusy}
                  onClick={handleResetQuarantine}
                >
                  Reset Quarantine Budget
                </Button>
              </div>
            </section>
          ) : null}
        </>
      ) : null}
    </Dialog>
  );
}
