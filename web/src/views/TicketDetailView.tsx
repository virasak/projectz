import { useActorRef, useSelector } from "@xstate/react";
import {
  useEffect,
  useId,
  useRef,
  useState,
  type FormEvent,
  type MouseEvent as ReactMouseEvent,
} from "react";
import {
  ALL_WORK_ITEM_STATUSES,
  WORK_ITEM_STATUS_META,
  createSnapshotFromWorkItem,
  getAllowedUpdateStatuses,
} from "../../../src/domain/state-machine";
import {
  formatPrLabel,
  formatProviderDisplayName,
  getTrustBoundaryMatches,
  type ApprovalGateRecord,
  type ReviewFinding,
  type WorkItemDetail,
  type WorkItemStatus,
} from "../api";
import { MarkdownView } from "../components/MarkdownView";
import { StatechartInspector } from "../components/StatechartInspector";
import {
  BudgetMeter,
  LeaseCountdown,
  PriorityBadge,
  StatusBadge,
} from "../components/StatusBadge";
import { Button } from "../components/ui/Button";
import {
  CheckboxRow,
  Field,
  FieldDescription,
  FieldError,
  FieldLabel,
  TextArea,
  TextInput,
} from "../components/ui/Field";
import {
  SegmentedControl,
  type SegmentedOption,
} from "../components/ui/SegmentedControl";
import { Select, type SelectOption } from "../components/ui/Select";
import { toast } from "../components/ui/Toast";
import { copyTextToClipboard } from "../lib/clipboard";
import { ticketPageMachine } from "../machines/ticketPageMachine";
import {
  buildTicketPath,
  buildTicketPermalink,
  buildWorkspaceUrl,
  isPlainLeftClick,
  isSafeHttpUrl,
} from "../router";

export interface TicketDetailViewProps {
  idOrKey: string;
  refreshNonce: number;
  backLabel: string;
  backHref: string;
  onNavigateWorkspace: () => void;
  onNavigateTicket: (itemKey: string, options?: { replace?: boolean }) => void;
  onTicketLoaded: (detail: WorkItemDetail) => void;
  onMutated: (message: string) => Promise<void> | void;
}

type SpecViewMode = "rendered" | "raw";

const SPEC_MODE_OPTIONS: readonly SegmentedOption<SpecViewMode>[] = [
  { value: "rendered", label: "Rendered" },
  { value: "raw", label: "Raw" },
];

const PRIORITY_OPTIONS: readonly SelectOption[] = [
  { value: "0", label: "P0 — Critical" },
  { value: "1", label: "P1 — High" },
  { value: "2", label: "P2 — Normal" },
  { value: "3", label: "P3 — Low" },
  { value: "4", label: "P4 — Backlog" },
];

const GATE_STATUS_STYLE: Record<ApprovalGateRecord["status"], WorkItemStatus> = {
  approved: "done",
  rejected: "quarantined",
  pending: "awaiting_human_approval",
};

function isWorkItemStatus(value: string): value is WorkItemStatus {
  return ALL_WORK_ITEM_STATUSES.some((status) => status === value);
}

function formatTimestamp(iso: string): string {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) {
    return iso;
  }
  return new Intl.DateTimeFormat(undefined, {
    dateStyle: "medium",
    timeStyle: "short",
  }).format(ms);
}

function Timestamp({ iso }: { iso: string }) {
  return (
    <time dateTime={iso} title={iso}>
      {formatTimestamp(iso)}
    </time>
  );
}

function toArtifactHref(r2Key: string): string {
  const normalized = r2Key.startsWith("artifacts/")
    ? r2Key.slice("artifacts/".length)
    : r2Key;
  return `/api/v1/artifacts/${normalized}`;
}

