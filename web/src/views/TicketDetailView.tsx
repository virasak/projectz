import { useActorRef, useSelector } from "@xstate/react";
import { AlertCircle, ArrowLeft, CheckCircle2, Copy, Link2, Pencil, X } from "lucide-react";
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
} from "../components/StatusBadge";
import { Button } from "../components/ui/Button";
import { cx } from "../components/ui/classes";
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
      <div className="flex flex-col gap-4">
        <div>
          <a
            href={backHref}
            onClick={handleWorkspaceLinkClick}
            data-touch-target="true"
            className="inline-flex items-center gap-1.5 rounded-md border border-border-subtle bg-surface px-3 py-1.5 text-xs font-medium text-text-secondary no-underline transition-colors hover:bg-surface-muted hover:text-text-primary"
          >
            <ArrowLeft className="size-3.5 shrink-0" aria-hidden="true" />
            <span>{backLabel}</span>
          </a>
        </div>
        <section
          className="rounded-xl border border-border-subtle bg-surface p-6"
          aria-busy="true"
        >
          <h1 className="m-0 text-lg font-semibold text-text-primary">Loading {idOrKey}…</h1>
          <p className="mt-1.5 mb-0 text-sm text-text-muted">
            Fetching work item specification, verification packets, checkpoints, and statechart…
          </p>
        </section>
      </div>
    );
  }

  if (notFound) {
    return (
      <div className="flex flex-col gap-4">
        <section className="mx-auto my-8 flex w-full max-w-lg flex-col items-start gap-3 rounded-xl border border-border-subtle bg-surface p-6">
          <h1 className="m-0 text-lg font-semibold text-text-primary">Ticket Not Found</h1>
          <p className="m-0 text-sm text-text-secondary">
            No work item matching{" "}
            <code className="rounded bg-surface-muted px-1.5 py-0.5 font-mono text-xs">
              {idOrKey}
            </code>{" "}
            was found.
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
      <div className="flex flex-col gap-4">
        <div>
          <a
            href={backHref}
            onClick={handleWorkspaceLinkClick}
            data-touch-target="true"
            className="inline-flex items-center gap-1.5 rounded-md border border-border-subtle bg-surface px-3 py-1.5 text-xs font-medium text-text-secondary no-underline transition-colors hover:bg-surface-muted hover:text-text-primary"
          >
            <ArrowLeft className="size-3.5 shrink-0" aria-hidden="true" />
            <span>{backLabel}</span>
          </a>
        </div>
        <section className="flex flex-col gap-3 rounded-xl border border-border-subtle bg-surface p-6">
          <h1 className="m-0 text-lg font-semibold text-text-primary">Unable to Load Ticket</h1>
          <div
            className={cx(
              "flex items-center gap-2 rounded-lg border px-3.5 py-2.5 text-sm font-medium",
              BANNER_TONE_CLASSES.error
            )}
            data-tone="error"
            role="alert"
          >
            <AlertCircle className="size-4 shrink-0" aria-hidden="true" />
            <span>{error ?? "Failed to load work item details"}</span>
          </div>
          <div className="flex flex-wrap items-center gap-2">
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
    <div className="flex flex-col gap-5">
      <header className="flex flex-col gap-3 rounded-xl border border-border-subtle bg-surface p-5 shadow-2xs">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-3">
            <a
              href={backHref}
              onClick={handleWorkspaceLinkClick}
              data-touch-target="true"
              className="inline-flex items-center gap-1.5 rounded-md border border-border-subtle bg-canvas px-2.5 py-1.5 text-xs font-medium text-text-secondary no-underline transition-colors hover:bg-surface-muted hover:text-text-primary"
            >
              <ArrowLeft className="size-3.5 shrink-0" aria-hidden="true" />
              <span>{backLabel}</span>
            </a>

            <nav aria-label="Breadcrumbs">
              <ol className="m-0 flex list-none flex-wrap items-center gap-1.5 p-0 text-xs text-text-muted">
                <li className="inline-flex items-center gap-1.5">
                  <a
                    href={buildWorkspaceUrl({ projectKey: detail.project.key })}
                    onClick={handleWorkspaceLinkClick}
                    className="font-mono font-medium text-text-secondary no-underline hover:text-accent hover:underline"
                  >
                    {detail.project.key}
                  </a>
                </li>
                {parentItem ? (
                  <li className="inline-flex items-center gap-1.5 before:text-text-muted before:content-['/']">
                    <a
                      href={buildTicketPath(parentItem.itemKey)}
                      onClick={(e) => handleTicketLinkClick(e, parentItem.itemKey)}
                      className="font-mono font-medium text-text-secondary no-underline hover:text-accent hover:underline"
                    >
                      {parentItem.itemKey}
                    </a>
                  </li>
                ) : null}
                <li className="inline-flex items-center gap-1.5 before:text-text-muted before:content-['/']">
                  <a
                    href={buildTicketPath(item.itemKey)}
                    aria-current="page"
                    onClick={(e) => handleTicketLinkClick(e, item.itemKey)}
                    className="font-mono font-semibold text-text-primary no-underline hover:text-accent forced-colors:aria-[current=page]:underline"
                  >
                    {item.itemKey}
                  </a>
                </li>
              </ol>
            </nav>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <Button type="button" size="sm" onClick={() => void handleCopyPermalink(detail)}>
              <Link2 className="size-3.5 shrink-0" aria-hidden="true" />
              <span>Copy Link</span>
            </Button>
            <Button
              type="button"
              size="sm"
              aria-expanded={isEditingContent}
              onClick={() => (isEditingContent ? setIsEditingContent(false) : enterEditMode())}
            >
              {isEditingContent ? (
                <X className="size-3.5 shrink-0" aria-hidden="true" />
              ) : (
                <Pencil className="size-3.5 shrink-0" aria-hidden="true" />
              )}
              <span>{isEditingContent ? "Cancel Edit" : "Edit Content"}</span>
            </Button>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          <span className={cx(PILL_NEUTRAL, "font-mono")}>{item.itemKey}</span>
          <StatusBadge status={item.status} />
          <PriorityBadge priority={item.priority} />
          <span className={PILL_NEUTRAL}>{item.type}</span>
          {item.lane ? <span className={PILL_LANE}>{item.lane}</span> : null}
          {item.isBrief ? <span className={PILL_BRIEF}>Brief</span> : null}
        </div>

        <h1 className="m-0 text-xl font-semibold tracking-tight text-text-primary">
          {item.title}
        </h1>
      </header>

      {error ? (
        <div
          className={cx(
            "flex items-center gap-2 rounded-lg border px-3.5 py-2.5 text-sm font-medium",
            BANNER_TONE_CLASSES.error
          )}
          data-tone="error"
          role="alert"
        >
          <AlertCircle className="size-4 shrink-0" aria-hidden="true" />
          <span>{error}</span>
        </div>
      ) : null}

      <div className="grid grid-cols-1 items-start gap-5 lg:grid-cols-[minmax(0,1fr)_360px]">
        <div className="flex min-w-0 flex-col gap-5">
          {item.activeLeaseActorId && item.leaseExpiresAt ? (
            <section className="flex flex-col gap-2.5 rounded-xl border border-status-active-fg/30 bg-status-active-bg/30 p-4">
              <h2 className="m-0 text-xs font-semibold uppercase tracking-wider text-status-active-fg">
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
            <section className="flex flex-col gap-3 rounded-xl border border-border-subtle bg-surface p-5">
              <h2 className="m-0 text-base font-semibold text-text-primary">External Wait</h2>
              <div className="flex flex-col gap-2.5 rounded-lg border border-border-subtle bg-canvas p-3.5 text-sm">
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
                  <span className="text-xs text-text-muted">
                    <Timestamp iso={item.externalWait.pausedAt} />
                  </span>
                </div>
                <div className="text-xs text-text-muted">
                  Check command:{" "}
                  <code className="rounded bg-surface-muted px-1 py-0.5 font-mono text-text-primary">
                    {item.externalWait.checkCommand}
                  </code>
                </div>
                <div className="text-text-primary">
                  <strong>Remaining work:</strong> {item.externalWait.remainingWork}
                </div>
                <div className="flex flex-wrap gap-2">
                  <Button
                    type="button"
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

          <section className="flex flex-col gap-4 rounded-xl border border-border-subtle bg-surface p-5">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border-subtle pb-3">
              <h2 className="m-0 text-base font-semibold text-text-primary">
                Specification &amp; Acceptance Criteria
              </h2>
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
              <form className="flex flex-col gap-4" onSubmit={handleSaveContent} noValidate>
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

                <div className="flex flex-wrap items-center gap-2">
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
                  <p className="m-0 text-xs text-text-muted">No specification markdown provided.</p>
                ) : specMode === "rendered" ? (
                  <MarkdownView markdown={item.specMarkdown} />
                ) : (
                  <pre className="m-0 max-h-96 overflow-auto whitespace-pre-wrap break-words rounded-lg border border-border-subtle bg-canvas p-3.5 font-mono text-xs leading-relaxed text-text-primary">
                    {item.specMarkdown}
                  </pre>
                )}

                <div className="flex flex-col gap-2 border-t border-border-subtle pt-4">
                  <h3 className="m-0 text-sm font-semibold text-text-primary">
                    Acceptance Criteria ({item.acceptanceCriteria.length})
                  </h3>
                  {item.acceptanceCriteria.length === 0 ? (
                    <p className="m-0 text-xs text-text-muted">No acceptance criteria specified.</p>
                  ) : packet ? (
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
                          Acceptance Criteria Verification ({item.acceptanceCriteria.length})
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
                  ) : (
                    <ul className="m-0 list-disc space-y-1 pl-5 text-sm text-text-primary">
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
            <section className="flex flex-col gap-4 rounded-xl border border-border-subtle bg-surface p-5">
              <h2 className="m-0 text-base font-semibold text-text-primary">
                Verification Packet &amp; Artifacts
              </h2>

              {packetEntry?.error ? (
                <div
                  className={cx(
                    "flex items-center gap-2 rounded-lg border px-3 py-2 text-xs font-medium",
                    BANNER_TONE_CLASSES.error
                  )}
                  data-tone="error"
                  role="alert"
                >
                  <AlertCircle className="size-4 shrink-0" aria-hidden="true" />
                  <span>Failed to load R2 verification packet: {packetEntry.error}</span>
                </div>
              ) : null}

              {packet ? (
                <div className="flex flex-col gap-3">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className={cx(PILL_NEUTRAL, "font-mono")}>{packet.actorId}</span>
                    <span className={cx(PILL_NEUTRAL, "font-mono")}>
                      token #{packet.fencingToken}
                    </span>
                    <span className="text-xs text-text-muted">
                      <Timestamp iso={packet.createdAt} />
                    </span>
                  </div>

                  <div className="text-sm text-text-primary">
                    <strong>Summary:</strong> {packet.summary}
                    {packet.diffSummary ? (
                      <div className="mt-0.5 text-xs text-text-muted">{packet.diffSummary}</div>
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

                  {packet.filesChanged.length > 0 ? (
                    <div className="flex flex-col gap-1.5">
                      <div className="text-xs font-medium text-text-muted">
                        Files Changed ({packet.filesChanged.length})
                      </div>
                      <ul className="m-0 flex list-none flex-wrap gap-1.5 p-0">
                        {packet.filesChanged.map((file) => (
                          <li key={file}>
                            <span
                              className={cx(
                                "font-mono",
                                packetBoundarySet.has(file.replace(/^\.\//, ""))
                                  ? PILL_BOUNDARY
                                  : PILL_NEUTRAL
                              )}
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
                <div className="flex flex-col gap-2 border-t border-border-subtle pt-4">
                  <h3 className="m-0 text-sm font-semibold text-text-primary">
                    Artifact URIs ({detail.artifactUris.length})
                  </h3>
                  <ul className="m-0 flex list-none flex-col gap-1.5 p-0">
                    {detail.artifactUris.map((artifact) => (
                      <li
                        key={artifact.r2Key}
                        className="rounded-md border border-border-subtle bg-canvas px-3 py-2"
                      >
                        <a
                          href={artifact.uri || toArtifactHref(artifact.r2Key)}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="font-mono text-xs text-accent underline underline-offset-2"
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
            <section className="flex flex-col gap-3 rounded-xl border border-border-subtle bg-surface p-5">
              <h2 className="m-0 text-base font-semibold text-text-primary">
                Pull Requests ({detail.pullRequests.length})
              </h2>
              <ul className="m-0 flex list-none flex-col gap-2 p-0">
                {detail.pullRequests.map((pr) => {
                  const prProvider =
                    detail.targetRepo?.id === pr.repoId ? detail.targetRepo.provider : null;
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
                        <span className="text-xs text-text-muted">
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
            <section className="flex flex-col gap-4 rounded-xl border border-border-subtle bg-surface p-5">
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border-subtle pb-3">
                <h2 className="m-0 text-base font-semibold text-text-primary">
                  Review Verdicts &amp; Findings ({detail.reviewVerdicts.length} verdict
                  {detail.reviewVerdicts.length === 1 ? "" : "s"} · {detail.reviewFindings.length}{" "}
                  finding{detail.reviewFindings.length === 1 ? "" : "s"})
                </h2>
                {detail.lastReviewedSha ? (
                  <span className={cx(PILL_NEUTRAL, "font-mono")}>
                    Last reviewed SHA: {detail.lastReviewedSha.slice(0, 9)}
                  </span>
                ) : null}
              </div>

              {detail.reviewVerdicts.length > 0 ? (
                <ul className="m-0 flex list-none flex-col gap-3 p-0">
                  {detail.reviewVerdicts.map((v) => {
                    const groupedFindings = findingsByVerdictId.get(v.id) ?? [];
                    const providerModel = [v.provider, v.model].filter(Boolean).join(" / ");
                    return (
                      <li
                        key={v.id}
                        className="flex flex-col gap-2 rounded-lg border border-border-subtle bg-canvas p-3.5 text-sm"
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
                          <span className="text-xs text-text-muted">
                            <Timestamp iso={v.createdAt} />
                          </span>
                        </div>
                        {v.summary ? <div className="text-text-primary">{v.summary}</div> : null}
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
              ) : null}

              {ungroupedFindings.length > 0 ? (
                <div className="flex flex-col gap-2 border-t border-border-subtle pt-4">
                  <h3 className="m-0 text-sm font-semibold text-text-primary">
                    {detail.reviewVerdicts.length > 0
                      ? "Additional Review Findings"
                      : "Review Findings"}
                  </h3>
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
                            <span className={cx(PILL_NEUTRAL, "font-mono")}>
                              {finding.ruleName}
                            </span>
                          ) : null}
                          {finding.filePath ? (
                            <span className={cx(PILL_BOUNDARY, "font-mono")}>
                              {finding.filePath}
                              {finding.lineNumber !== null ? `:${finding.lineNumber}` : ""}
                            </span>
                          ) : null}
                          {finding.isResolved ? (
                            <span className={PILL_NEUTRAL}>Resolved</span>
                          ) : null}
                        </div>
                        <div className="text-text-primary">{finding.body}</div>
                      </li>
                    ))}
                  </ul>
                </div>
              ) : null}
            </section>
          ) : null}

          {detail.media.length > 0 ? (
            <section className="flex flex-col gap-3 rounded-xl border border-border-subtle bg-surface p-5">
              <h2 className="m-0 text-base font-semibold text-text-primary">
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

          <section className="flex flex-col gap-3 rounded-xl border border-border-subtle bg-surface p-5">
            <h2 className="m-0 text-base font-semibold text-text-primary">
              Checkpoint Timeline ({detail.checkpoints.length})
            </h2>
            {detail.checkpoints.length === 0 ? (
              <p className="m-0 text-xs text-text-muted">No checkpoints recorded yet.</p>
            ) : (
              <ol className="m-0 flex list-none flex-col gap-2.5 p-0">
                {detail.checkpoints.map((cp) => {
                  const boundarySet = new Set(
                    getTrustBoundaryMatches(cp.filesTouched, detail.project.trustBoundaryGlobs)
                  );
                  const cpArtifactHref = cp.artifactR2Key
                    ? (artifactUriByKey.get(cp.artifactR2Key) ?? toArtifactHref(cp.artifactR2Key))
                    : null;
                  return (
                    <li
                      key={cp.id}
                      className="flex flex-col gap-2 rounded-lg border border-border-subtle bg-canvas p-3.5 text-sm"
                    >
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="text-xs text-text-muted">
                          <Timestamp iso={cp.createdAt} />
                        </span>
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
                      {cp.artifactR2Key && cpArtifactHref ? (
                        <div className="text-xs text-text-muted">
                          Artifact:{" "}
                          <a
                            href={cpArtifactHref}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="font-mono text-accent underline underline-offset-2"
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
            <section className="flex flex-col gap-4 rounded-xl border border-border-subtle bg-surface p-5">
              <h2 className="m-0 text-base font-semibold text-text-primary">
                Approval Gate History ({detail.approvalGates.length})
              </h2>

              {pendingGates.length > 0 ? (
                <div className="flex flex-col gap-2.5">
                  <h3 className="m-0 text-sm font-semibold text-text-primary">
                    Pending Approval Gates ({pendingGates.length})
                  </h3>
                  {pendingGates.map((gate) => (
                    <div
                      key={gate.id}
                      className="flex flex-col gap-3 rounded-lg border border-status-approval-fg/30 bg-status-approval-bg/20 p-3.5 text-sm"
                    >
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span
                          className={cx(PILL_BASE, STATUS_PILL_CLASSES.awaiting_human_approval)}
                          data-status="awaiting_human_approval"
                        >
                          Pending
                        </span>
                        <span className={PILL_BOUNDARY}>{gate.gateType}</span>
                        <span className={cx(PILL_NEUTRAL, "font-mono")}>
                          Requested by {gate.requestedBy}
                        </span>
                        <span className="text-xs text-text-muted">
                          <Timestamp iso={gate.createdAt} />
                        </span>
                      </div>
                      <p className="m-0 text-text-primary">{gate.reason}</p>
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
                      <div className="flex flex-wrap gap-2">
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
                          <CheckCircle2 className="size-4 shrink-0" aria-hidden="true" />
                          <span>Approve Gate</span>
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
                <div className="flex flex-col gap-2 border-t border-border-subtle pt-4">
                  <h3 className="m-0 text-sm font-semibold text-text-primary">
                    Decided Gates ({decidedGates.length})
                  </h3>
                  <ul className="m-0 flex list-none flex-col gap-2 p-0">
                    {decidedGates.map((gate) => {
                      const gateStyle = GATE_STATUS_STYLE[gate.status];
                      return (
                        <li
                          key={gate.id}
                          className="flex flex-col gap-1.5 rounded-lg border border-border-subtle bg-canvas p-3 text-sm"
                        >
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span
                              className={cx(PILL_BASE, STATUS_PILL_CLASSES[gateStyle])}
                              data-status={gateStyle}
                            >
                              {gate.status}
                            </span>
                            <span className={PILL_BOUNDARY}>{gate.gateType}</span>
                            <span className={cx(PILL_NEUTRAL, "font-mono")}>
                              Requested by {gate.requestedBy}
                            </span>
                            {gate.decidedBy ? (
                              <span className={cx(PILL_NEUTRAL, "font-mono")}>
                                Decided by {gate.decidedBy}
                              </span>
                            ) : null}
                          </div>
                          <div className="text-text-primary">{gate.reason}</div>
                          {gate.decisionNote ? (
                            <div className="text-xs text-text-muted">Note: {gate.decisionNote}</div>
                          ) : null}
                          <div className="flex flex-wrap gap-2 text-xs text-text-muted">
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
                      );
                    })}
                  </ul>
                </div>
              ) : null}
            </section>
          ) : null}

          <section className="flex flex-col gap-4 rounded-xl border border-border-subtle bg-surface p-5">
            <h2 className="m-0 text-base font-semibold text-text-primary">
              Activity &amp; Role Messages
            </h2>

            <div className="flex flex-col gap-2">
              <h3 className="m-0 text-sm font-semibold text-text-primary">
                Project Events ({detail.events.length})
              </h3>
              {detail.events.length === 0 ? (
                <p className="m-0 text-xs text-text-muted">
                  No project events recorded for this ticket.
                </p>
              ) : (
                <ul className="m-0 flex list-none flex-col gap-2 p-0">
                  {detail.events.map((ev) => (
                    <li
                      key={`${ev.projectId}-${ev.seq}`}
                      className="flex flex-col gap-1 rounded-lg border border-border-subtle bg-canvas p-3 text-sm"
                    >
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className={cx(PILL_NEUTRAL, "font-mono")}>#{ev.seq}</span>
                        <span className={PILL_NEUTRAL}>{ev.source}</span>
                        <span className={cx(PILL_LANE, "font-mono")}>{ev.eventType}</span>
                        <span className="text-xs text-text-muted">
                          <Timestamp iso={ev.createdAt} />
                        </span>
                      </div>
                      <div className="text-text-primary">{ev.eventLine}</div>
                    </li>
                  ))}
                </ul>
              )}
            </div>

            <div className="flex flex-col gap-2 border-t border-border-subtle pt-4">
              <h3 className="m-0 text-sm font-semibold text-text-primary">
                Linked Role Messages ({detail.roleMessages.length})
              </h3>
              {detail.roleMessages.length === 0 ? (
                <p className="m-0 text-xs text-text-muted">No linked role messages.</p>
              ) : (
                <ul className="m-0 flex list-none flex-col gap-2 p-0">
                  {detail.roleMessages.map((msg) => (
                    <li
                      key={msg.id}
                      className="flex flex-col gap-1 rounded-lg border border-border-subtle bg-canvas p-3 text-sm"
                    >
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className={cx(PILL_NEUTRAL, "font-mono")}>
                          {msg.fromRole} → {msg.toRole}
                        </span>
                        <span className={PILL_NEUTRAL}>{msg.status}</span>
                        <span className="text-xs text-text-muted">
                          <Timestamp iso={msg.createdAt} />
                        </span>
                      </div>
                      <strong className="font-semibold text-text-primary">{msg.subject}</strong>
                      <div className="text-text-secondary">{msg.body}</div>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </section>
        </div>

        <aside
          className="flex flex-col gap-4 lg:sticky lg:top-28"
          aria-label="Ticket details and triage controls"
        >
          {item.status === "quarantined" ? (
            <section className="flex flex-col gap-3 rounded-xl border border-status-quarantine-fg/30 bg-surface p-4">
              <h2 className="m-0 text-sm font-semibold text-status-quarantine-fg">
                Operational Actions
              </h2>
              <div className="flex flex-col gap-3">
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

          <section className="flex flex-col gap-3 rounded-xl border border-border-subtle bg-surface p-4">
            <h2 className="m-0 text-sm font-semibold text-text-primary">Triage Controls</h2>
            <div className="flex flex-col gap-3">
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
                <div className="flex items-center gap-2">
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
                    Apply <span className="sr-only">lane</span>
                  </Button>
                </div>
              </Field>

              <Field>
                <FieldLabel htmlFor={labelsInputId}>Labels</FieldLabel>
                {item.labels.length > 0 ? (
                  <ul className="m-0 flex list-none flex-wrap gap-1.5 p-0">
                    {item.labels.map((label) => (
                      <li key={label}>
                        <span className={PILL_NEUTRAL}>{label}</span>
                      </li>
                    ))}
                  </ul>
                ) : (
                  <p className="m-0 text-xs text-text-muted">No labels</p>
                )}
                <div className="flex items-center gap-2">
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
                    Apply <span className="sr-only">labels</span>
                  </Button>
                </div>
              </Field>
            </div>
          </section>

          <section className="flex flex-col gap-3 rounded-xl border border-border-subtle bg-surface p-4">
            <h2 className="m-0 text-sm font-semibold text-text-primary">Details &amp; Hierarchy</h2>
            <dl className="m-0 flex flex-col gap-3 text-xs">
              <div className="flex flex-col gap-1">
                <dt className="font-medium text-text-muted">Permanent Link</dt>
                <dd className="m-0 flex items-center gap-2">
                  <a
                    href={buildTicketPath(item.itemKey)}
                    onClick={(e) => handleTicketLinkClick(e, item.itemKey)}
                    data-touch-target="true"
                    className="inline-flex min-w-0 flex-1 items-center truncate rounded-md border border-border-subtle bg-canvas px-2.5 py-1 font-mono text-xs text-accent no-underline hover:border-border-strong forced-colors:border-[ButtonBorder]"
                  >
                    {buildTicketPath(item.itemKey)}
                  </a>
                  <Button
                    type="button"
                    size="sm"
                    onClick={() => void handleCopyPermalink(detail)}
                  >
                    <Copy className="size-3.5 shrink-0" aria-hidden="true" />
                    <span>
                      Copy <span className="sr-only">permanent link</span>
                    </span>
                  </Button>
                </dd>
              </div>

              {detail.targetRepo ? (
                <div className="flex flex-col gap-1">
                  <dt className="font-medium text-text-muted">Target Repo</dt>
                  <dd className="m-0 flex flex-wrap items-center gap-1.5">
                    <span
                      className={cx(PILL_BASE, getProviderPillClass(detail.targetRepo.provider))}
                      data-provider={detail.targetRepo.provider}
                    >
                      {formatProviderDisplayName(detail.targetRepo.provider)}
                    </span>
                    <span className="font-mono text-text-primary">
                      {detail.targetRepo.owner}/{detail.targetRepo.repo}
                    </span>
                    <span className={cx(PILL_NEUTRAL, "font-mono")}>
                      {detail.targetRepo.defaultBranch}
                    </span>
                  </dd>
                </div>
              ) : null}

              {parentItem ? (
                <div className="flex flex-col gap-1">
                  <dt className="font-medium text-text-muted">Parent Ticket</dt>
                  <dd className="m-0">
                    <a
                      href={buildTicketPath(parentItem.itemKey)}
                      onClick={(e) => handleTicketLinkClick(e, parentItem.itemKey)}
                      data-touch-target="true"
                      className="flex flex-wrap items-center gap-1.5 rounded-md border border-border-subtle bg-canvas px-2.5 py-1.5 text-text-primary no-underline hover:border-border-strong forced-colors:border-[ButtonBorder]"
                    >
                      <span className="font-mono font-semibold">{parentItem.itemKey}</span>
                      <span className="min-w-0 flex-1 truncate">{parentItem.title}</span>
                      <StatusBadge status={parentItem.status} />
                    </a>
                  </dd>
                </div>
              ) : null}

              <div className="flex flex-col gap-1">
                <dt className="font-medium text-text-muted">Sub-items ({detail.children.length})</dt>
                <dd className="m-0">
                  {detail.children.length === 0 ? (
                    <span className="text-text-muted">No sub-items</span>
                  ) : (
                    <ul className="m-0 flex list-none flex-col gap-1.5 p-0">
                      {detail.children.map((child) => (
                        <li key={child.id}>
                          <a
                            href={buildTicketPath(child.itemKey)}
                            onClick={(e) => handleTicketLinkClick(e, child.itemKey)}
                            data-touch-target="true"
                            className="flex flex-wrap items-center gap-1.5 rounded-md border border-border-subtle bg-canvas px-2.5 py-1.5 text-text-primary no-underline hover:border-border-strong forced-colors:border-[ButtonBorder]"
                          >
                            <span className="font-mono font-semibold">{child.itemKey}</span>
                            <span className="min-w-0 flex-1 truncate">{child.title}</span>
                            <StatusBadge status={child.status} />
                          </a>
                        </li>
                      ))}
                    </ul>
                  )}
                </dd>
              </div>

              <div className="flex flex-col gap-0.5">
                <dt className="font-medium text-text-muted">Creator</dt>
                <dd className="m-0 font-mono text-text-primary">{item.createdBy}</dd>
              </div>

              <div className="flex flex-col gap-0.5">
                <dt className="font-medium text-text-muted">Created</dt>
                <dd className="m-0 text-text-secondary">
                  <Timestamp iso={item.createdAt} />
                </dd>
              </div>

              <div className="flex flex-col gap-0.5">
                <dt className="font-medium text-text-muted">Updated</dt>
                <dd className="m-0 text-text-secondary">
                  <Timestamp iso={item.updatedAt} />
                </dd>
              </div>

              <div className="flex flex-col gap-0.5">
                <dt className="font-medium text-text-muted">Internal ID</dt>
                <dd className="m-0 break-all font-mono text-text-secondary">{item.id}</dd>
              </div>
            </dl>
          </section>

          <section className="flex flex-col gap-3 rounded-xl border border-border-subtle bg-surface p-4">
            <h2 className="m-0 text-sm font-semibold text-text-primary">Budget Utilization</h2>
            <div className="flex flex-col gap-3">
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

          <section className="flex flex-col gap-3 rounded-xl border border-border-subtle bg-surface p-4">
            <h2 className="m-0 text-sm font-semibold text-text-primary">Dependencies</h2>
            <div className="flex flex-col gap-3">
              <div className="flex flex-col gap-1.5">
                <div className="text-xs font-medium text-text-muted">Blocked By</div>
                {detail.blockers.length === 0 ? (
                  <p className="m-0 text-xs text-text-muted">No blockers</p>
                ) : (
                  <ul className="m-0 flex list-none flex-col gap-1.5 p-0">
                    {detail.blockers.map((blocker) => (
                      <li key={blocker.id}>
                        <a
                          href={buildTicketPath(blocker.itemKey)}
                          onClick={(e) => handleTicketLinkClick(e, blocker.itemKey)}
                          data-touch-target="true"
                          className="flex flex-wrap items-center gap-1.5 rounded-md border border-border-subtle bg-canvas px-2.5 py-1.5 text-xs text-text-primary no-underline hover:border-border-strong forced-colors:border-[ButtonBorder]"
                        >
                          <span className="font-mono font-semibold">{blocker.itemKey}</span>
                          <span className="min-w-0 flex-1 truncate">{blocker.title}</span>
                          <StatusBadge status={blocker.status} />
                        </a>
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
                  <ul className="m-0 flex list-none flex-col gap-1.5 p-0">
                    {detail.blockedItems.map((dep) => (
                      <li key={dep.id}>
                        <a
                          href={buildTicketPath(dep.itemKey)}
                          onClick={(e) => handleTicketLinkClick(e, dep.itemKey)}
                          data-touch-target="true"
                          className="flex flex-wrap items-center gap-1.5 rounded-md border border-border-subtle bg-canvas px-2.5 py-1.5 text-xs text-text-primary no-underline hover:border-border-strong forced-colors:border-[ButtonBorder]"
                        >
                          <span className="font-mono font-semibold">{dep.itemKey}</span>
                          <span className="min-w-0 flex-1 truncate">{dep.title}</span>
                          <StatusBadge status={dep.status} />
                        </a>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            </div>
          </section>

          <StatechartInspector detail={detail} />
        </aside>
      </div>
    </div>
  );
}
