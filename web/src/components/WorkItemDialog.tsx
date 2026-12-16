import { useActor } from "@xstate/solid";
import { createEffect, createMemo, createSignal, For, onSettled, Show, untrack } from "solid-js";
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
import { BudgetMeter, LeaseCountdown, PriorityBadge, StatusBadge } from "./StatusBadge";
import { Button } from "./ui/Button";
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

export function WorkItemDialog(props: WorkItemDialogProps) {
  const [snapshot, send, actorRef] = useActor(workItemDialogMachine);
  const [nowMs, setNowMs] = createSignal(Date.now());

  const detail = () => snapshot.context.detail;
  const error = () => snapshot.context.error;
  const decisionNote = () => snapshot.context.decisionNote;
  const maxTurnsInput = () => snapshot.context.maxTurnsInput;
  const maxCostInput = () => snapshot.context.maxCostInput;
  const loading = () => snapshot.matches("loading");
  const actionBusy = () =>
    snapshot.matches("submittingGateDecision") ||
    snapshot.matches("resettingQuarantine") ||
    snapshot.matches("resumingExternal");

  onSettled(() => {
    const subMutated = actorRef.on("MUTATED", (event) => {
      void props.onMutated(event.message);
    });
    const subError = actorRef.on("NOTIFY_ERROR", (event) => {
      toast.error(event.title, { description: event.description });
    });
    return () => {
      subMutated.unsubscribe();
      subError.unsubscribe();
    };
  });

  createEffect(
    () => props.workItemId,
    (id) => {
      send({ type: "OPEN", workItemId: id });
    }
  );

  let prevRefreshNonce = untrack(() => props.refreshNonce);
  createEffect(
    () => props.refreshNonce,
    (nonce) => {
      if (nonce === prevRefreshNonce) {
        return;
      }
      prevRefreshNonce = nonce;
      if (props.workItemId !== null) {
        send({ type: "REFRESH", workItemId: props.workItemId });
      }
    }
  );

  createEffect(
    () => (props.workItemId ? (detail()?.workItem.leaseExpiresAt ?? null) : null),
    (leaseExpiresAt) => {
      if (!leaseExpiresAt) {
        return;
      }
      setNowMs(Date.now());
      const timer = window.setInterval(() => {
        setNowMs(Date.now());
      }, 1000);
      return () => window.clearInterval(timer);
    }
  );

  const item = () => detail()?.workItem ?? null;

  const handleCopyLink = async () => {
    const currentItem = item();
    if (!currentItem) {
      return;
    }
    const url = detail()?.permalink || buildTicketPermalink(currentItem.itemKey);
    const copied = await copyTextToClipboard(url);
    if (copied) {
      toast.success("Permanent link copied", { description: url });
    } else {
      toast.error("Failed to copy link", {
        description: "Clipboard access was denied.",
      });
    }
  };

  const pendingGates = createMemo(
    () => detail()?.approvalGates.filter((g) => g.status === "pending") ?? []
  );

  const groupedReviewFindings = createMemo(() => {
    const currentDetail = detail();
    const verdictIds = new Set(currentDetail?.reviewVerdicts.map((v) => v.id) ?? []);
    const findingsByVerdictId = new Map<string, ReviewFinding[]>();
    const ungroupedFindings: ReviewFinding[] = [];
    for (const finding of currentDetail?.reviewFindings ?? []) {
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
    return { findingsByVerdictId, ungroupedFindings };
  });

  return (
    <Dialog
      open={props.workItemId !== null}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) {
          props.onClose();
        }
      }}
      title={item()?.title ?? "Work Item Details"}
      headerMeta={
        <Show when={item()}>
          {(it) => (
            <div class="work-card-badges">
              <span class="pill pill-neutral mono">{it().itemKey}</span>
              <PriorityBadge priority={it().priority} />
              <StatusBadge status={it().status} />
              <span class="pill pill-neutral">{it().type}</span>
              <Show when={it().lane}>{(lane) => <span class="pill pill-lane">{lane()}</span>}</Show>
              <Show when={it().isBrief}>
                <span class="pill pill-brief">Brief</span>
              </Show>
            </div>
          )}
        </Show>
      }
      footer={
        <>
          <Show when={item()}>
            {(it) => (
              <>
                <Button type="button" onClick={() => void handleCopyLink()}>
                  Copy link
                </Button>
                <Button
                  render={(renderProps) => (
                    <a
                      {...renderProps}
                      href={buildTicketPath(it().itemKey)}
                      onClick={(e) => {
                        if (isPlainLeftClick(e) && props.onOpenFullPage) {
                          e.preventDefault();
                          props.onClose();
                          props.onOpenFullPage(it().itemKey);
                        }
                      }}
                    >
                      Open full page
                    </a>
                  )}
                >
                  Open full page
                </Button>
              </>
            )}
          </Show>
          <DialogClose>Close</DialogClose>
        </>
      }
    >
      <Show when={loading() && !detail()}>
        <p>Loading work item context…</p>
      </Show>
      <Show when={error()}>
        {(err) => (
          <div class="status-banner" data-tone="error" role="alert">
            <span>{err()}</span>
          </div>
        )}
      </Show>

      <Show when={detail()}>
        {(currentDetail) => (
          <Show when={item()}>
            {(it) => (
              <>
                <Show when={it().activeLeaseActorId && it().leaseExpiresAt}>
                  <section class="dialog-section">
                    <h2>Active Lease</h2>
                    <div class="inbox-meta">
                      <LeaseCountdown
                        actorId={it().activeLeaseActorId}
                        expiresAt={it().leaseExpiresAt}
                        nowMs={nowMs()}
                      />
                      <span class="pill pill-neutral mono">
                        Fencing token #{it().activeFencingToken}
                      </span>
                    </div>
                  </section>
                </Show>

                <Show when={it().status === "awaiting_external" && it().externalWait}>
                  {(wait) => (
                    <section class="dialog-section">
                      <h2>External Wait</h2>
                      <div class="finding-item">
                        <div class="inbox-meta">
                          <span class="pill pill-neutral mono">Ref: {wait().externalRef}</span>
                          <Show when={wait().gitHeadSha}>
                            {(sha) => (
                              <span class="pill pill-neutral mono">SHA: {sha().slice(0, 9)}</span>
                            )}
                          </Show>
                          <span class="pill pill-neutral mono">Paused by {wait().actorId}</span>
                        </div>
                        <div class="field-hint">
                          Check command: <code class="mono">{wait().checkCommand}</code>
                        </div>
                        <div>
                          <strong>Remaining work:</strong> {wait().remainingWork}
                        </div>
                        <div class="inbox-actions">
                          <Button
                            variant="primary"
                            disabled={actionBusy()}
                            onClick={() => send({ type: "RESUME_EXTERNAL" })}
                          >
                            Resume to Ready
                          </Button>
                        </div>
                      </div>
                    </section>
                  )}
                </Show>

                <section class="dialog-section">
                  <h2>Specification</h2>
                  <pre class="spec-block">{it().specMarkdown}</pre>
                </section>

                <Show when={it().acceptanceCriteria.length > 0}>
                  <section class="dialog-section">
                    <h2>Acceptance Criteria</h2>
                    <ul>
                      <For each={it().acceptanceCriteria}>
                        {(criterion) => <li>{criterion}</li>}
                      </For>
                    </ul>
                  </section>
                </Show>

                <section class="dialog-section">
                  <h2>Budget Utilization</h2>
                  <div class="form-grid">
                    <BudgetMeter
                      label="Attempts"
                      used={it().attemptsUsed}
                      max={it().budget.maxAttempts}
                      formatValue={(v) => String(v)}
                    />
                    <BudgetMeter
                      label="Fix Rounds"
                      used={it().fixRoundsUsed}
                      max={it().budget.maxFixRounds}
                      formatValue={(v) => String(v)}
                    />
                    <BudgetMeter
                      label="Agent Turns"
                      used={it().turnsUsed}
                      max={it().budget.maxAgentTurns}
                      formatValue={(v) => String(v)}
                    />
                    <BudgetMeter
                      label="Spend USD"
                      used={it().costUsdUsed}
                      max={it().budget.maxCostUsd}
                      formatValue={(v) => `$${v.toFixed(2)}`}
                    />
                  </div>
                </section>

                <StatechartInspector detail={currentDetail()} />

                <Show
                  when={
                    currentDetail().blockers.length > 0 || currentDetail().blockedItems.length > 0
                  }
                >
                  <section class="dialog-section">
                    <h2>Dependencies</h2>
                    <div class="form-grid">
                      <div>
                        <div class="field-hint">Blocked By</div>
                        <Show
                          when={currentDetail().blockers.length > 0}
                          fallback={<p class="field-hint">No blockers</p>}
                        >
                          <ul class="inline-list">
                            <For each={currentDetail().blockers}>
                              {(blocker) => (
                                <li>
                                  <Button
                                    size="sm"
                                    onClick={() => props.onSelectWorkItem(blocker.id)}
                                  >
                                    <span class="mono">{blocker.itemKey}</span>
                                    <span>({blocker.status})</span>
                                  </Button>
                                </li>
                              )}
                            </For>
                          </ul>
                        </Show>
                      </div>
                      <div>
                        <div class="field-hint">Unlocks</div>
                        <Show
                          when={currentDetail().blockedItems.length > 0}
                          fallback={<p class="field-hint">No downstream items</p>}
                        >
                          <ul class="inline-list">
                            <For each={currentDetail().blockedItems}>
                              {(dep) => (
                                <li>
                                  <Button size="sm" onClick={() => props.onSelectWorkItem(dep.id)}>
                                    <span class="mono">{dep.itemKey}</span>
                                    <span>({dep.status})</span>
                                  </Button>
                                </li>
                              )}
                            </For>
                          </ul>
                        </Show>
                      </div>
                    </div>
                  </section>
                </Show>

                <Show when={currentDetail().targetRepo}>
                  {(repo) => (
                    <section class="dialog-section">
                      <h2>Target Repository</h2>
                      <div class="inbox-meta">
                        <span class="pill pill-provider" data-provider={repo().provider}>
                          {formatProviderDisplayName(repo().provider)}
                        </span>
                        <span class="mono">
                          {repo().owner}/{repo().repo}
                        </span>
                        <span class="pill pill-neutral mono">{repo().defaultBranch}</span>
                      </div>
                    </section>
                  )}
                </Show>

                <Show when={currentDetail().pullRequests.length > 0}>
                  <section class="dialog-section">
                    <h2>Pull Requests</h2>
                    <ul class="findings-list">
                      <For each={currentDetail().pullRequests}>
                        {(pr) => {
                          const prProvider =
                            (currentDetail().targetRepo?.id === pr.repoId
                              ? currentDetail().targetRepo?.provider
                              : null) ??
                            props.repositories?.find((r) => r.id === pr.repoId)?.provider ??
                            null;
                          const prLabel = formatPrLabel(pr.prNumber, prProvider, pr.prUrl);
                          return (
                            <li class="finding-item">
                              <div class="inbox-meta">
                                <Show
                                  when={isSafeHttpUrl(pr.prUrl)}
                                  fallback={<span class="mono">{prLabel}</span>}
                                >
                                  <a
                                    href={pr.prUrl}
                                    target="_blank"
                                    rel="noopener noreferrer"
                                    class="mono"
                                  >
                                    {prLabel}
                                  </a>
                                </Show>
                                <span class="pill pill-neutral">{pr.prState}</span>
                                <span
                                  class="pill pill-status"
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
                                <span class="pill pill-neutral mono">{pr.branchName}</span>
                                <span class="pill pill-neutral mono">{pr.headSha.slice(0, 8)}</span>
                              </div>
                            </li>
                          );
                        }}
                      </For>
                    </ul>
                  </section>
                </Show>

                <Show when={currentDetail().reviewVerdicts.length > 0}>
                  <section class="dialog-section">
                    <h2>Review Verdicts ({currentDetail().reviewVerdicts.length})</h2>
                    <ul class="findings-list">
                      <For each={currentDetail().reviewVerdicts}>
                        {(v) => {
                          const groupedFindings = () =>
                            groupedReviewFindings().findingsByVerdictId.get(v.id) ?? [];
                          const providerModel = [v.provider, v.model].filter(Boolean).join(" / ");
                          return (
                            <li class="finding-item">
                              <div class="inbox-meta">
                                <span class="pill pill-verdict" data-verdict={v.verdict}>
                                  {v.verdict.toUpperCase()}
                                </span>
                                <span class="pill pill-neutral">{v.focus}</span>
                                <Show when={v.isAdvisory}>
                                  <span class="pill pill-neutral">Advisory</span>
                                </Show>
                                <span class="pill pill-neutral mono">
                                  {v.reviewedSha.slice(0, 9)}
                                </span>
                                <Show when={providerModel}>
                                  <span class="pill pill-neutral mono">{providerModel}</span>
                                </Show>
                              </div>
                              <Show when={v.summary}>
                                <div>{v.summary}</div>
                              </Show>
                              <Show when={v.errorMessage}>
                                <div class="field-error">{v.errorMessage}</div>
                              </Show>
                              <Show when={groupedFindings().length > 0}>
                                <ul class="findings-list">
                                  <For each={groupedFindings()}>
                                    {(finding) => (
                                      <li class="finding-item">
                                        <div class="inbox-meta">
                                          <span class="pill pill-neutral">{finding.severity}</span>
                                          <Show when={finding.ruleName}>
                                            <span class="pill pill-neutral mono">
                                              {finding.ruleName}
                                            </span>
                                          </Show>
                                          <Show when={finding.filePath}>
                                            <span class="pill pill-boundary mono">
                                              {finding.filePath}
                                              {finding.lineNumber !== null
                                                ? `:${finding.lineNumber}`
                                                : ""}
                                            </span>
                                          </Show>
                                          <Show when={finding.isResolved}>
                                            <span class="pill pill-neutral">Resolved</span>
                                          </Show>
                                        </div>
                                        <div>{finding.body}</div>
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
                  </section>
                </Show>

                <Show when={groupedReviewFindings().ungroupedFindings.length > 0}>
                  <section class="dialog-section">
                    <h2>Review Findings</h2>
                    <ul class="findings-list">
                      <For each={groupedReviewFindings().ungroupedFindings}>
                        {(finding) => (
                          <li class="finding-item">
                            <div class="inbox-meta">
                              <span class="pill pill-neutral mono">{finding.actorId}</span>
                              <span class="pill pill-neutral">{finding.verdict}</span>
                              <span class="pill pill-neutral">{finding.severity}</span>
                              <Show when={finding.ruleName}>
                                <span class="pill pill-neutral mono">{finding.ruleName}</span>
                              </Show>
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
                  </section>
                </Show>

                <Show when={currentDetail().media.length > 0}>
                  <section class="dialog-section">
                    <h2>Screenshots &amp; Media ({currentDetail().media.length})</h2>
                    <div class="media-grid">
                      <For each={currentDetail().media}>
                        {(m) => {
                          const pairBadge = [m.pairGroup, m.pairRole].filter(Boolean).join(" · ");
                          return (
                            <figure class="media-card">
                              <a
                                href={m.url}
                                target="_blank"
                                rel="noopener noreferrer"
                                class="media-thumb-link"
                              >
                                <img src={m.url} alt={m.label} loading="lazy" class="media-thumb" />
                              </a>
                              <figcaption class="media-caption">
                                <div class="media-label">{m.label}</div>
                                <div class="inbox-meta">
                                  <Show when={pairBadge}>
                                    <span class="pill pill-neutral mono">{pairBadge}</span>
                                  </Show>
                                  <a
                                    href={m.url}
                                    target="_blank"
                                    rel="noopener noreferrer"
                                    class="media-open-link"
                                  >
                                    Open in new tab
                                  </a>
                                </div>
                              </figcaption>
                            </figure>
                          );
                        }}
                      </For>
                    </div>
                  </section>
                </Show>

                <section class="dialog-section">
                  <h2>Checkpoint Timeline ({currentDetail().checkpoints.length})</h2>
                  <Show
                    when={currentDetail().checkpoints.length > 0}
                    fallback={<p class="field-hint">No checkpoints recorded yet.</p>}
                  >
                    <ol class="checkpoint-list">
                      <For each={currentDetail().checkpoints}>
                        {(cp) => {
                          const boundaryMatches = getTrustBoundaryMatches(
                            cp.filesTouched,
                            currentDetail().project.trustBoundaryGlobs
                          );
                          const boundarySet = new Set(boundaryMatches);
                          return (
                            <li class="checkpoint-item">
                              <div class="inbox-meta">
                                <span class="pill pill-neutral mono">{cp.actorId}</span>
                                <span class="pill pill-neutral mono">token #{cp.fencingToken}</span>
                                <span class="pill pill-neutral mono tabular">
                                  +{cp.turnsUsedDelta} turns · +${cp.costUsdDelta.toFixed(2)}
                                </span>
                                <Show when={cp.gitBranch}>
                                  <span class="pill pill-neutral mono">{cp.gitBranch}</span>
                                </Show>
                                <Show when={cp.gitHeadSha}>
                                  {(sha) => (
                                    <span class="pill pill-neutral mono">{sha().slice(0, 8)}</span>
                                  )}
                                </Show>
                              </div>
                              <strong>{cp.summary}</strong>
                              <Show when={cp.decisions.length > 0}>
                                <ul>
                                  <For each={cp.decisions}>{(decision) => <li>{decision}</li>}</For>
                                </ul>
                              </Show>
                              <Show when={cp.filesTouched.length > 0}>
                                <ul class="inline-list">
                                  <For each={cp.filesTouched}>
                                    {(file) => (
                                      <li>
                                        <span
                                          class={`pill mono ${
                                            boundarySet.has(file.replace(/^\.\//, ""))
                                              ? "pill-boundary"
                                              : "pill-neutral"
                                          }`}
                                        >
                                          {file}
                                        </span>
                                      </li>
                                    )}
                                  </For>
                                </ul>
                              </Show>
                              <div class="field-hint">Next: {cp.nextStep}</div>
                            </li>
                          );
                        }}
                      </For>
                    </ol>
                  </Show>
                </section>

                <Show when={pendingGates().length > 0}>
                  <section class="dialog-section">
                    <h2>Pending Approval Gate</h2>
                    <For each={pendingGates()}>
                      {(gate) => (
                        <div class="finding-item">
                          <div class="inbox-meta">
                            <span class="pill pill-boundary">{gate.gateType}</span>
                            <span class="pill pill-neutral mono">
                              Requested by {gate.requestedBy}
                            </span>
                          </div>
                          <p>{gate.reason}</p>
                          <Field>
                            <FieldLabel>Decision note (optional)</FieldLabel>
                            <TextInput
                              type="text"
                              value={decisionNote()}
                              onValueChange={(value) => send({ type: "SET_DECISION_NOTE", value })}
                              placeholder="Rationale for approval or requested changes"
                            />
                          </Field>
                          <div class="inbox-actions">
                            <Button
                              variant="approve"
                              disabled={actionBusy()}
                              onClick={() =>
                                send({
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
                              disabled={actionBusy()}
                              onClick={() =>
                                send({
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
                      )}
                    </For>
                  </section>
                </Show>

                <Show when={it().status === "quarantined"}>
                  <section class="dialog-section">
                    <h2>Reset Quarantine Budget</h2>
                    <div class="form-grid">
                      <Field>
                        <FieldLabel>New Max Agent Turns</FieldLabel>
                        <TextInput
                          type="number"
                          min={1}
                          max={10000}
                          value={maxTurnsInput()}
                          onValueChange={(value) => send({ type: "SET_MAX_TURNS", value })}
                        />
                      </Field>
                      <Field>
                        <FieldLabel>New Max Cost USD</FieldLabel>
                        <TextInput
                          type="number"
                          min={0.1}
                          step={0.5}
                          value={maxCostInput()}
                          onValueChange={(value) => send({ type: "SET_MAX_COST", value })}
                        />
                      </Field>
                    </div>
                    <div class="inbox-actions">
                      <Button
                        variant="primary"
                        disabled={actionBusy()}
                        onClick={() => send({ type: "RESET_QUARANTINE" })}
                      >
                        Reset Quarantine Budget
                      </Button>
                    </div>
                  </section>
                </Show>
              </>
            )}
          </Show>
        )}
      </Show>
    </Dialog>
  );
}