function groupReviewFindings(detail: WorkItemDetail): {
  findingsByVerdictId: Map<string, ReviewFinding[]>;
  ungroupedFindings: ReviewFinding[];
} {
  const verdictIds = new Set(detail.reviewVerdicts.map((v) => v.id));
  const findingsByVerdictId = new Map<string, ReviewFinding[]>();
  const ungroupedFindings: ReviewFinding[] = [];

  for (const finding of detail.reviewFindings) {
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
}

export function TicketDetailView({
  idOrKey,
  refreshNonce,
  backLabel,
  backHref,
  onNavigateWorkspace,
  onNavigateTicket,
  onTicketLoaded,
  onMutated,
}: TicketDetailViewProps) {
  const actorRef = useActorRef(ticketPageMachine);
  const criteriaCaptionId = useId();
  const commandsCaptionId = useId();
  const statusSelectId = useId();
  const prioritySelectId = useId();
  const laneInputId = useId();
  const labelsInputId = useId();

  const [nowMs, setNowMs] = useState(() => Date.now());
  const [specMode, setSpecMode] = useState<SpecViewMode>("rendered");
  const [isEditingContent, setIsEditingContent] = useState(false);
  const [titleDraft, setTitleDraft] = useState("");
  const [specDraft, setSpecDraft] = useState("");
  const [criteriaDraft, setCriteriaDraft] = useState("");
  const [titleTouched, setTitleTouched] = useState(false);
  const [specTouched, setSpecTouched] = useState(false);
  const [laneDraft, setLaneDraft] = useState("");
  const [labelsDraft, setLabelsDraft] = useState("");

  const detail = useSelector(actorRef, (s) => s.context.detail);
  const packetEntry = useSelector(actorRef, (s) => s.context.packetEntry);
  const error = useSelector(actorRef, (s) => s.context.error);
  const decisionNote = useSelector(actorRef, (s) => s.context.decisionNote);
  const maxTurnsInput = useSelector(actorRef, (s) => s.context.maxTurnsInput);
  const maxCostInput = useSelector(actorRef, (s) => s.context.maxCostInput);
  const loading = useSelector(actorRef, (s) => s.matches("loading"));
  const notFound = useSelector(actorRef, (s) => s.matches("notFound"));
  const loadError = useSelector(actorRef, (s) => s.matches("error"));
  const savingContent = useSelector(actorRef, (s) => s.matches("savingContent"));
  const actionBusy = useSelector(
    actorRef,
    (s) =>
      s.matches("savingContent") ||
      s.matches("savingMetadata") ||
      s.matches("submittingGateDecision") ||
      s.matches("resettingQuarantine") ||
      s.matches("resumingExternal")
  );

  const idOrKeyRef = useRef(idOrKey);
  idOrKeyRef.current = idOrKey;
  const detailRef = useRef(detail);
  detailRef.current = detail;
  const onTicketLoadedRef = useRef(onTicketLoaded);
  onTicketLoadedRef.current = onTicketLoaded;
  const onNavigateTicketRef = useRef(onNavigateTicket);
  onNavigateTicketRef.current = onNavigateTicket;
  const onMutatedRef = useRef(onMutated);
  onMutatedRef.current = onMutated;
  const pendingContentSaveRef = useRef(false);
  const loadedWorkItemIdRef = useRef<string | null>(null);
  const titleInputRef = useRef<HTMLInputElement>(null);
  const specInputRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    const subLoaded = actorRef.on("LOADED", (event) => {
      onTicketLoadedRef.current(event.detail);
      if (pendingContentSaveRef.current) {
        pendingContentSaveRef.current = false;
        setIsEditingContent(false);
      }
      if (
        loadedWorkItemIdRef.current !== null &&
        loadedWorkItemIdRef.current !== event.detail.workItem.id
      ) {
        setIsEditingContent(false);
        setSpecMode("rendered");
      }
      loadedWorkItemIdRef.current = event.detail.workItem.id;
      if (idOrKeyRef.current !== event.detail.workItem.itemKey) {
        onNavigateTicketRef.current(event.detail.workItem.itemKey, { replace: true });
      }
    });
    const subMutated = actorRef.on("MUTATED", (event) => {
      void onMutatedRef.current(event.message);
    });
    const subError = actorRef.on("NOTIFY_ERROR", (event) => {
      pendingContentSaveRef.current = false;
      toast.error(event.title, { description: event.description });
    });
    return () => {
      subLoaded.unsubscribe();
      subMutated.unsubscribe();
      subError.unsubscribe();
    };
  }, [actorRef]);

  useEffect(() => {
    const loadedItem = detailRef.current?.workItem;
    if (loadedItem && loadedItem.itemKey !== idOrKey && loadedItem.id !== idOrKey) {
      setIsEditingContent(false);
    }
    actorRef.send({ type: "LOAD", idOrKey });
  }, [actorRef, idOrKey]);

  const prevRefreshNonceRef = useRef(refreshNonce);
  useEffect(() => {
    if (refreshNonce === prevRefreshNonceRef.current) {
      return;
    }
    prevRefreshNonceRef.current = refreshNonce;
    actorRef.send({ type: "REFRESH", idOrKey });
  }, [actorRef, idOrKey, refreshNonce]);

  const leaseExpiresAt = detail?.workItem.leaseExpiresAt ?? null;
  useEffect(() => {
    if (!leaseExpiresAt) {
      return;
    }
    setNowMs(Date.now());
    const timer = window.setInterval(() => {
      setNowMs(Date.now());
    }, 1000);
    return () => window.clearInterval(timer);
  }, [leaseExpiresAt]);

  const itemId = detail?.workItem.id ?? null;
  const serverLane = detail?.workItem.lane ?? "";
  const serverLabels = detail?.workItem.labels.join(", ") ?? "";
  useEffect(() => {
    if (!itemId) {
      return;
    }
    setLaneDraft(serverLane);
    setLabelsDraft(serverLabels);
  }, [itemId, serverLane, serverLabels]);

  const handleWorkspaceLinkClick = (event: ReactMouseEvent<HTMLElement>) => {
    if (isPlainLeftClick(event)) {
      event.preventDefault();
      onNavigateWorkspace();
    }
  };

  const handleTicketLinkClick = (event: ReactMouseEvent<HTMLElement>, targetKey: string) => {
    if (isPlainLeftClick(event)) {
      event.preventDefault();
      onNavigateTicket(targetKey);
    }
  };

  const handleCopyPermalink = async (currentDetail: WorkItemDetail) => {
    const url = currentDetail.permalink || buildTicketPermalink(currentDetail.workItem.itemKey);
    const copied = await copyTextToClipboard(url);
    if (copied) {
      toast.success("Permanent link copied", { description: url });
    } else {
      toast.error("Failed to copy link", {
        description: "Clipboard access was denied.",
      });
    }
  };

  if (loading && !detail) {
    return (
      <div className="ticket-page">
        <div className="ticket-header-top">
          <a href={backHref} onClick={handleWorkspaceLinkClick} className="ticket-back-link">
            ← {backLabel}
          </a>
        </div>
        <section className="ticket-card" aria-busy="true">
          <h1>Loading {idOrKey}…</h1>
          <p className="field-hint">
            Fetching work item specification, verification packets, checkpoints, and statechart…
          </p>
        </section>
      </div>
    );
  }

  if (notFound) {
    return (
      <div className="ticket-page">
        <section className="empty-state">
          <h1>Ticket Not Found</h1>
          <p>
            No work item matching <code className="mono">{idOrKey}</code> was found.
          </p>
          <Button
            variant="primary"
            render={<a href={backHref} onClick={handleWorkspaceLinkClick} />}
          >
            Return to Workspace
          </Button>
        </section>
      </div>
    );
  }

  if ((loadError || error) && !detail) {
    return (
      <div className="ticket-page">
        <div className="ticket-header-top">
          <a href={backHref} onClick={handleWorkspaceLinkClick} className="ticket-back-link">
            ← {backLabel}
          </a>
        </div>
        <section className="ticket-card">
          <h1>Unable to Load Ticket</h1>
          <div className="status-banner" data-tone="error" role="alert">
            <span>{error ?? "Failed to load work item details"}</span>
          </div>
          <div className="ticket-header-actions">
            <Button
              variant="primary"
              onClick={() => actorRef.send({ type: "REFRESH", idOrKey })}
            >
              Retry
            </Button>
            <Button render={<a href={backHref} onClick={handleWorkspaceLinkClick} />}>
              Return to Workspace
            </Button>
          </div>
        </section>
      </div>
    );
  }

  if (!detail) {
    return null;
  }

  const item = detail.workItem;
  const parentItem = detail.parent;
  const packet = packetEntry?.packet ?? null;
  const packetBoundarySet = packet
    ? new Set(getTrustBoundaryMatches(packet.filesChanged, detail.project.trustBoundaryGlobs))
    : new Set<string>();
  const { findingsByVerdictId, ungroupedFindings } = groupReviewFindings(detail);
  const pendingGates = detail.approvalGates.filter((g) => g.status === "pending");
  const decidedGates = detail.approvalGates.filter((g) => g.status !== "pending");
  const artifactUriByKey = new Map(detail.artifactUris.map((u) => [u.r2Key, u.uri]));

  const allTestsPassed =
    packet !== null &&
    packet.testsRun.length > 0 &&
    packet.testsRun.every((test) => test.passed);
  const hasBlockingFinding = detail.reviewFindings.some(
    (f) =>
      !f.isResolved &&
      (f.verdict === "changes_requested" ||
        f.severity === "error" ||
        f.severity === "critical")
  );

  const snapshot = createSnapshotFromWorkItem({
    workItemId: item.id,
    projectId: item.projectId,
    itemKey: item.itemKey,
    type: item.type,
    status: item.status,
    budget: item.budget,
    attemptsUsed: item.attemptsUsed,
    fixRoundsUsed: item.fixRoundsUsed,
    turnsUsed: item.turnsUsed,
    costUsdUsed: item.costUsdUsed,
    activeLeaseActorId: item.activeLeaseActorId,
    activeFencingToken: item.activeFencingToken,
    leaseExpiresAt: item.leaseExpiresAt,
    externalWait: item.externalWait,
    trustBoundaryGlobs: detail.project.trustBoundaryGlobs,
  });

  const allowedTargets = getAllowedUpdateStatuses(snapshot, nowMs);
  const statusOptions: SelectOption[] = Array.from(
    new Set([item.status, ...allowedTargets])
  ).map((status) => ({
    value: status,
    label: WORK_ITEM_STATUS_META[status].label,
  }));
  const hasActiveLease =
    (item.status === "leased" || item.status === "in_progress") &&
    item.leaseExpiresAt !== null &&
    Date.parse(item.leaseExpiresAt) > nowMs;
  const otherAllowedTargets = allowedTargets.filter((status) => status !== item.status);
  const statusSelectDisabled =
    actionBusy || allowedTargets.length === 0 || otherAllowedTargets.length === 0 || hasActiveLease;

  const titleInvalid = titleTouched && titleDraft.trim().length === 0;
  const specInvalid = specTouched && specDraft.trim().length === 0;

  const enterEditMode = () => {
    setTitleDraft(item.title);
    setSpecDraft(item.specMarkdown);
    setCriteriaDraft(item.acceptanceCriteria.join("\n"));
    setTitleTouched(false);
    setSpecTouched(false);
    setIsEditingContent(true);
  };

  const handleSaveContent = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setTitleTouched(true);
    setSpecTouched(true);

    const trimmedTitle = titleDraft.trim();
    const trimmedSpec = specDraft.trim();
    if (trimmedTitle.length === 0) {
      titleInputRef.current?.focus();
      return;
    }
    if (trimmedSpec.length === 0) {
      specInputRef.current?.focus();
      return;
    }

    const acceptanceCriteria = criteriaDraft
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.length > 0);

    pendingContentSaveRef.current = true;
    actorRef.send({
      type: "SAVE_CONTENT",
      title: trimmedTitle,
      specMarkdown: trimmedSpec,
      acceptanceCriteria,
    });
  };

  const handleApplyLane = () => {
    const trimmed = laneDraft.trim();
    actorRef.send({
      type: "SAVE_METADATA",
      patch: { lane: trimmed.length > 0 ? trimmed : null },
    });
  };

  const handleApplyLabels = () => {
    const labels = labelsDraft
      .split(",")
      .map((label) => label.trim())
      .filter((label) => label.length > 0);
    actorRef.send({
      type: "SAVE_METADATA",
      patch: { labels },
    });
  };

  return (
    <div className="ticket-page">
      <header className="ticket-header">
        <div className="ticket-header-top">
          <div className="ticket-header-nav">
            <a href={backHref} onClick={handleWorkspaceLinkClick} className="ticket-back-link">
              ← {backLabel}
            </a>

            <nav aria-label="Breadcrumbs" className="ticket-breadcrumb">
              <ol>
                <li>
                  <a
                    href={buildWorkspaceUrl({ projectKey: detail.project.key })}
                    onClick={handleWorkspaceLinkClick}
                  >
                    {detail.project.key}
                  </a>
                </li>
                {parentItem ? (
                  <li>
                    <a
                      href={buildTicketPath(parentItem.itemKey)}
                      onClick={(e) => handleTicketLinkClick(e, parentItem.itemKey)}
                    >
                      {parentItem.itemKey}
                    </a>
                  </li>
                ) : null}
                <li>
                  <a
                    href={buildTicketPath(item.itemKey)}
                    aria-current="page"
                    onClick={(e) => handleTicketLinkClick(e, item.itemKey)}
                  >
                    {item.itemKey}
                  </a>
                </li>
              </ol>
            </nav>
          </div>

          <div className="ticket-header-actions">
            <Button type="button" size="sm" onClick={() => void handleCopyPermalink(detail)}>
              Copy Link
            </Button>
            <Button
              type="button"
              size="sm"
              aria-expanded={isEditingContent}
              onClick={() => (isEditingContent ? setIsEditingContent(false) : enterEditMode())}
            >
              {isEditingContent ? "Cancel Edit" : "Edit Content"}
            </Button>
          </div>
        </div>

        <div className="work-card-badges">
          <span className="pill pill-neutral mono">{item.itemKey}</span>
          <StatusBadge status={item.status} />
          <PriorityBadge priority={item.priority} />
          <span className="pill pill-neutral">{item.type}</span>
          {item.lane ? <span className="pill pill-lane">{item.lane}</span> : null}
          {item.isBrief ? <span className="pill pill-brief">Brief</span> : null}
        </div>

        <h1>{item.title}</h1>
      </header>

      {error ? (
        <div className="status-banner" data-tone="error" role="alert">
          <span>{error}</span>
        </div>
      ) : null}

      <div className="ticket-layout">
        <div className="ticket-main">
          {item.activeLeaseActorId && item.leaseExpiresAt ? (
            <section className="ticket-card ticket-lease-banner">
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
            <section className="ticket-card">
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
                  <span className="field-hint">
                    <Timestamp iso={item.externalWait.pausedAt} />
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
                    type="button"
                    variant="primary"
                    disabled={actionBusy}
                    onClick={() => actorRef.send({ type: "RESUME_EXTERNAL" })}
                  >
                    Resume to Ready
                  </Button>
                </div>
              </div>
            </section>
          ) : null}

          <section className="ticket-card">
            <div className="ticket-card-header">
              <h2>Specification &amp; Acceptance Criteria</h2>
              {!isEditingContent ? (
                <SegmentedControl
                  ariaLabel="Specification view mode"
                  value={specMode}
                  onValueChange={setSpecMode}
                  options={SPEC_MODE_OPTIONS}
                />
              ) : null}
            </div>

            {isEditingContent ? (
              <form className="dialog-form" onSubmit={handleSaveContent} noValidate>
                <Field name="title" invalid={titleInvalid ? true : undefined}>
                  <FieldLabel>
                    Title <span aria-hidden="true">*</span>
                  </FieldLabel>
                  <TextInput
                    ref={titleInputRef}
                    type="text"
                    required
                    value={titleDraft}
                    onBlur={() => setTitleTouched(true)}
                    onValueChange={setTitleDraft}
                  />
                  {titleInvalid ? (
                    <FieldError match>Enter a concise title for the work item.</FieldError>
                  ) : null}
                </Field>

                <Field name="specMarkdown" invalid={specInvalid ? true : undefined}>
                  <FieldLabel>
                    Specification Markdown <span aria-hidden="true">*</span>
                  </FieldLabel>
                  <TextArea
                    ref={specInputRef}
                    required
                    rows={10}
                    value={specDraft}
                    onBlur={() => setSpecTouched(true)}
                    onValueChange={setSpecDraft}
                  />
                  {specInvalid ? (
                    <FieldError match>
                      Provide specification instructions for the executing agent.
                    </FieldError>
                  ) : null}
                </Field>

                <Field name="acceptanceCriteria">
                  <FieldLabel>Acceptance Criteria (one per line)</FieldLabel>
                  <TextArea
                    rows={5}
                    value={criteriaDraft}
                    onValueChange={setCriteriaDraft}
                  />
                </Field>

                <div className="ticket-edit-actions">
                  <Button type="submit" variant="primary" disabled={actionBusy}>
                    {savingContent ? "Saving…" : "Save Changes"}
                  </Button>
                  <Button
                    type="button"
                    disabled={actionBusy}
                    onClick={() => setIsEditingContent(false)}
                  >
                    Cancel
                  </Button>
                </div>
              </form>
            ) : (
              <>
                {item.specMarkdown.trim().length === 0 ? (
                  <p className="field-hint">No specification markdown provided.</p>
                ) : specMode === "rendered" ? (
                  <MarkdownView markdown={item.specMarkdown} className="markdown-body" />
                ) : (
                  <pre className="spec-block">{item.specMarkdown}</pre>
                )}

                <div className="ticket-subsection">
                  <h3>Acceptance Criteria ({item.acceptanceCriteria.length})</h3>
                  {item.acceptanceCriteria.length === 0 ? (
                    <p className="field-hint">No acceptance criteria specified.</p>
                  ) : packet ? (
                    <div
                      tabIndex={0}
                      role="region"
                      aria-labelledby={criteriaCaptionId}
                      className="table-wrapper"
                    >
                      <table className="criteria-table">
                        <caption id={criteriaCaptionId}>
                          Acceptance Criteria Verification ({item.acceptanceCriteria.length})
                        </caption>
                        <thead>
                          <tr>
                            <th scope="col">Acceptance Criterion</th>
                            <th scope="col">Status</th>
                            <th scope="col">Evidence</th>
                          </tr>
                        </thead>
                        <tbody>
                          {item.acceptanceCriteria.map((criterion, idx) => {
                            const status =
                              allTestsPassed && !hasBlockingFinding ? "done" : "quarantined";
                            const label =
                              allTestsPassed && !hasBlockingFinding ? "Pass" : "Needs Review";
                            const evidence = hasBlockingFinding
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
                  ) : (
                    <ul className="ticket-criteria-list">
                      {item.acceptanceCriteria.map((criterion, idx) => (
                        <li key={`${idx}-${criterion}`}>{criterion}</li>
                      ))}
                    </ul>
                  )}
                </div>
              </>
            )}
          </section>

          {packetEntry !== null || detail.artifactUris.length > 0 ? (
            <section className="ticket-card">
              <h2>Verification Packet &amp; Artifacts</h2>

              {packetEntry?.error ? (
                <div className="status-banner" data-tone="error" role="alert">
                  <span>Failed to load R2 verification packet: {packetEntry.error}</span>
                </div>
              ) : null}

              {packet ? (
                <div className="ticket-subsection-stack">
                  <div className="inbox-meta">
                    <span className="pill pill-neutral mono">{packet.actorId}</span>
                    <span className="pill pill-neutral mono">
                      token #{packet.fencingToken}
                    </span>
                    <span className="field-hint">
                      <Timestamp iso={packet.createdAt} />
                    </span>
                  </div>

                  <div>
                    <strong>Summary:</strong> {packet.summary}
                    {packet.diffSummary ? (
                      <div className="field-hint">{packet.diffSummary}</div>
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

                  {packet.filesChanged.length > 0 ? (
                    <div>
                      <div className="field-hint">Files Changed ({packet.filesChanged.length})</div>
                      <ul className="inline-list">
                        {packet.filesChanged.map((file) => (
                          <li key={file}>
                            <span
                              className={`pill mono ${
                                packetBoundarySet.has(file.replace(/^\.\//, ""))
                                  ? "pill-boundary"
                                  : "pill-neutral"
                              }`}
                            >
                              {file}
                            </span>
                          </li>
                        ))}
                      </ul>
                    </div>
                  ) : null}
                </div>
              ) : null}

              {detail.artifactUris.length > 0 ? (
                <div className="ticket-subsection">
                  <h3>Artifact URIs ({detail.artifactUris.length})</h3>
                  <ul className="activity-list">
                    {detail.artifactUris.map((artifact) => (
                      <li key={artifact.r2Key} className="activity-item">
                        <a
                          href={artifact.uri || toArtifactHref(artifact.r2Key)}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="mono"
                        >
                          {artifact.r2Key}
                        </a>
                      </li>
                    ))}
                  </ul>
                </div>
              ) : null}
            </section>
          ) : null}

          {detail.pullRequests.length > 0 ? (
            <section className="ticket-card">
              <h2>Pull Requests ({detail.pullRequests.length})</h2>
              <ul className="findings-list">
                {detail.pullRequests.map((pr) => {
                  const prProvider =
                    detail.targetRepo?.id === pr.repoId ? detail.targetRepo.provider : null;
                  const prLabel = formatPrLabel(pr.prNumber, prProvider, pr.prUrl);
                  return (
                    <li key={pr.id} className="finding-item">
                      <div className="inbox-meta">
                        {isSafeHttpUrl(pr.prUrl) ? (
                          <a
                            href={pr.prUrl}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="mono"
                          >
                            {prLabel}
                          </a>
                        ) : (
                          <span className="mono">{prLabel}</span>
                        )}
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
                      <span className="field-hint">
                        Synced <Timestamp iso={pr.lastSyncedAt} />
                      </span>
                    </div>
                  </li>
                  );
                })}
              </ul>
            </section>
          ) : null}

          {detail.reviewVerdicts.length > 0 || detail.reviewFindings.length > 0 ? (
            <section className="ticket-card">
              <div className="ticket-card-header">
                <h2>
                  Review Verdicts &amp; Findings ({detail.reviewVerdicts.length} verdict
                  {detail.reviewVerdicts.length === 1 ? "" : "s"} · {detail.reviewFindings.length}{" "}
                  finding{detail.reviewFindings.length === 1 ? "" : "s"})
                </h2>
                {detail.lastReviewedSha ? (
                  <span className="pill pill-neutral mono">
                    Last reviewed SHA: {detail.lastReviewedSha.slice(0, 9)}
                  </span>
                ) : null}
              </div>

              {detail.reviewVerdicts.length > 0 ? (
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
                          <span className="field-hint">
                            <Timestamp iso={v.createdAt} />
                          </span>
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
              ) : null}

              {ungroupedFindings.length > 0 ? (
                <div className="ticket-subsection">
                  <h3>
                    {detail.reviewVerdicts.length > 0
                      ? "Additional Review Findings"
                      : "Review Findings"}
                  </h3>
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
                          {finding.isResolved ? (
                            <span className="pill pill-neutral">Resolved</span>
                          ) : null}
                        </div>
                        <div>{finding.body}</div>
                      </li>
                    ))}
                  </ul>
                </div>
              ) : null}
            </section>
          ) : null}

          {detail.media.length > 0 ? (
            <section className="ticket-card">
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

          <section className="ticket-card">
            <h2>Checkpoint Timeline ({detail.checkpoints.length})</h2>
            {detail.checkpoints.length === 0 ? (
              <p className="field-hint">No checkpoints recorded yet.</p>
            ) : (
              <ol className="checkpoint-list">
                {detail.checkpoints.map((cp) => {
                  const boundarySet = new Set(
                    getTrustBoundaryMatches(cp.filesTouched, detail.project.trustBoundaryGlobs)
                  );
                  const cpArtifactHref = cp.artifactR2Key
                    ? (artifactUriByKey.get(cp.artifactR2Key) ?? toArtifactHref(cp.artifactR2Key))
                    : null;
                  return (
                    <li key={cp.id} className="checkpoint-item">
                      <div className="inbox-meta">
                        <span className="field-hint">
                          <Timestamp iso={cp.createdAt} />
                        </span>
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
                      {cp.artifactR2Key && cpArtifactHref ? (
                        <div className="field-hint">
                          Artifact:{" "}
                          <a
                            href={cpArtifactHref}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="mono"
                          >
                            {cp.artifactR2Key}
                          </a>
                        </div>
                      ) : null}
                    </li>
                  );
                })}
              </ol>
            )}
          </section>

          {detail.approvalGates.length > 0 ? (
            <section className="ticket-card">
              <h2>Approval Gate History ({detail.approvalGates.length})</h2>

              {pendingGates.length > 0 ? (
                <div className="ticket-subsection-stack">
                  <h3>Pending Approval Gates ({pendingGates.length})</h3>
                  {pendingGates.map((gate) => (
                    <div key={gate.id} className="finding-item">
                      <div className="inbox-meta">
                        <span className="pill pill-status" data-status="awaiting_human_approval">
                          Pending
                        </span>
                        <span className="pill pill-boundary">{gate.gateType}</span>
                        <span className="pill pill-neutral mono">
                          Requested by {gate.requestedBy}
                        </span>
                        <span className="field-hint">
                          <Timestamp iso={gate.createdAt} />
                        </span>
                      </div>
                      <p>{gate.reason}</p>
                      <Field>
                        <FieldLabel>Decision Note</FieldLabel>
                        <TextInput
                          type="text"
                          value={decisionNote}
                          onValueChange={(value) =>
                            actorRef.send({ type: "SET_DECISION_NOTE", value })
                          }
                          placeholder="Rationale for approval or requested changes"
                        />
                      </Field>
                      <div className="inbox-actions">
                        <Button
                          type="button"
                          variant="approve"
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
                          type="button"
                          variant="danger"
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
                </div>
              ) : null}

              {decidedGates.length > 0 ? (
                <div className="ticket-subsection">
                  <h3>Decided Gates ({decidedGates.length})</h3>
                  <ul className="gate-history-list">
                    {decidedGates.map((gate) => (
                      <li key={gate.id} className="finding-item">
                        <div className="inbox-meta">
                          <span
                            className="pill pill-status"
                            data-status={GATE_STATUS_STYLE[gate.status]}
                          >
                            {gate.status}
                          </span>
                          <span className="pill pill-boundary">{gate.gateType}</span>
                          <span className="pill pill-neutral mono">
                            Requested by {gate.requestedBy}
                          </span>
                          {gate.decidedBy ? (
                            <span className="pill pill-neutral mono">
                              Decided by {gate.decidedBy}
                            </span>
                          ) : null}
                        </div>
                        <div>{gate.reason}</div>
                        {gate.decisionNote ? (
                          <div className="field-hint">Note: {gate.decisionNote}</div>
                        ) : null}
                        <div className="inbox-meta field-hint">
                          <span>
                            Created <Timestamp iso={gate.createdAt} />
                          </span>
                          {gate.decidedAt ? (
                            <span>
                              · Decided <Timestamp iso={gate.decidedAt} />
                            </span>
                          ) : null}
                        </div>
                      </li>
                    ))}
                  </ul>
                </div>
              ) : null}
            </section>
          ) : null}

          <section className="ticket-card">
            <h2>Activity &amp; Role Messages</h2>

            <div className="ticket-subsection">
              <h3>Project Events ({detail.events.length})</h3>
              {detail.events.length === 0 ? (
                <p className="field-hint">No project events recorded for this ticket.</p>
              ) : (
                <ul className="activity-list">
                  {detail.events.map((ev) => (
                    <li key={`${ev.projectId}-${ev.seq}`} className="activity-item">
                      <div className="inbox-meta">
                        <span className="pill pill-neutral mono">#{ev.seq}</span>
                        <span className="pill pill-neutral">{ev.source}</span>
                        <span className="pill pill-lane mono">{ev.eventType}</span>
                        <span className="field-hint">
                          <Timestamp iso={ev.createdAt} />
                        </span>
                      </div>
                      <div>{ev.eventLine}</div>
                    </li>
                  ))}
                </ul>
              )}
            </div>

            <div className="ticket-subsection">
              <h3>Linked Role Messages ({detail.roleMessages.length})</h3>
              {detail.roleMessages.length === 0 ? (
                <p className="field-hint">No linked role messages.</p>
              ) : (
                <ul className="activity-list">
                  {detail.roleMessages.map((msg) => (
                    <li key={msg.id} className="activity-item">
                      <div className="inbox-meta">
                        <span className="pill pill-neutral mono">
                          {msg.fromRole} → {msg.toRole}
                        </span>
                        <span className="pill pill-neutral">{msg.status}</span>
                        <span className="field-hint">
                          <Timestamp iso={msg.createdAt} />
                        </span>
                      </div>
                      <strong>{msg.subject}</strong>
                      <div>{msg.body}</div>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </section>
        </div>

        <aside className="ticket-sidebar" aria-label="Ticket details and triage controls">
          {item.status === "quarantined" ? (
            <section className="ticket-card">
              <h2>Operational Actions</h2>
              <div className="ticket-triage-stack">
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
                <Button
                  type="button"
                  variant="primary"
                  disabled={actionBusy}
                  onClick={() => actorRef.send({ type: "RESET_QUARANTINE" })}
                >
                  Reset Quarantine Budget
                </Button>
              </div>
            </section>
          ) : null}

          <section className="ticket-card">
            <h2>Triage Controls</h2>
            <div className="ticket-triage-stack">
              <Field>
                <FieldLabel htmlFor={statusSelectId}>Status</FieldLabel>
                <Select
                  id={statusSelectId}
                  value={item.status}
                  disabled={statusSelectDisabled}
                  options={statusOptions}
                  onValueChange={(next) => {
                    if (isWorkItemStatus(next) && next !== item.status) {
                      actorRef.send({ type: "SAVE_METADATA", patch: { status: next } });
                    }
                  }}
                />
                {hasActiveLease ? (
                  <FieldDescription>
                    Status changes are blocked while an active lease is held.
                  </FieldDescription>
                ) : otherAllowedTargets.length === 0 ? (
                  <FieldDescription>
                    No manual status transitions are available from this state.
                  </FieldDescription>
                ) : null}
              </Field>

              <Field>
                <FieldLabel htmlFor={prioritySelectId}>Priority</FieldLabel>
                <Select
                  id={prioritySelectId}
                  value={String(item.priority)}
                  disabled={actionBusy}
                  options={PRIORITY_OPTIONS}
                  onValueChange={(next) => {
                    const parsed = Number.parseInt(next, 10);
                    if (Number.isInteger(parsed) && parsed !== item.priority) {
                      actorRef.send({ type: "SAVE_METADATA", patch: { priority: parsed } });
                    }
                  }}
                />
              </Field>

              <CheckboxRow
                name="isBrief"
                checked={item.isBrief}
                disabled={actionBusy}
                onCheckedChange={(checked) => {
                  if (checked !== item.isBrief) {
                    actorRef.send({ type: "SAVE_METADATA", patch: { isBrief: checked } });
                  }
                }}
              >
                Brief
              </CheckboxRow>

              <Field>
                <FieldLabel htmlFor={laneInputId}>Lane</FieldLabel>
                <div className="ticket-inline-apply">
                  <TextInput
                    id={laneInputId}
                    type="text"
                    value={laneDraft}
                    disabled={actionBusy}
                    placeholder="e.g. backend, platform"
                    onValueChange={setLaneDraft}
                  />
                  <Button
                    type="button"
                    size="sm"
                    disabled={actionBusy}
                    onClick={handleApplyLane}
                  >
                    Apply <span className="visually-hidden">lane</span>
                  </Button>
                </div>
              </Field>

              <Field>
                <FieldLabel htmlFor={labelsInputId}>Labels</FieldLabel>
                {item.labels.length > 0 ? (
                  <ul className="inline-list">
                    {item.labels.map((label) => (
                      <li key={label}>
                        <span className="pill pill-neutral">{label}</span>
                      </li>
                    ))}
                  </ul>
                ) : (
                  <p className="field-hint">No labels</p>
                )}
                <div className="ticket-inline-apply">
                  <TextInput
                    id={labelsInputId}
                    type="text"
                    value={labelsDraft}
                    disabled={actionBusy}
                    placeholder="comma-separated labels"
                    onValueChange={setLabelsDraft}
                  />
                  <Button
                    type="button"
                    size="sm"
                    disabled={actionBusy}
                    onClick={handleApplyLabels}
                  >
                    Apply <span className="visually-hidden">labels</span>
                  </Button>
                </div>
              </Field>
            </div>
          </section>

          <section className="ticket-card">
            <h2>Details &amp; Hierarchy</h2>
            <dl className="ticket-meta-list">
              <div className="ticket-meta-item">
                <dt>Permanent Link</dt>
                <dd className="ticket-inline-apply">
                  <a
                    href={buildTicketPath(item.itemKey)}
                    onClick={(e) => handleTicketLinkClick(e, item.itemKey)}
                    className="ticket-link-pill mono"
                  >
                    {buildTicketPath(item.itemKey)}
                  </a>
                  <Button
                    type="button"
                    size="sm"
                    onClick={() => void handleCopyPermalink(detail)}
                  >
                    Copy <span className="visually-hidden">permanent link</span>
                  </Button>
                </dd>
              </div>

              {detail.targetRepo ? (
                <div className="ticket-meta-item">
                  <dt>Target Repo</dt>
                  <dd className="inbox-meta">
                    <span
                      className="pill pill-provider"
                      data-provider={detail.targetRepo.provider}
                    >
                      {formatProviderDisplayName(detail.targetRepo.provider)}
                    </span>
                    <span className="mono">
                      {detail.targetRepo.owner}/{detail.targetRepo.repo}
                    </span>
                    <span className="pill pill-neutral mono">
                      {detail.targetRepo.defaultBranch}
                    </span>
                  </dd>
                </div>
              ) : null}

              {parentItem ? (
                <div className="ticket-meta-item">
                  <dt>Parent Ticket</dt>
                  <dd>
                    <a
                      href={buildTicketPath(parentItem.itemKey)}
                      onClick={(e) => handleTicketLinkClick(e, parentItem.itemKey)}
                      className="ticket-link-pill"
                    >
                      <span className="mono">{parentItem.itemKey}</span>
                      <span>{parentItem.title}</span>
                      <StatusBadge status={parentItem.status} />
                    </a>
                  </dd>
                </div>
              ) : null}

              <div className="ticket-meta-item">
                <dt>Sub-items ({detail.children.length})</dt>
                <dd>
                  {detail.children.length === 0 ? (
                    <span className="field-hint">No sub-items</span>
                  ) : (
                    <ul className="ticket-rel-list">
                      {detail.children.map((child) => (
                        <li key={child.id}>
                          <a
                            href={buildTicketPath(child.itemKey)}
                            onClick={(e) => handleTicketLinkClick(e, child.itemKey)}
                            className="ticket-link-pill"
                          >
                            <span className="mono">{child.itemKey}</span>
                            <span>{child.title}</span>
                            <StatusBadge status={child.status} />
                          </a>
                        </li>
                      ))}
                    </ul>
                  )}
                </dd>
              </div>

              <div className="ticket-meta-item">
                <dt>Creator</dt>
                <dd className="mono">{item.createdBy}</dd>
              </div>

              <div className="ticket-meta-item">
                <dt>Created</dt>
                <dd>
                  <Timestamp iso={item.createdAt} />
                </dd>
              </div>

              <div className="ticket-meta-item">
                <dt>Updated</dt>
                <dd>
                  <Timestamp iso={item.updatedAt} />
                </dd>
              </div>

              <div className="ticket-meta-item">
                <dt>Internal ID</dt>
                <dd className="mono">{item.id}</dd>
              </div>
            </dl>
          </section>

          <section className="ticket-card">
            <h2>Budget Utilization</h2>
            <div className="ticket-triage-stack">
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

          <section className="ticket-card">
            <h2>Dependencies</h2>
            <div className="ticket-triage-stack">
              <div>
                <div className="field-hint">Blocked By</div>
                {detail.blockers.length === 0 ? (
                  <p className="field-hint">No blockers</p>
                ) : (
                  <ul className="ticket-rel-list">
                    {detail.blockers.map((blocker) => (
                      <li key={blocker.id}>
                        <a
                          href={buildTicketPath(blocker.itemKey)}
                          onClick={(e) => handleTicketLinkClick(e, blocker.itemKey)}
                          className="ticket-link-pill"
                        >
                          <span className="mono">{blocker.itemKey}</span>
                          <span>{blocker.title}</span>
                          <StatusBadge status={blocker.status} />
                        </a>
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
                  <ul className="ticket-rel-list">
                    {detail.blockedItems.map((dep) => (
                      <li key={dep.id}>
                        <a
                          href={buildTicketPath(dep.itemKey)}
                          onClick={(e) => handleTicketLinkClick(e, dep.itemKey)}
                          className="ticket-link-pill"
                        >
                          <span className="mono">{dep.itemKey}</span>
                          <span>{dep.title}</span>
                          <StatusBadge status={dep.status} />
                        </a>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            </div>
          </section>

          <div className="ticket-card">
            <StatechartInspector detail={detail} />
          </div>
        </aside>
      </div>
    </div>
  );
}
