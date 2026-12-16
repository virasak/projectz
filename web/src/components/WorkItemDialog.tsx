import { useActorRef, useSelector } from "@xstate/react";
import { AlertCircle, ExternalLink, Link2 } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import {
  formatPrLabel,
  formatProviderDisplayName,
  getTrustBoundaryMatches,
  type ProjectRepositoryRecord,
  type ReviewFinding,
} from "../api";
import { copyTextToClipboard } from "../lib/clipboard";
import { workItemDialogMachine } from "../machines/workItemDialogMachine";
import { buildTicketPath, buildTicketPermalink, isPlainLeftClick, isSafeHttpUrl } from "../router";
import { StatechartInspector } from "./StatechartInspector";
import {
  BANNER_TONE_CLASSES,
  BudgetMeter,
  getProviderPillClass,
  getVerdictPillClass,
  LeaseCountdown,
  PILL_BASE,
  PILL_BOUNDARY,
  PILL_BRIEF,
  PILL_LANE,
  PILL_NEUTRAL,
  PriorityBadge,
  StatusBadge,
  STATUS_PILL_CLASSES,
} from "./StatusBadge";
import { Button } from "./ui/Button";
import { cx } from "./ui/classes";
import { Dialog, DialogClose } from "./ui/Dialog";
import { Field, FieldLabel, TextInput } from "./ui/Field";
import { toast } from "./ui/Toast";

interface WorkItemDialogProps {
  workItemId: string | null;
  repositories?: readonly ProjectRepositoryRecord[];
  refreshNonce: number;
  onClose: () => void;
  onSelectWorkItem: (id: string) => void;
  onOpenFullPage?: (itemKey: string) => void;
  onMutated: (message: string) => Promise<void> | void;
}

export function WorkItemDialog({
  workItemId,
  repositories,
  refreshNonce,
  onClose,
  onSelectWorkItem,
  onOpenFullPage,
  onMutated,
}: WorkItemDialogProps) {
  const actorRef = useActorRef(workItemDialogMachine);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const onMutatedRef = useRef(onMutated);
  onMutatedRef.current = onMutated;

  const detail = useSelector(actorRef, (s) => s.context.detail);
  const error = useSelector(actorRef, (s) => s.context.error);
  const decisionNote = useSelector(actorRef, (s) => s.context.decisionNote);
  const maxTurnsInput = useSelector(actorRef, (s) => s.context.maxTurnsInput);
  const maxCostInput = useSelector(actorRef, (s) => s.context.maxCostInput);
  const loading = useSelector(actorRef, (s) => s.matches("loading"));
  const actionBusy = useSelector(
    actorRef,
    (s) =>
      s.matches("submittingGateDecision") ||
      s.matches("resettingQuarantine") ||
      s.matches("resumingExternal")
  );

  useEffect(() => {
    const subMutated = actorRef.on("MUTATED", (event) => {
      void onMutatedRef.current(event.message);
    });
    const subError = actorRef.on("NOTIFY_ERROR", (event) => {
      toast.error(event.title, { description: event.description });
    });
    return () => {
      subMutated.unsubscribe();
      subError.unsubscribe();
    };
  }, [actorRef]);

  useEffect(() => {
    actorRef.send({ type: "OPEN", workItemId });
  }, [actorRef, workItemId]);

  const prevRefreshNonceRef = useRef(refreshNonce);
  useEffect(() => {
    if (refreshNonce === prevRefreshNonceRef.current) {
      return;
    }
    prevRefreshNonceRef.current = refreshNonce;
    if (workItemId !== null) {
      actorRef.send({ type: "REFRESH", workItemId });
    }
  }, [actorRef, workItemId, refreshNonce]);

  const leaseExpiresAt = detail?.workItem.leaseExpiresAt ?? null;
  useEffect(() => {
    if (!workItemId || !leaseExpiresAt) {
      return;
    }
    setNowMs(Date.now());
    const timer = window.setInterval(() => {
      setNowMs(Date.now());
    }, 1000);
    return () => window.clearInterval(timer);
  }, [workItemId, leaseExpiresAt]);

  const item = detail?.workItem ?? null;

  const handleCopyLink = async () => {
    if (!item) {
      return;
    }
    const url = detail?.permalink || buildTicketPermalink(item.itemKey);
    const copied = await copyTextToClipboard(url);
    if (copied) {
      toast.success("Permanent link copied", { description: url });
    } else {
      toast.error("Failed to copy link", {
        description: "Clipboard access was denied.",
      });
    }
  };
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
      variant="drawer"
      title={item ? item.title : "Work Item Details"}
      headerMeta={
        item ? (
          <div className="flex flex-wrap items-center gap-1.5">
            <span className={cx(PILL_NEUTRAL, "font-mono")}>{item.itemKey}</span>
            <PriorityBadge priority={item.priority} />
            <StatusBadge status={item.status} />
            <span className={PILL_NEUTRAL}>{item.type}</span>
            {item.lane ? <span className={PILL_LANE}>{item.lane}</span> : null}
            {item.isBrief ? <span className={PILL_BRIEF}>Brief</span> : null}
          </div>
        ) : undefined
      }
      footer={
        <>
          {item ? (
            <>
              <Button type="button" size="sm" onClick={() => void handleCopyLink()}>
                <Link2 className="size-3.5 shrink-0" aria-hidden="true" />
                <span>Copy link</span>
              </Button>
              <Button
                size="sm"
                render={
                  <a
                    href={buildTicketPath(item.itemKey)}
                    onClick={(e) => {
                      if (isPlainLeftClick(e) && onOpenFullPage) {
                        e.preventDefault();
                        onClose();
                        onOpenFullPage(item.itemKey);
                      }
                    }}
                  />
                }
              >
                <ExternalLink className="size-3.5 shrink-0" aria-hidden="true" />
                <span>Open full page</span>
              </Button>
            </>
          ) : null}
          <DialogClose size="sm">Close</DialogClose>
        </>
      }
    >
      {loading && !detail ? (
        <p className="m-0 text-sm text-text-secondary">Loading work item context…</p>
      ) : null}
      {error ? (
        <div
          className={cx(
            "flex items-center gap-2 rounded-lg border px-3 py-2.5 text-sm font-medium",
            BANNER_TONE_CLASSES.error
          )}
          data-tone="error"
          role="alert"
        >
          <AlertCircle className="size-4 shrink-0" aria-hidden="true" />
          <span>{error}</span>
        </div>
      ) : null}

      {detail && item ? (
        <>
          {item.activeLeaseActorId && item.leaseExpiresAt ? (
            <section className="flex flex-col gap-2.5 rounded-lg border border-border-subtle bg-canvas p-3.5">
              <h2 className="m-0 text-xs font-semibold uppercase tracking-wider text-text-muted">
                Active Lease
              </h2>
              <div className="flex flex-wrap items-center gap-2">
                <LeaseCountdown
                  actorId={item.activeLeaseActorId}
                  expiresAt={item.leaseExpiresAt}
                  nowMs={nowMs}
                />
                <span className={cx(PILL_NEUTRAL, "font-mono")}>
                  Fencing token #{item.activeFencingToken}
                </span>
              </div>
            </section>
          ) : null}

          {item.status === "awaiting_external" && item.externalWait ? (
            <section className="flex flex-col gap-2.5 rounded-lg border border-border-subtle bg-canvas p-3.5">
              <h2 className="m-0 text-xs font-semibold uppercase tracking-wider text-text-muted">
                External Wait
              </h2>
              <div className="flex flex-col gap-2.5 rounded-md border border-border-subtle bg-surface p-3 text-sm">
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className={cx(PILL_NEUTRAL, "font-mono")}>
                    Ref: {item.externalWait.externalRef}
                  </span>
                  {item.externalWait.gitHeadSha ? (
                    <span className={cx(PILL_NEUTRAL, "font-mono")}>
                      SHA: {item.externalWait.gitHeadSha.slice(0, 9)}
                    </span>
                  ) : null}
                  <span className={cx(PILL_NEUTRAL, "font-mono")}>
                    Paused by {item.externalWait.actorId}
                  </span>
                </div>
                <div className="text-xs text-text-muted">
                  Check command:{" "}
                  <code className="rounded bg-surface-muted px-1 py-0.5 font-mono text-text-primary">
                    {item.externalWait.checkCommand}
                  </code>
                </div>
                <div className="text-sm text-text-primary">
                  <strong>Remaining work:</strong> {item.externalWait.remainingWork}
                </div>
                <div className="flex flex-wrap gap-2">
                  <Button
                    variant="primary"
                    size="sm"
                    disabled={actionBusy}
                    onClick={() => actorRef.send({ type: "RESUME_EXTERNAL" })}
                  >
                    Resume to Ready
                  </Button>
                </div>
              </div>
            </section>
          ) : null}

          <section className="flex flex-col gap-2">
            <h2 className="m-0 text-xs font-semibold uppercase tracking-wider text-text-muted">
              Specification
            </h2>
            <pre className="m-0 max-h-80 overflow-auto whitespace-pre-wrap break-words rounded-lg border border-border-subtle bg-canvas p-3.5 font-mono text-xs leading-relaxed text-text-primary">
              {item.specMarkdown}
            </pre>
          </section>

          {item.acceptanceCriteria.length > 0 ? (
            <section className="flex flex-col gap-2">
              <h2 className="m-0 text-xs font-semibold uppercase tracking-wider text-text-muted">
                Acceptance Criteria
              </h2>
              <ul className="m-0 list-disc space-y-1 pl-5 text-sm text-text-primary">
                {item.acceptanceCriteria.map((criterion, idx) => (
                  <li key={`${idx}-${criterion}`}>{criterion}</li>
                ))}
              </ul>
            </section>
          ) : null}

          <section className="flex flex-col gap-2.5 rounded-lg border border-border-subtle bg-canvas p-3.5">
            <h2 className="m-0 text-xs font-semibold uppercase tracking-wider text-text-muted">
              Budget Utilization
            </h2>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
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

          <StatechartInspector detail={detail} />

          {detail.blockers.length > 0 || detail.blockedItems.length > 0 ? (
            <section className="flex flex-col gap-2.5 rounded-lg border border-border-subtle bg-canvas p-3.5">
              <h2 className="m-0 text-xs font-semibold uppercase tracking-wider text-text-muted">
                Dependencies
              </h2>
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div className="flex flex-col gap-1.5">
                  <div className="text-xs font-medium text-text-muted">Blocked By</div>
                  {detail.blockers.length === 0 ? (
                    <p className="m-0 text-xs text-text-muted">No blockers</p>
                  ) : (
                    <ul className="m-0 flex list-none flex-wrap gap-1.5 p-0">
                      {detail.blockers.map((blocker) => (
                        <li key={blocker.id}>
                          <Button size="sm" onClick={() => onSelectWorkItem(blocker.id)}>
                            <span className="font-mono">{blocker.itemKey}</span>
                            <span className="text-text-muted">({blocker.status})</span>
                          </Button>
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
                <div className="flex flex-col gap-1.5">
                  <div className="text-xs font-medium text-text-muted">Unlocks</div>
                  {detail.blockedItems.length === 0 ? (
                    <p className="m-0 text-xs text-text-muted">No downstream items</p>
                  ) : (
                    <ul className="m-0 flex list-none flex-wrap gap-1.5 p-0">
                      {detail.blockedItems.map((dep) => (
                        <li key={dep.id}>
                          <Button size="sm" onClick={() => onSelectWorkItem(dep.id)}>
                            <span className="font-mono">{dep.itemKey}</span>
                            <span className="text-text-muted">({dep.status})</span>
                          </Button>
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              </div>
            </section>
          ) : null}

          {detail.targetRepo ? (
            <section className="flex flex-col gap-2 rounded-lg border border-border-subtle bg-canvas p-3.5">
              <h2 className="m-0 text-xs font-semibold uppercase tracking-wider text-text-muted">
                Target Repository
              </h2>
              <div className="flex flex-wrap items-center gap-2 text-sm">
                <span
                  className={cx(PILL_BASE, getProviderPillClass(detail.targetRepo.provider))}
                  data-provider={detail.targetRepo.provider}
                >
                  {formatProviderDisplayName(detail.targetRepo.provider)}
                </span>
                <span className="font-mono text-xs text-text-primary">
                  {detail.targetRepo.owner}/{detail.targetRepo.repo}
                </span>
                <span className={cx(PILL_NEUTRAL, "font-mono")}>
                  {detail.targetRepo.defaultBranch}
                </span>
              </div>
            </section>
          ) : null}

          {detail.pullRequests.length > 0 ? (
            <section className="flex flex-col gap-2.5">
              <h2 className="m-0 text-xs font-semibold uppercase tracking-wider text-text-muted">
                Pull Requests
              </h2>
              <ul className="m-0 flex list-none flex-col gap-2 p-0">
                {detail.pullRequests.map((pr) => {
                  const prProvider =
                    (detail.targetRepo?.id === pr.repoId ? detail.targetRepo.provider : null) ??
                    repositories?.find((r) => r.id === pr.repoId)?.provider ??
                    null;
                  const prLabel = formatPrLabel(pr.prNumber, prProvider, pr.prUrl);
                  const ciStatusKey =
                    pr.ciStatus === "success"
                      ? "done"
                      : pr.ciStatus === "failure"
                        ? "quarantined"
                        : "in_progress";
                  return (
                    <li
                      key={pr.id}
                      className="rounded-lg border border-border-subtle bg-canvas p-3 text-sm"
                    >
                      <div className="flex flex-wrap items-center gap-1.5">
                        {isSafeHttpUrl(pr.prUrl) ? (
                          <a
                            href={pr.prUrl}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="font-mono text-xs font-semibold text-accent underline underline-offset-2"
                          >
                            {prLabel}
                          </a>
                        ) : (
                          <span className="font-mono text-xs font-semibold">{prLabel}</span>
                        )}
                        <span className={PILL_NEUTRAL}>{pr.prState}</span>
                        <span
                          className={cx(PILL_BASE, STATUS_PILL_CLASSES[ciStatusKey])}
                          data-status={ciStatusKey}
                        >
                          CI: {pr.ciStatus}
                        </span>
                        <span className={cx(PILL_NEUTRAL, "font-mono")}>{pr.branchName}</span>
                        <span className={cx(PILL_NEUTRAL, "font-mono")}>
                          {pr.headSha.slice(0, 8)}
                        </span>
                      </div>
                    </li>
                  );
                })}
              </ul>
            </section>
          ) : null}

          {detail.reviewVerdicts.length > 0 ? (
            <section className="flex flex-col gap-2.5">
              <h2 className="m-0 text-xs font-semibold uppercase tracking-wider text-text-muted">
                Review Verdicts ({detail.reviewVerdicts.length})
              </h2>
              <ul className="m-0 flex list-none flex-col gap-2.5 p-0">
                {detail.reviewVerdicts.map((v) => {
                  const groupedFindings = findingsByVerdictId.get(v.id) ?? [];
                  const providerModel = [v.provider, v.model].filter(Boolean).join(" / ");
                  return (
                    <li
                      key={v.id}
                      className="flex flex-col gap-2 rounded-lg border border-border-subtle bg-canvas p-3 text-sm"
                    >
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span
                          className={cx(PILL_BASE, getVerdictPillClass(v.verdict))}
                          data-verdict={v.verdict}
                        >
                          {v.verdict.toUpperCase()}
                        </span>
                        <span className={PILL_NEUTRAL}>{v.focus}</span>
                        {v.isAdvisory ? <span className={PILL_NEUTRAL}>Advisory</span> : null}
                        <span className={cx(PILL_NEUTRAL, "font-mono")}>
                          {v.reviewedSha.slice(0, 9)}
                        </span>
                        {providerModel ? (
                          <span className={cx(PILL_NEUTRAL, "font-mono")}>{providerModel}</span>
                        ) : null}
                      </div>
                      {v.summary ? <div className="text-sm text-text-primary">{v.summary}</div> : null}
                      {v.errorMessage ? (
                        <div className="text-xs font-medium text-status-quarantine-fg">
                          {v.errorMessage}
                        </div>
                      ) : null}
                      {groupedFindings.length > 0 ? (
                        <ul className="m-0 flex list-none flex-col gap-2 border-t border-border-subtle pt-2 p-0">
                          {groupedFindings.map((finding) => (
                            <li
                              key={finding.id}
                              className="flex flex-col gap-1.5 rounded-md border border-border-subtle bg-surface p-2.5 text-xs"
                            >
                              <div className="flex flex-wrap items-center gap-1.5">
                                <span className={PILL_NEUTRAL}>{finding.severity}</span>
                                {finding.ruleName ? (
                                  <span className={cx(PILL_NEUTRAL, "font-mono")}>
                                    {finding.ruleName}
                                  </span>
                                ) : null}
                                {finding.filePath ? (
                                  <span className={cx(PILL_BOUNDARY, "font-mono")}>
                                    {finding.filePath}
                                    {finding.lineNumber !== null
                                      ? `:${finding.lineNumber}`
                                      : ""}
                                  </span>
                                ) : null}
                                {finding.isResolved ? (
                                  <span className={PILL_NEUTRAL}>Resolved</span>
                                ) : null}
                              </div>
                              <div className="text-sm text-text-primary">{finding.body}</div>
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
            <section className="flex flex-col gap-2.5">
              <h2 className="m-0 text-xs font-semibold uppercase tracking-wider text-text-muted">
                Review Findings
              </h2>
              <ul className="m-0 flex list-none flex-col gap-2 p-0">
                {ungroupedFindings.map((finding) => (
                  <li
                    key={finding.id}
                    className="flex flex-col gap-1.5 rounded-lg border border-border-subtle bg-canvas p-3 text-sm"
                  >
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className={cx(PILL_NEUTRAL, "font-mono")}>{finding.actorId}</span>
                      <span className={PILL_NEUTRAL}>{finding.verdict}</span>
                      <span className={PILL_NEUTRAL}>{finding.severity}</span>
                      {finding.ruleName ? (
                        <span className={cx(PILL_NEUTRAL, "font-mono")}>{finding.ruleName}</span>
                      ) : null}
                      {finding.filePath ? (
                        <span className={cx(PILL_BOUNDARY, "font-mono")}>
                          {finding.filePath}
                          {finding.lineNumber !== null ? `:${finding.lineNumber}` : ""}
                        </span>
                      ) : null}
                    </div>
                    <div className="text-sm text-text-primary">{finding.body}</div>
                  </li>
                ))}
              </ul>
            </section>
          ) : null}

          {detail.media.length > 0 ? (
            <section className="flex flex-col gap-2.5">
              <h2 className="m-0 text-xs font-semibold uppercase tracking-wider text-text-muted">
                Screenshots &amp; Media ({detail.media.length})
              </h2>
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                {detail.media.map((m) => {
                  const pairBadge = [m.pairGroup, m.pairRole].filter(Boolean).join(" · ");
                  return (
                    <figure
                      key={m.id}
                      className="m-0 flex flex-col overflow-hidden rounded-lg border border-border-subtle bg-canvas"
                    >
                      <a
                        href={m.url}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="block aspect-video overflow-hidden bg-surface-muted"
                      >
                        <img
                          src={m.url}
                          alt={m.label}
                          loading="lazy"
                          className="h-full w-full object-cover"
                        />
                      </a>
                      <figcaption className="flex flex-col gap-1.5 p-2.5">
                        <div className="text-xs font-medium text-text-primary">{m.label}</div>
                        <div className="flex flex-wrap items-center justify-between gap-1.5">
                          {pairBadge ? (
                            <span className={cx(PILL_NEUTRAL, "font-mono")}>{pairBadge}</span>
                          ) : null}
                          <a
                            href={m.url}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="text-xs font-medium text-accent underline underline-offset-2"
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

          <section className="flex flex-col gap-2.5">
            <h2 className="m-0 text-xs font-semibold uppercase tracking-wider text-text-muted">
              Checkpoint Timeline ({detail.checkpoints.length})
            </h2>
            {detail.checkpoints.length === 0 ? (
              <p className="m-0 text-xs text-text-muted">No checkpoints recorded yet.</p>
            ) : (
              <ol className="m-0 flex list-none flex-col gap-2.5 p-0">
                {detail.checkpoints.map((cp) => {
                  const boundaryMatches = getTrustBoundaryMatches(
                    cp.filesTouched,
                    detail.project.trustBoundaryGlobs
                  );
                  const boundarySet = new Set(boundaryMatches);
                  return (
                    <li
                      key={cp.id}
                      className="flex flex-col gap-2 rounded-lg border border-border-subtle bg-canvas p-3 text-sm"
                    >
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className={cx(PILL_NEUTRAL, "font-mono")}>{cp.actorId}</span>
                        <span className={cx(PILL_NEUTRAL, "font-mono")}>
                          token #{cp.fencingToken}
                        </span>
                        <span className={cx(PILL_NEUTRAL, "font-mono tabular-nums")}>
                          +{cp.turnsUsedDelta} turns · +${cp.costUsdDelta.toFixed(2)}
                        </span>
                        {cp.gitBranch ? (
                          <span className={cx(PILL_NEUTRAL, "font-mono")}>{cp.gitBranch}</span>
                        ) : null}
                        {cp.gitHeadSha ? (
                          <span className={cx(PILL_NEUTRAL, "font-mono")}>
                            {cp.gitHeadSha.slice(0, 8)}
                          </span>
                        ) : null}
                      </div>
                      <strong className="font-semibold text-text-primary">{cp.summary}</strong>
                      {cp.decisions.length > 0 ? (
                        <ul className="m-0 list-disc space-y-0.5 pl-5 text-xs text-text-secondary">
                          {cp.decisions.map((decision, i) => (
                            <li key={`${cp.id}-d-${i}`}>{decision}</li>
                          ))}
                        </ul>
                      ) : null}
                      {cp.filesTouched.length > 0 ? (
                        <ul className="m-0 flex list-none flex-wrap gap-1.5 p-0">
                          {cp.filesTouched.map((file) => (
                            <li key={file}>
                              <span
                                className={cx(
                                  "font-mono",
                                  boundarySet.has(file.replace(/^\.\//, ""))
                                    ? PILL_BOUNDARY
                                    : PILL_NEUTRAL
                                )}
                              >
                                {file}
                              </span>
                            </li>
                          ))}
                        </ul>
                      ) : null}
                      <div className="text-xs text-text-muted">Next: {cp.nextStep}</div>
                    </li>
                  );
                })}
              </ol>
            )}
          </section>

          {pendingGates.length > 0 ? (
            <section className="flex flex-col gap-2.5 rounded-lg border border-status-approval-fg/30 bg-status-approval-bg/30 p-3.5">
              <h2 className="m-0 text-xs font-semibold uppercase tracking-wider text-status-approval-fg">
                Pending Approval Gate
              </h2>
              {pendingGates.map((gate) => (
                <div
                  key={gate.id}
                  className="flex flex-col gap-3 rounded-md border border-border-subtle bg-surface p-3.5"
                >
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className={PILL_BOUNDARY}>{gate.gateType}</span>
                    <span className={cx(PILL_NEUTRAL, "font-mono")}>
                      Requested by {gate.requestedBy}
                    </span>
                  </div>
                  <p className="m-0 text-sm text-text-primary">{gate.reason}</p>
                  <Field>
                    <FieldLabel>Decision note (optional)</FieldLabel>
                    <TextInput
                      type="text"
                      value={decisionNote}
                      onValueChange={(value) =>
                        actorRef.send({ type: "SET_DECISION_NOTE", value })
                      }
                      placeholder="Rationale for approval or requested changes"
                    />
                  </Field>
                  <div className="flex flex-wrap gap-2">
                    <Button
                      variant="approve"
                      size="sm"
                      disabled={actionBusy}
                      onClick={() =>
                        actorRef.send({
                          type: "DECIDE_GATE",
                          gateId: gate.id,
                          decision: "approved",
                        })
                      }
                    >
                      Approve Gate
                    </Button>
                    <Button
                      variant="danger"
                      size="sm"
                      disabled={actionBusy}
                      onClick={() =>
                        actorRef.send({
                          type: "DECIDE_GATE",
                          gateId: gate.id,
                          decision: "rejected",
                        })
                      }
                    >
                      Request Changes
                    </Button>
                  </div>
                </div>
              ))}
            </section>
          ) : null}

          {item.status === "quarantined" ? (
            <section className="flex flex-col gap-3 rounded-lg border border-status-quarantine-fg/30 bg-status-quarantine-bg/25 p-3.5">
              <h2 className="m-0 text-xs font-semibold uppercase tracking-wider text-status-quarantine-fg">
                Reset Quarantine Budget
              </h2>
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <Field>
                  <FieldLabel>New Max Agent Turns</FieldLabel>
                  <TextInput
                    type="number"
                    min={1}
                    max={10000}
                    value={maxTurnsInput}
                    onValueChange={(value) => actorRef.send({ type: "SET_MAX_TURNS", value })}
                  />
                </Field>
                <Field>
                  <FieldLabel>New Max Cost USD</FieldLabel>
                  <TextInput
                    type="number"
                    min={0.1}
                    step={0.5}
                    value={maxCostInput}
                    onValueChange={(value) => actorRef.send({ type: "SET_MAX_COST", value })}
                  />
                </Field>
              </div>
              <div className="flex flex-wrap gap-2">
                <Button
                  variant="primary"
                  size="sm"
                  disabled={actionBusy}
                  onClick={() => actorRef.send({ type: "RESET_QUARANTINE" })}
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
