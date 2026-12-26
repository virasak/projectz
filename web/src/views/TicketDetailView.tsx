import { useActor } from "@xstate/solid";
import {
  createEffect,
  createMemo,
  createStore,
  createUniqueId,
  For,
  Match,
  onSettled,
  Show,
  Switch,
  untrack,
} from "solid-js";
import {
  ALL_WORK_ITEM_STATUSES,
  createSnapshotFromWorkItem,
  getWorkItemCapabilities,
  hasAction,
  isActionEnabled,
  isSpecComplete,
  WORK_ITEM_STATUS_META,
} from "../../../src/domain/state-machine";
import {
  type ApprovalGateRecord,
  formatPrLabel,
  formatProviderDisplayName,
  getTrustBoundaryMatches,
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
  STATUS_PILL_CLASSES,
  StatusBadge,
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
  AlertCircle,
  ArrowLeft,
  CheckCircle2,
  Copy,
  Link2,
  Pencil,
  X,
} from "../components/ui/icons";
import { SegmentedControl, type SegmentedOption } from "../components/ui/SegmentedControl";
import { Select, type SelectOption } from "../components/ui/Select";
import { toast } from "../components/ui/Toast";
import { copyTextToClipboard } from "../lib/clipboard";
import { createNowClock } from "../lib/clock";
import { createKeyedStore } from "../lib/stores";
import { ticketPageMachine } from "../machines/ticketPageMachine";
import {
  buildTicketPath,
  buildTicketPermalink,
  buildWorkspaceUrl,
  isPlainLeftClick,
  isSafeLinkUrl,
  toArtifactHref,
} from "../router";

export interface TicketDetailViewProps {
  idOrKey: string;
  canWriteTasks?: boolean;
  canApproveGates?: boolean;
  refreshNonce: number;
  backLabel: string;
  backHref: string;
  onNavigateWorkspace: () => void;
  onNavigateTicket: (itemKey: string, options?: { replace?: boolean }) => void;
  onTicketLoaded: (detail: WorkItemDetail) => void;
  onMutated: (message: string) => Promise<void> | void;
}

type SpecViewMode = "rendered" | "raw";

interface TicketEditorState {
  specMode: SpecViewMode;
  editing: boolean;
  title: string;
  spec: string;
  criteria: string;
  touched: {
    title: boolean;
    spec: boolean;
  };
}

interface TicketMetadataDraftState {
  lane: string;
  labels: string;
}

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

function Timestamp(props: { iso: string }) {
  return (
    <time datetime={props.iso} title={props.iso}>
      {formatTimestamp(props.iso)}
    </time>
  );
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

export function TicketDetailView(props: TicketDetailViewProps) {
  const canWriteTasks = () => props.canWriteTasks !== false;
  const canApproveGates = () => props.canApproveGates !== false;
  const [snapshot, send, actorRef] = useActor(ticketPageMachine);
  const criteriaCaptionId = createUniqueId();
  const commandsCaptionId = createUniqueId();
  const statusSelectId = createUniqueId();
  const prioritySelectId = createUniqueId();
  const laneInputId = createUniqueId();
  const labelsInputId = createUniqueId();

  const [editor, setEditor] = createStore<TicketEditorState>({
    specMode: "rendered",
    editing: false,
    title: "",
    spec: "",
    criteria: "",
    touched: {
      title: false,
      spec: false,
    },
  });

  const detail = () => snapshot.context.detail;
  const nowMs = createNowClock(() => Boolean(detail()?.workItem.leaseExpiresAt));
  const loadedItemId = createMemo(() => detail()?.workItem.id ?? "");
  const serverLane = createMemo(() => detail()?.workItem.lane ?? "");
  const serverLabels = createMemo(() => detail()?.workItem.labels.join(", ") ?? "");
  const metadataKey = createMemo(() => `${loadedItemId()}\0${serverLane()}\0${serverLabels()}`);
  const [metadataDraft, setMetadataDraft] = createKeyedStore<TicketMetadataDraftState>(
    metadataKey,
    () => ({
      lane: serverLane(),
      labels: serverLabels(),
    })
  );
  const packetEntry = () => snapshot.context.packetEntry;
  const error = () => snapshot.context.error;
  const decisionNote = () => snapshot.context.decisionNote;
  const maxTurnsInput = () => snapshot.context.maxTurnsInput;
  const maxCostInput = () => snapshot.context.maxCostInput;
  const loading = () => snapshot.matches("loading");
  const notFound = () => snapshot.matches("notFound");
  const loadError = () => snapshot.matches("error");
  const savingContent = () => snapshot.matches("savingContent");
  const actionBusy = () =>
    snapshot.matches("savingContent") ||
    snapshot.matches("savingMetadata") ||
    snapshot.matches("submittingGateDecision") ||
    snapshot.matches("resettingQuarantine") ||
    snapshot.matches("resumingExternal");

  let pendingContentSave = false;
  let loadedWorkItemId: string | null = null;
  let titleInputRef: HTMLInputElement | undefined;
  let specInputRef: HTMLTextAreaElement | undefined;

  onSettled(() => {
    const subLoaded = actorRef.on("LOADED", (event) => {
      props.onTicketLoaded(event.detail);
      if (pendingContentSave) {
        pendingContentSave = false;
        setEditor((draft) => {
          draft.editing = false;
        });
      }
      if (loadedWorkItemId !== null && loadedWorkItemId !== event.detail.workItem.id) {
        setEditor((draft) => {
          draft.editing = false;
          draft.specMode = "rendered";
        });
      }
      loadedWorkItemId = event.detail.workItem.id;
      if (props.idOrKey !== event.detail.workItem.itemKey) {
        props.onNavigateTicket(event.detail.workItem.itemKey, { replace: true });
      }
    });
    const subMutated = actorRef.on("MUTATED", (event) => {
      void props.onMutated(event.message);
    });
    const subError = actorRef.on("NOTIFY_ERROR", (event) => {
      pendingContentSave = false;
      toast.error(event.title, { description: event.description });
    });
    return () => {
      subLoaded.unsubscribe();
      subMutated.unsubscribe();
      subError.unsubscribe();
    };
  });

  createEffect(
    () => props.idOrKey,
    (idOrKey) => {
      const loadedItem = untrack(() => detail()?.workItem);
      if (loadedItem && loadedItem.itemKey !== idOrKey && loadedItem.id !== idOrKey) {
        setEditor((draft) => {
          draft.editing = false;
        });
      }
      send({ type: "LOAD", idOrKey });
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
      send({ type: "REFRESH", idOrKey: props.idOrKey });
    }
  );

  const handleWorkspaceLinkClick = (event: MouseEvent) => {
    if (isPlainLeftClick(event)) {
      event.preventDefault();
      props.onNavigateWorkspace();
    }
  };

  const handleTicketLinkClick = (event: MouseEvent, targetKey: string) => {
    if (isPlainLeftClick(event)) {
      event.preventDefault();
      props.onNavigateTicket(targetKey);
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

  const derived = createMemo(() => {
    const currentDetail = detail();
    if (!currentDetail) {
      return null;
    }
    const item = currentDetail.workItem;
    const packet = packetEntry()?.packet ?? null;
    const packetBoundarySet = packet
      ? new Set(
          getTrustBoundaryMatches(packet.filesChanged, currentDetail.project.trustBoundaryGlobs)
        )
      : new Set<string>();
    const { findingsByVerdictId, ungroupedFindings } = groupReviewFindings(currentDetail);
    const pendingGates = currentDetail.approvalGates.filter((g) => g.status === "pending");
    const decidedGates = currentDetail.approvalGates.filter((g) => g.status !== "pending");
    const artifactUriByKey = new Map(currentDetail.artifactUris.map((u) => [u.r2Key, u.uri]));

    const allTestsPassed =
      packet !== null && packet.testsRun.length > 0 && packet.testsRun.every((test) => test.passed);
    const hasBlockingFinding = currentDetail.reviewFindings.some(
      (f) =>
        !f.isResolved &&
        (f.verdict === "changes_requested" || f.severity === "error" || f.severity === "critical")
    );

    const machineSnap = createSnapshotFromWorkItem({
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
      trustBoundaryGlobs: currentDetail.project.trustBoundaryGlobs,
    });

    const caps = getWorkItemCapabilities(machineSnap, {
      nowMs: nowMs(),
      specComplete: isSpecComplete(item),
      permissions: { canWriteTasks: canWriteTasks() },
    });
    const otherAllowedTargets = caps.statusTargets;
    const statusOptions: SelectOption[] = Array.from(new Set([item.status, ...otherAllowedTargets])).map(
      (status) => ({
        value: status,
        label: WORK_ITEM_STATUS_META[status].label,
      })
    );
    const hasActiveLease = caps.hasActiveLease;
    const statusSelectDisabled =
      !canWriteTasks() ||
      actionBusy() ||
      otherAllowedTargets.length === 0 ||
      hasActiveLease;

    return {
      detail: currentDetail,
      item,
      parentItem: currentDetail.parent,
      packet,
      packetBoundarySet,
      findingsByVerdictId,
      ungroupedFindings,
      pendingGates,
      decidedGates,
      artifactUriByKey,
      allTestsPassed,
      hasBlockingFinding,
      statusOptions,
      hasActiveLease,
      actions: caps.actions,
      otherAllowedTargets,
      statusSelectDisabled,
    };
  });

  const titleInvalid = () => editor.touched.title && editor.title.trim().length === 0;
  const specInvalid = () => editor.touched.spec && editor.spec.trim().length === 0;

  const enterEditMode = () => {
    if (!canWriteTasks()) return;
    const item = detail()?.workItem;
    if (!item) return;
    setEditor((draft) => {
      draft.title = item.title;
      draft.spec = item.specMarkdown;
      draft.criteria = item.acceptanceCriteria.join("\n");
      draft.touched.title = false;
      draft.touched.spec = false;
      draft.editing = true;
    });
  };

  const handleSaveContent = (event: SubmitEvent) => {
    event.preventDefault();
    if (!canWriteTasks()) return;
    setEditor((draft) => {
      draft.touched.title = true;
      draft.touched.spec = true;
    });

    const trimmedTitle = editor.title.trim();
    const trimmedSpec = editor.spec.trim();
    if (trimmedTitle.length === 0) {
      titleInputRef?.focus();
      return;
    }
    if (trimmedSpec.length === 0) {
      specInputRef?.focus();
      return;
    }

    const acceptanceCriteria = editor.criteria
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.length > 0);

    pendingContentSave = true;
    send({
      type: "SAVE_CONTENT",
      title: trimmedTitle,
      specMarkdown: trimmedSpec,
      acceptanceCriteria,
    });
  };

  const handleApplyLane = () => {
    if (!canWriteTasks()) return;
    const trimmed = metadataDraft.lane.trim();
    send({
      type: "SAVE_METADATA",
      patch: { lane: trimmed.length > 0 ? trimmed : null },
    });
  };

  const handleApplyLabels = () => {
    if (!canWriteTasks()) return;
    const labels = metadataDraft.labels
      .split(",")
      .map((label) => label.trim())
      .filter((label) => label.length > 0);
    send({
      type: "SAVE_METADATA",
      patch: { labels },
    });
  };

  return (
    <Switch>
      <Match when={loading() && !detail()}>
        <div class="flex flex-col gap-4">
          <div>
            <a
              href={props.backHref}
              onClick={handleWorkspaceLinkClick}
              data-touch-target="true"
              class="inline-flex items-center gap-1.5 rounded-md border border-border-subtle bg-surface px-3 py-1.5 text-xs font-medium text-text-secondary no-underline transition-colors hover:bg-surface-muted hover:text-text-primary"
            >
              <ArrowLeft class="size-3.5 shrink-0" aria-hidden="true" />
              <span>{props.backLabel}</span>
            </a>
          </div>
          <section class="rounded-xl border border-border-subtle bg-surface p-6" aria-busy="true">
            <h1 class="m-0 text-lg font-semibold text-text-primary">Loading {props.idOrKey}…</h1>
            <p class="mt-1.5 mb-0 text-sm text-text-muted">
              Fetching work item specification, verification packets, checkpoints, and statechart…
            </p>
          </section>
        </div>
      </Match>

      <Match when={notFound()}>
        <div class="flex flex-col gap-4">
          <section class="mx-auto my-8 flex w-full max-w-lg flex-col items-start gap-3 rounded-xl border border-border-subtle bg-surface p-6">
            <h1 class="m-0 text-lg font-semibold text-text-primary">Ticket Not Found</h1>
            <p class="m-0 text-sm text-text-secondary">
              No work item matching{" "}
              <code class="rounded bg-surface-muted px-1.5 py-0.5 font-mono text-xs">
                {props.idOrKey}
              </code>{" "}
              was found.
            </p>
            <Button
              variant="primary"
              render={(renderProps) => (
                <a {...renderProps} href={props.backHref} onClick={handleWorkspaceLinkClick}>
                  Return to Workspace
                </a>
              )}
            />
          </section>
        </div>
      </Match>

      <Match when={(loadError() || Boolean(error())) && !detail()}>
        <div class="flex flex-col gap-4">
          <div>
            <a
              href={props.backHref}
              onClick={handleWorkspaceLinkClick}
              data-touch-target="true"
              class="inline-flex items-center gap-1.5 rounded-md border border-border-subtle bg-surface px-3 py-1.5 text-xs font-medium text-text-secondary no-underline transition-colors hover:bg-surface-muted hover:text-text-primary"
            >
              <ArrowLeft class="size-3.5 shrink-0" aria-hidden="true" />
              <span>{props.backLabel}</span>
            </a>
          </div>
          <section class="flex flex-col gap-4 rounded-xl border border-border-subtle bg-surface p-6">
            <h1 class="m-0 text-lg font-semibold text-text-primary">Unable to Load Ticket</h1>
            <div
              class={cx(
                "flex items-center gap-2 rounded-lg border px-3.5 py-2.5 text-sm font-medium",
                BANNER_TONE_CLASSES.error
              )}
              data-tone="error"
              role="alert"
            >
              <AlertCircle class="size-4 shrink-0" aria-hidden="true" />
              <span>{error() ?? "Failed to load work item details"}</span>
            </div>
            <div class="flex flex-wrap gap-2">
              <Button
                variant="primary"
                onClick={() => send({ type: "REFRESH", idOrKey: props.idOrKey })}
              >
                Retry
              </Button>
              <Button
                render={(renderProps) => (
                  <a {...renderProps} href={props.backHref} onClick={handleWorkspaceLinkClick}>
                    Return to Workspace
                  </a>
                )}
              />
            </div>
          </section>
        </div>
      </Match>

      <Match when={derived()}>
        {(d) => {
          const item = () => d().item;
          const parentItem = () => d().parentItem;
          const packet = () => d().packet;
          return (
            <div class="flex flex-col gap-5">
              <header class="flex flex-col gap-3 rounded-xl border border-border-subtle bg-surface p-4 shadow-2xs sm:p-5">
                <div class="flex flex-wrap items-center justify-between gap-3">
                  <div class="flex flex-wrap items-center gap-3">
                    <a
                      href={props.backHref}
                      onClick={handleWorkspaceLinkClick}
                      data-touch-target="true"
                      class="inline-flex items-center gap-1.5 rounded-md border border-border-subtle bg-canvas px-2.5 py-1.5 text-xs font-medium text-text-secondary no-underline transition-colors hover:bg-surface-muted hover:text-text-primary"
                    >
                      <ArrowLeft class="size-3.5 shrink-0" aria-hidden="true" />
                      <span>{props.backLabel}</span>
                    </a>

                    <nav aria-label="Breadcrumbs">
                      <ol class="m-0 flex list-none flex-wrap items-center gap-1.5 p-0 text-xs text-text-muted">
                        <li class="inline-flex items-center gap-1.5">
                          <a
                            href={buildWorkspaceUrl({ projectKey: d().detail.project.key })}
                            onClick={handleWorkspaceLinkClick}
                            class="font-mono font-medium text-text-secondary no-underline hover:text-accent hover:underline"
                          >
                            {d().detail.project.key}
                          </a>
                        </li>
                        <Show when={parentItem()}>
                          {(parent) => (
                            <li class="inline-flex items-center gap-1.5 before:text-text-muted before:content-['/']">
                              <a
                                href={buildTicketPath(parent().itemKey)}
                                onClick={(e) => handleTicketLinkClick(e, parent().itemKey)}
                                class="font-mono font-medium text-text-secondary no-underline hover:text-accent hover:underline"
                              >
                                {parent().itemKey}
                              </a>
                            </li>
                          )}
                        </Show>
                        <li class="inline-flex items-center gap-1.5 before:text-text-muted before:content-['/']">
                          <a
                            href={buildTicketPath(item().itemKey)}
                            aria-current="page"
                            onClick={(e) => handleTicketLinkClick(e, item().itemKey)}
                            class="font-mono font-semibold text-text-primary no-underline hover:text-accent forced-colors:aria-[current=page]:underline"
                          >
                            {item().itemKey}
                          </a>
                        </li>
                      </ol>
                    </nav>
                  </div>

                  <div class="flex flex-wrap items-center gap-2">
                    <Button
                      type="button"
                      size="sm"
                      onClick={() => void handleCopyPermalink(d().detail)}
                    >
                      <Link2 class="size-3.5 shrink-0" aria-hidden="true" />
                      <span>Copy Link</span>
                    </Button>
                    <Show when={canWriteTasks()}>
                      <Button
                        type="button"
                        size="sm"
                        aria-expanded={editor.editing ? "true" : "false"}
                        onClick={() =>
                          editor.editing
                            ? setEditor((draft) => {
                                draft.editing = false;
                              })
                            : enterEditMode()
                        }
                      >
                        <Show
                          when={editor.editing}
                          fallback={<Pencil class="size-3.5 shrink-0" aria-hidden="true" />}
                        >
                          <X class="size-3.5 shrink-0" aria-hidden="true" />
                        </Show>
                        <span>{editor.editing ? "Cancel Edit" : "Edit Content"}</span>
                      </Button>
                    </Show>
                  </div>
                </div>

                <div class="flex flex-wrap items-center gap-1.5">
                  <span class={cx(PILL_NEUTRAL, "font-mono")}>{item().itemKey}</span>
                  <StatusBadge status={item().status} />
                  <PriorityBadge priority={item().priority} />
                  <span class={PILL_NEUTRAL}>{item().type}</span>
                  <Show when={item().lane}>
                    {(lane) => <span class={PILL_LANE}>{lane()}</span>}
                  </Show>
                  <Show when={item().isBrief}>
                    <span class={PILL_BRIEF}>Brief</span>
                  </Show>
                </div>

                <h1 class="m-0 text-xl font-semibold tracking-tight text-text-primary">
                  {item().title}
                </h1>
              </header>

              <Show when={error()}>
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

              <div class="grid grid-cols-1 items-start gap-5 lg:grid-cols-[minmax(0,1fr)_360px]">
                <div class="flex min-w-0 flex-col gap-5">
                  <Show when={item().activeLeaseActorId && item().leaseExpiresAt}>
                    <section class="flex flex-col gap-2.5 rounded-xl border border-status-active-fg/30 bg-status-active-bg/30 p-4">
                      <h2 class="m-0 text-xs font-semibold uppercase tracking-wider text-status-active-fg">
                        Active Lease
                      </h2>
                      <div class="flex flex-wrap items-center gap-2">
                        <LeaseCountdown
                          actorId={item().activeLeaseActorId}
                          expiresAt={item().leaseExpiresAt}
                          nowMs={nowMs()}
                        />
                        <span class={cx(PILL_NEUTRAL, "font-mono")}>
                          Fencing token #{item().activeFencingToken}
                        </span>
                      </div>
                    </section>
                  </Show>

                  <Show when={hasAction(d().actions, "RESUME_FROM_EXTERNAL") && item().externalWait}>
                    {(wait) => (
                      <section class="flex flex-col gap-3 rounded-xl border border-border-subtle bg-surface p-4 sm:p-5">
                        <h2 class="m-0 text-base font-semibold text-text-primary">External Wait</h2>
                        <div class="flex flex-col gap-2.5 rounded-lg border border-border-subtle bg-canvas p-3.5 text-sm">
                          <div class="flex flex-wrap items-center gap-1.5">
                            <span class={cx(PILL_NEUTRAL, "font-mono")}>
                              Ref: {wait().externalRef}
                            </span>
                            <Show when={wait().gitHeadSha}>
                              {(sha) => (
                                <span class={cx(PILL_NEUTRAL, "font-mono")}>
                                  SHA: {sha().slice(0, 9)}
                                </span>
                              )}
                            </Show>
                            <span class={cx(PILL_NEUTRAL, "font-mono")}>
                              Paused by {wait().actorId}
                            </span>
                            <span class="text-xs text-text-muted">
                              <Timestamp iso={wait().pausedAt} />
                            </span>
                          </div>
                          <div class="text-xs text-text-muted">
                            Check command:{" "}
                            <code class="rounded bg-surface-muted px-1 py-0.5 font-mono text-text-primary">
                              {wait().checkCommand}
                            </code>
                          </div>
                          <div class="text-text-primary">
                            <strong>Remaining work:</strong> {wait().remainingWork}
                          </div>
                          <Show
                            when={canWriteTasks() && isActionEnabled(d().actions, "RESUME_FROM_EXTERNAL")}
                            fallback={
                              <Show when={!canWriteTasks()}>
                                <div
                                  class={cx(
                                    "flex items-center gap-2 rounded-lg border px-3 py-2 text-xs",
                                    BANNER_TONE_CLASSES.info
                                  )}
                                  role="status"
                                  data-scope-note="tasks:write"
                                >
                                  <AlertCircle class="size-3.5 shrink-0" aria-hidden="true" />
                                  <span>
                                    Read-only mode: your actor lacks{" "}
                                    <code class="font-mono">tasks:write</code> scope. External wait
                                    cannot be resumed.
                                  </span>
                                </div>
                              </Show>
                            }
                          >
                            <div class="flex flex-wrap gap-2">
                              <Button
                                type="button"
                                variant="primary"
                                size="sm"
                                disabled={actionBusy()}
                                onClick={() => send({ type: "RESUME_EXTERNAL" })}
                              >
                                Resume to Ready
                              </Button>
                            </div>
                          </Show>
                        </div>
                      </section>
                    )}
                  </Show>

                  <section class="flex flex-col gap-4 rounded-xl border border-border-subtle bg-surface p-4 sm:p-5">
                    <div class="flex flex-wrap items-center justify-between gap-2 border-b border-border-subtle pb-3">
                      <h2 class="m-0 text-base font-semibold text-text-primary">
                        Specification &amp; Acceptance Criteria
                      </h2>
                      <Show when={!(canWriteTasks() && editor.editing)}>
                        <SegmentedControl
                          ariaLabel="Specification view mode"
                          value={editor.specMode}
                          onValueChange={(mode) =>
                            setEditor((draft) => {
                              draft.specMode = mode;
                            })
                          }
                          options={SPEC_MODE_OPTIONS}
                        />
                      </Show>
                    </div>

                    <Show
                      when={canWriteTasks() && editor.editing}
                      fallback={
                        <>
                          <Show
                            when={item().specMarkdown.trim().length > 0}
                            fallback={
                              <p class="m-0 text-xs text-text-muted">
                                No specification markdown provided.
                              </p>
                            }
                          >
                            <Show
                              when={editor.specMode === "rendered"}
                              fallback={
                                <pre class="m-0 max-h-96 overflow-auto whitespace-pre-wrap break-words rounded-lg border border-border-subtle bg-canvas p-3.5 font-mono text-xs leading-relaxed text-text-primary">
                                  {item().specMarkdown}
                                </pre>
                              }
                            >
                              <MarkdownView markdown={item().specMarkdown} />
                            </Show>
                          </Show>

                          <div class="flex flex-col gap-2 border-t border-border-subtle pt-4">
                            <h3 class="m-0 text-sm font-semibold text-text-primary">
                              Acceptance Criteria ({item().acceptanceCriteria.length})
                            </h3>
                            <Show
                              when={item().acceptanceCriteria.length > 0}
                              fallback={
                                <p class="m-0 text-xs text-text-muted">
                                  No acceptance criteria specified.
                                </p>
                              }
                            >
                              <Show
                                when={packet()}
                                fallback={
                                  <ul class="m-0 list-disc space-y-1 pl-5 text-sm text-text-primary">
                                    <For each={item().acceptanceCriteria}>
                                      {(criterion) => <li>{criterion}</li>}
                                    </For>
                                  </ul>
                                }
                              >
                                {(p) => (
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
                                        Acceptance Criteria Verification (
                                        {item().acceptanceCriteria.length})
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
                                        <For each={item().acceptanceCriteria}>
                                          {(criterion) => {
                                            const status = () =>
                                              d().allTestsPassed && !d().hasBlockingFinding
                                                ? "done"
                                                : "quarantined";
                                            const label = () =>
                                              d().allTestsPassed && !d().hasBlockingFinding
                                                ? "Pass"
                                                : "Needs Review";
                                            const evidence = () =>
                                              d().hasBlockingFinding
                                                ? "Open blocking review finding"
                                                : `${p().testsRun.filter((t) => t.passed).length}/${p().testsRun.length} test commands passed`;
                                            return (
                                              <tr>
                                                <th
                                                  scope="row"
                                                  class="px-3 py-2 font-medium text-text-primary"
                                                >
                                                  {criterion}
                                                </th>
                                                <td data-label="Status" class="px-3 py-2 whitespace-nowrap">
                                                  <span
                                                    class={cx(
                                                      PILL_BASE,
                                                      STATUS_PILL_CLASSES[status()]
                                                    )}
                                                    data-status={status()}
                                                  >
                                                    {label()}
                                                  </span>
                                                </td>
                                                <td data-label="Evidence" class="px-3 py-2 text-text-secondary">
                                                  {evidence()}
                                                </td>
                                              </tr>
                                            );
                                          }}
                                        </For>
                                      </tbody>
                                    </table>
                                  </section>
                                )}
                              </Show>
                            </Show>
                          </div>
                        </>
                      }
                    >
                      <form class="flex flex-col gap-4" onSubmit={handleSaveContent} novalidate>
                        <Field name="title" invalid={titleInvalid() ? true : undefined}>
                          <FieldLabel>
                            Title <span aria-hidden="true">*</span>
                          </FieldLabel>
                          <TextInput
                            ref={(el) => {
                              titleInputRef = el;
                            }}
                            type="text"
                            required
                            value={editor.title}
                            onBlur={() =>
                              setEditor((draft) => {
                                draft.touched.title = true;
                              })
                            }
                            onValueChange={(val) =>
                              setEditor((draft) => {
                                draft.title = val;
                              })
                            }
                          />
                          <Show when={titleInvalid()}>
                            <FieldError match>Enter a concise title for the work item.</FieldError>
                          </Show>
                        </Field>

                        <Field name="specMarkdown" invalid={specInvalid() ? true : undefined}>
                          <FieldLabel>
                            Specification Markdown <span aria-hidden="true">*</span>
                          </FieldLabel>
                          <TextArea
                            ref={(el) => {
                              specInputRef = el;
                            }}
                            required
                            rows={10}
                            value={editor.spec}
                            onBlur={() =>
                              setEditor((draft) => {
                                draft.touched.spec = true;
                              })
                            }
                            onValueChange={(val) =>
                              setEditor((draft) => {
                                draft.spec = val;
                              })
                            }
                          />
                          <Show when={specInvalid()}>
                            <FieldError match>
                              Provide specification instructions for the executing agent.
                            </FieldError>
                          </Show>
                        </Field>

                        <Field name="acceptanceCriteria">
                          <FieldLabel>Acceptance Criteria (one per line)</FieldLabel>
                          <TextArea
                            rows={5}
                            value={editor.criteria}
                            onValueChange={(val) =>
                              setEditor((draft) => {
                                draft.criteria = val;
                              })
                            }
                          />
                        </Field>

                        <div class="flex flex-wrap items-center gap-2">
                          <Button type="submit" variant="primary" disabled={actionBusy()}>
                            {savingContent() ? "Saving…" : "Save Changes"}
                          </Button>
                          <Button
                            type="button"
                            disabled={actionBusy()}
                            onClick={() =>
                              setEditor((draft) => {
                                draft.editing = false;
                              })
                            }
                          >
                            Cancel
                          </Button>
                        </div>
                      </form>
                    </Show>
                  </section>

                  <Show when={packetEntry() !== null || d().detail.artifactUris.length > 0}>
                    <section class="flex flex-col gap-4 rounded-xl border border-border-subtle bg-surface p-4 sm:p-5">
                      <h2 class="m-0 text-base font-semibold text-text-primary">
                        Verification Packet &amp; Artifacts
                      </h2>

                      <Show when={packetEntry()?.error}>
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
                            <span>Failed to load R2 verification packet: {err()}</span>
                          </div>
                        )}
                      </Show>

                      <Show when={packet()}>
                        {(p) => (
                          <div class="flex flex-col gap-3">
                            <div class="flex flex-wrap items-center gap-1.5">
                              <span class={cx(PILL_NEUTRAL, "font-mono")}>{p().actorId}</span>
                              <span class={cx(PILL_NEUTRAL, "font-mono")}>
                                token #{p().fencingToken}
                              </span>
                              <span class="text-xs text-text-muted">
                                <Timestamp iso={p().createdAt} />
                              </span>
                            </div>

                            <div class="text-sm text-text-primary">
                              <strong>Summary:</strong> {p().summary}
                              <Show when={p().diffSummary}>
                                {(diff) => (
                                  <div class="mt-0.5 text-xs text-text-muted">{diff()}</div>
                                )}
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

                            <Show when={p().filesChanged.length > 0}>
                              <div class="flex flex-col gap-1.5">
                                <div class="text-xs font-medium text-text-muted">
                                  Files Changed ({p().filesChanged.length})
                                </div>
                                <ul class="m-0 flex list-none flex-wrap gap-1.5 p-0">
                                  <For each={p().filesChanged}>
                                    {(file) => (
                                      <li>
                                        <span
                                          class={cx(
                                            "font-mono",
                                            d().packetBoundarySet.has(file.replace(/^\.\//, ""))
                                              ? PILL_BOUNDARY
                                              : PILL_NEUTRAL
                                          )}
                                        >
                                          {file}
                                        </span>
                                      </li>
                                    )}
                                  </For>
                                </ul>
                              </div>
                            </Show>
                          </div>
                        )}
                      </Show>

                      <Show when={d().detail.artifactUris.length > 0}>
                        <div class="flex flex-col gap-2 border-t border-border-subtle pt-4">
                          <h3 class="m-0 text-sm font-semibold text-text-primary">
                            Artifact URIs ({d().detail.artifactUris.length})
                          </h3>
                          <ul class="m-0 flex list-none flex-col gap-1.5 p-0">
                            <For each={d().detail.artifactUris}>
                              {(artifact) => {
                                const href = () => artifact.uri || toArtifactHref(artifact.r2Key);
                                return (
                                  <li class="rounded-md border border-border-subtle bg-canvas px-3 py-2">
                                    <Show
                                      when={isSafeLinkUrl(href())}
                                      fallback={
                                        <span class="font-mono text-xs text-text-secondary">
                                          {artifact.r2Key}
                                        </span>
                                      }
                                    >
                                      <a
                                        href={href()}
                                        target="_blank"
                                        rel="noopener noreferrer"
                                        class="font-mono text-xs text-accent underline underline-offset-2"
                                      >
                                        {artifact.r2Key}
                                      </a>
                                    </Show>
                                  </li>
                                );
                              }}
                            </For>
                          </ul>
                        </div>
                      </Show>
                    </section>
                  </Show>

                  <Show when={d().detail.pullRequests.length > 0}>
                    <section class="flex flex-col gap-3 rounded-xl border border-border-subtle bg-surface p-4 sm:p-5">
                      <h2 class="m-0 text-base font-semibold text-text-primary">
                        Pull Requests ({d().detail.pullRequests.length})
                      </h2>
                      <ul class="m-0 flex list-none flex-col gap-2 p-0">
                        <For each={d().detail.pullRequests}>
                          {(pr) => {
                            const prProvider =
                              d().detail.targetRepo?.id === pr.repoId
                                ? (d().detail.targetRepo?.provider ?? null)
                                : null;
                            const prLabel = formatPrLabel(pr.prNumber, prProvider, pr.prUrl);
                            const ciStatusKey =
                              pr.ciStatus === "success"
                                ? "done"
                                : pr.ciStatus === "failure"
                                  ? "quarantined"
                                  : "in_progress";
                            return (
                              <li class="rounded-lg border border-border-subtle bg-canvas p-3 text-sm">
                                <div class="flex flex-wrap items-center gap-1.5">
                                  <Show
                                    when={isSafeLinkUrl(pr.prUrl)}
                                    fallback={
                                      <span class="font-mono text-xs font-semibold">{prLabel}</span>
                                    }
                                  >
                                    <a
                                      href={pr.prUrl}
                                      target="_blank"
                                      rel="noopener noreferrer"
                                      class="font-mono text-xs font-semibold text-accent underline underline-offset-2"
                                    >
                                      {prLabel}
                                    </a>
                                  </Show>
                                  <span class={PILL_NEUTRAL}>{pr.prState}</span>
                                  <span
                                    class={cx(PILL_BASE, STATUS_PILL_CLASSES[ciStatusKey])}
                                    data-status={ciStatusKey}
                                  >
                                    CI: {pr.ciStatus}
                                  </span>
                                  <span class={cx(PILL_NEUTRAL, "font-mono")}>{pr.branchName}</span>
                                  <span class={cx(PILL_NEUTRAL, "font-mono")}>
                                    {pr.headSha.slice(0, 8)}
                                  </span>
                                  <span class="text-xs text-text-muted">
                                    Synced <Timestamp iso={pr.lastSyncedAt} />
                                  </span>
                                </div>
                              </li>
                            );
                          }}
                        </For>
                      </ul>
                    </section>
                  </Show>

                  <Show
                    when={
                      d().detail.reviewVerdicts.length > 0 || d().detail.reviewFindings.length > 0
                    }
                  >
                    <section class="flex flex-col gap-4 rounded-xl border border-border-subtle bg-surface p-4 sm:p-5">
                      <div class="flex flex-wrap items-center justify-between gap-2 border-b border-border-subtle pb-3">
                        <h2 class="m-0 text-base font-semibold text-text-primary">
                          Review Verdicts &amp; Findings ({d().detail.reviewVerdicts.length} verdict
                          {d().detail.reviewVerdicts.length === 1 ? "" : "s"} ·{" "}
                          {d().detail.reviewFindings.length} finding
                          {d().detail.reviewFindings.length === 1 ? "" : "s"})
                        </h2>
                        <Show when={d().detail.lastReviewedSha}>
                          {(sha) => (
                            <span class={cx(PILL_NEUTRAL, "font-mono")}>
                              Last reviewed SHA: {sha().slice(0, 9)}
                            </span>
                          )}
                        </Show>
                      </div>

                      <Show when={d().detail.reviewVerdicts.length > 0}>
                        <ul class="m-0 flex list-none flex-col gap-3 p-0">
                          <For each={d().detail.reviewVerdicts}>
                            {(v) => {
                              const groupedFindings = () => d().findingsByVerdictId.get(v.id) ?? [];
                              const providerModel = [v.provider, v.model]
                                .filter(Boolean)
                                .join(" / ");
                              return (
                                <li class="flex flex-col gap-2 rounded-lg border border-border-subtle bg-canvas p-3.5 text-sm">
                                  <div class="flex flex-wrap items-center gap-1.5">
                                    <span
                                      class={cx(PILL_BASE, getVerdictPillClass(v.verdict))}
                                      data-verdict={v.verdict}
                                    >
                                      {v.verdict.toUpperCase()}
                                    </span>
                                    <span class={PILL_NEUTRAL}>{v.focus}</span>
                                    <Show when={v.isAdvisory}>
                                      <span class={PILL_NEUTRAL}>Advisory</span>
                                    </Show>
                                    <span class={cx(PILL_NEUTRAL, "font-mono")}>
                                      {v.reviewedSha.slice(0, 9)}
                                    </span>
                                    <Show when={providerModel}>
                                      <span class={cx(PILL_NEUTRAL, "font-mono")}>
                                        {providerModel}
                                      </span>
                                    </Show>
                                    <span class="text-xs text-text-muted">
                                      <Timestamp iso={v.createdAt} />
                                    </span>
                                  </div>
                                  <Show when={v.summary}>
                                    <div class="text-text-primary">{v.summary}</div>
                                  </Show>
                                  <Show when={v.errorMessage}>
                                    <div class="text-xs font-medium text-status-quarantine-fg">
                                      {v.errorMessage}
                                    </div>
                                  </Show>
                                  <Show when={groupedFindings().length > 0}>
                                    <ul class="m-0 flex list-none flex-col gap-2 border-t border-border-subtle p-0 pt-2">
                                      <For each={groupedFindings()}>
                                        {(finding) => (
                                          <li class="flex flex-col gap-1.5 rounded-md border border-border-subtle bg-surface p-2.5 text-xs">
                                            <div class="flex flex-wrap items-center gap-1.5">
                                              <span class={PILL_NEUTRAL}>{finding.severity}</span>
                                              <Show when={finding.ruleName}>
                                                <span class={cx(PILL_NEUTRAL, "font-mono")}>
                                                  {finding.ruleName}
                                                </span>
                                              </Show>
                                              <Show when={finding.filePath}>
                                                <span class={cx(PILL_BOUNDARY, "font-mono")}>
                                                  {finding.filePath}
                                                  {finding.lineNumber !== null
                                                    ? `:${finding.lineNumber}`
                                                    : ""}
                                                </span>
                                              </Show>
                                              <Show when={finding.isResolved}>
                                                <span class={PILL_NEUTRAL}>Resolved</span>
                                              </Show>
                                            </div>
                                            <div class="text-sm text-text-primary">
                                              {finding.body}
                                            </div>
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
                      </Show>

                      <Show when={d().ungroupedFindings.length > 0}>
                        <div class="flex flex-col gap-2 border-t border-border-subtle pt-4">
                          <h3 class="m-0 text-sm font-semibold text-text-primary">
                            {d().detail.reviewVerdicts.length > 0
                              ? "Additional Review Findings"
                              : "Review Findings"}
                          </h3>
                          <ul class="m-0 flex list-none flex-col gap-2 p-0">
                            <For each={d().ungroupedFindings}>
                              {(finding) => (
                                <li class="flex flex-col gap-1.5 rounded-lg border border-border-subtle bg-canvas p-3 text-sm">
                                  <div class="flex flex-wrap items-center gap-1.5">
                                    <span class={cx(PILL_NEUTRAL, "font-mono")}>
                                      {finding.actorId}
                                    </span>
                                    <span class={PILL_NEUTRAL}>{finding.verdict}</span>
                                    <span class={PILL_NEUTRAL}>{finding.severity}</span>
                                    <Show when={finding.ruleName}>
                                      <span class={cx(PILL_NEUTRAL, "font-mono")}>
                                        {finding.ruleName}
                                      </span>
                                    </Show>
                                    <Show when={finding.filePath}>
                                      <span class={cx(PILL_BOUNDARY, "font-mono")}>
                                        {finding.filePath}
                                        {finding.lineNumber !== null
                                          ? `:${finding.lineNumber}`
                                          : ""}
                                      </span>
                                    </Show>
                                    <Show when={finding.isResolved}>
                                      <span class={PILL_NEUTRAL}>Resolved</span>
                                    </Show>
                                  </div>
                                  <div class="text-text-primary">{finding.body}</div>
                                </li>
                              )}
                            </For>
                          </ul>
                        </div>
                      </Show>
                    </section>
                  </Show>

                  <Show when={d().detail.media.length > 0}>
                    <section class="flex flex-col gap-3 rounded-xl border border-border-subtle bg-surface p-4 sm:p-5">
                      <h2 class="m-0 text-base font-semibold text-text-primary">
                        Screenshots &amp; Media ({d().detail.media.length})
                      </h2>
                      <div class="grid grid-cols-1 gap-3 sm:grid-cols-2">
                        <For each={d().detail.media}>
                          {(m) => {
                            const pairBadge = [m.pairGroup, m.pairRole].filter(Boolean).join(" · ");
                            return (
                              <figure class="m-0 flex flex-col overflow-hidden rounded-lg border border-border-subtle bg-canvas">
                                <Show
                                  when={isSafeLinkUrl(m.url)}
                                  fallback={
                                    <div class="flex aspect-video items-center justify-center bg-surface-muted px-3 text-center text-xs text-text-muted">
                                      Invalid media URL
                                    </div>
                                  }
                                >
                                  <a
                                    href={m.url}
                                    target="_blank"
                                    rel="noopener noreferrer"
                                    class="block aspect-video overflow-hidden bg-surface-muted"
                                  >
                                    <img
                                      src={m.url}
                                      alt={m.label}
                                      loading="lazy"
                                      class="h-full w-full object-cover"
                                    />
                                  </a>
                                </Show>
                                <figcaption class="flex flex-col gap-1.5 p-2.5">
                                  <div class="text-xs font-medium text-text-primary">{m.label}</div>
                                  <div class="flex flex-wrap items-center justify-between gap-1.5">
                                    <Show when={pairBadge}>
                                      <span class={cx(PILL_NEUTRAL, "font-mono")}>{pairBadge}</span>
                                    </Show>
                                    <Show when={isSafeLinkUrl(m.url)} fallback={null}>
                                      <a
                                        href={m.url}
                                        target="_blank"
                                        rel="noopener noreferrer"
                                        class="text-xs font-medium text-accent underline underline-offset-2"
                                      >
                                        Open in new tab
                                      </a>
                                    </Show>
                                  </div>
                                </figcaption>
                              </figure>
                            );
                          }}
                        </For>
                      </div>
                    </section>
                  </Show>

                  <section class="flex flex-col gap-3 rounded-xl border border-border-subtle bg-surface p-4 sm:p-5">
                    <h2 class="m-0 text-base font-semibold text-text-primary">
                      Checkpoint Timeline ({d().detail.checkpoints.length})
                    </h2>
                    <Show
                      when={d().detail.checkpoints.length > 0}
                      fallback={
                        <p class="m-0 text-xs text-text-muted">No checkpoints recorded yet.</p>
                      }
                    >
                      <ol class="m-0 flex list-none flex-col gap-2.5 p-0">
                        <For each={d().detail.checkpoints}>
                          {(cp) => {
                            const boundarySet = () =>
                              new Set(
                                getTrustBoundaryMatches(
                                  cp.filesTouched,
                                  d().detail.project.trustBoundaryGlobs
                                )
                              );
                            const cpArtifactHref = () =>
                              cp.artifactR2Key
                                ? (d().artifactUriByKey.get(cp.artifactR2Key) ||
                                  toArtifactHref(cp.artifactR2Key))
                                : null;
                            return (
                              <li class="flex flex-col gap-2 rounded-lg border border-border-subtle bg-canvas p-3.5 text-sm">
                                <div class="flex flex-wrap items-center gap-1.5">
                                  <span class="text-xs text-text-muted">
                                    <Timestamp iso={cp.createdAt} />
                                  </span>
                                  <span class={cx(PILL_NEUTRAL, "font-mono")}>{cp.actorId}</span>
                                  <span class={cx(PILL_NEUTRAL, "font-mono")}>
                                    token #{cp.fencingToken}
                                  </span>
                                  <span class={cx(PILL_NEUTRAL, "font-mono tabular-nums")}>
                                    +{cp.turnsUsedDelta} turns · +${cp.costUsdDelta.toFixed(2)}
                                  </span>
                                  <Show when={cp.gitBranch}>
                                    <span class={cx(PILL_NEUTRAL, "font-mono")}>
                                      {cp.gitBranch}
                                    </span>
                                  </Show>
                                  <Show when={cp.gitHeadSha}>
                                    {(sha) => (
                                      <span class={cx(PILL_NEUTRAL, "font-mono")}>
                                        {sha().slice(0, 8)}
                                      </span>
                                    )}
                                  </Show>
                                </div>
                                <strong class="font-semibold text-text-primary">
                                  {cp.summary}
                                </strong>
                                <Show when={cp.decisions.length > 0}>
                                  <ul class="m-0 list-disc space-y-0.5 pl-5 text-xs text-text-secondary">
                                    <For each={cp.decisions}>
                                      {(decision) => <li>{decision}</li>}
                                    </For>
                                  </ul>
                                </Show>
                                <Show when={cp.filesTouched.length > 0}>
                                  <ul class="m-0 flex list-none flex-wrap gap-1.5 p-0">
                                    <For each={cp.filesTouched}>
                                      {(file) => (
                                        <li>
                                          <span
                                            class={cx(
                                              "font-mono",
                                              boundarySet().has(file.replace(/^\.\//, ""))
                                                ? PILL_BOUNDARY
                                                : PILL_NEUTRAL
                                            )}
                                          >
                                            {file}
                                          </span>
                                        </li>
                                      )}
                                    </For>
                                  </ul>
                                </Show>
                                <div class="text-xs text-text-muted">Next: {cp.nextStep}</div>
                                <Show when={cp.artifactR2Key && cpArtifactHref()}>
                                  {(href) => (
                                    <div class="text-xs text-text-muted">
                                      Artifact:{" "}
                                      <Show
                                        when={isSafeLinkUrl(href())}
                                        fallback={
                                          <span class="font-mono text-text-secondary">
                                            {cp.artifactR2Key}
                                          </span>
                                        }
                                      >
                                        <a
                                          href={href()}
                                          target="_blank"
                                          rel="noopener noreferrer"
                                          class="font-mono text-accent underline underline-offset-2"
                                        >
                                          {cp.artifactR2Key}
                                        </a>
                                      </Show>
                                    </div>
                                  )}
                                </Show>
                              </li>
                            );
                          }}
                        </For>
                      </ol>
                    </Show>
                  </section>

                  <Show when={d().detail.approvalGates.length > 0}>
                    <section class="flex flex-col gap-4 rounded-xl border border-border-subtle bg-surface p-4 sm:p-5">
                      <h2 class="m-0 text-base font-semibold text-text-primary">
                        Approval Gate History ({d().detail.approvalGates.length})
                      </h2>

                      <Show when={d().pendingGates.length > 0}>
                        <div class="flex flex-col gap-2.5">
                          <h3 class="m-0 text-sm font-semibold text-text-primary">
                            Pending Approval Gates ({d().pendingGates.length})
                          </h3>
                          <For each={d().pendingGates}>
                            {(gate) => (
                              <div class="flex flex-col gap-3 rounded-lg border border-status-approval-fg/30 bg-status-approval-bg/20 p-3.5 text-sm">
                                <div class="flex flex-wrap items-center gap-1.5">
                                  <span
                                    class={cx(
                                      PILL_BASE,
                                      STATUS_PILL_CLASSES.awaiting_human_approval
                                    )}
                                    data-status="awaiting_human_approval"
                                  >
                                    Pending
                                  </span>
                                  <span class={PILL_BOUNDARY}>{gate.gateType}</span>
                                  <span class={cx(PILL_NEUTRAL, "font-mono")}>
                                    Requested by {gate.requestedBy}
                                  </span>
                                  <span class="text-xs text-text-muted">
                                    <Timestamp iso={gate.createdAt} />
                                  </span>
                                </div>
                                <p class="m-0 text-text-primary">{gate.reason}</p>
                                <Show
                                  when={canApproveGates()}
                                  fallback={
                                    <div
                                      class={cx(
                                        "flex items-center gap-2 rounded-lg border px-3 py-2 text-xs",
                                        BANNER_TONE_CLASSES.info
                                      )}
                                      role="status"
                                      data-scope-note="approvals:decide"
                                    >
                                      <AlertCircle class="size-3.5 shrink-0" aria-hidden="true" />
                                      <span>
                                        Read-only mode: approving or rejecting gates requires a
                                        human actor with{" "}
                                        <code class="font-mono">approvals:decide</code> scope.
                                      </span>
                                    </div>
                                  }
                                >
                                  <Field>
                                    <FieldLabel>Decision Note</FieldLabel>
                                    <TextInput
                                      type="text"
                                      value={decisionNote()}
                                      onValueChange={(value) =>
                                        send({ type: "SET_DECISION_NOTE", value })
                                      }
                                      placeholder="Rationale for approval or requested changes"
                                    />
                                  </Field>
                                  <div class="flex flex-wrap gap-2">
                                    <Button
                                      type="button"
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
                                      <CheckCircle2 class="size-4 shrink-0" aria-hidden="true" />
                                      <span>Approve Gate</span>
                                    </Button>
                                    <Button
                                      type="button"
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
                                </Show>
                              </div>
                            )}
                          </For>
                        </div>
                      </Show>

                      <Show when={d().decidedGates.length > 0}>
                        <div class="flex flex-col gap-2 border-t border-border-subtle pt-4">
                          <h3 class="m-0 text-sm font-semibold text-text-primary">
                            Decided Gates ({d().decidedGates.length})
                          </h3>
                          <ul class="m-0 flex list-none flex-col gap-2 p-0">
                            <For each={d().decidedGates}>
                              {(gate) => {
                                const gateStyle = GATE_STATUS_STYLE[gate.status];
                                return (
                                  <li class="flex flex-col gap-1.5 rounded-lg border border-border-subtle bg-canvas p-3 text-sm">
                                    <div class="flex flex-wrap items-center gap-1.5">
                                      <span
                                        class={cx(PILL_BASE, STATUS_PILL_CLASSES[gateStyle])}
                                        data-status={gateStyle}
                                      >
                                        {gate.status}
                                      </span>
                                      <span class={PILL_BOUNDARY}>{gate.gateType}</span>
                                      <span class={cx(PILL_NEUTRAL, "font-mono")}>
                                        Requested by {gate.requestedBy}
                                      </span>
                                      <Show when={gate.decidedBy}>
                                        {(decidedBy) => (
                                          <span class={cx(PILL_NEUTRAL, "font-mono")}>
                                            Decided by {decidedBy()}
                                          </span>
                                        )}
                                      </Show>
                                    </div>
                                    <div class="text-text-primary">{gate.reason}</div>
                                    <Show when={gate.decisionNote}>
                                      {(note) => (
                                        <div class="text-xs text-text-muted">Note: {note()}</div>
                                      )}
                                    </Show>
                                    <div class="flex flex-wrap gap-2 text-xs text-text-muted">
                                      <span>
                                        Created <Timestamp iso={gate.createdAt} />
                                      </span>
                                      <Show when={gate.decidedAt}>
                                        {(decidedAt) => (
                                          <span>
                                            · Decided <Timestamp iso={decidedAt()} />
                                          </span>
                                        )}
                                      </Show>
                                    </div>
                                  </li>
                                );
                              }}
                            </For>
                          </ul>
                        </div>
                      </Show>
                    </section>
                  </Show>

                  <section class="flex flex-col gap-4 rounded-xl border border-border-subtle bg-surface p-4 sm:p-5">
                    <h2 class="m-0 text-base font-semibold text-text-primary">
                      Activity &amp; Role Messages
                    </h2>

                    <div class="flex flex-col gap-2">
                      <h3 class="m-0 text-sm font-semibold text-text-primary">
                        Project Events ({d().detail.events.length})
                      </h3>
                      <Show
                        when={d().detail.events.length > 0}
                        fallback={
                          <p class="m-0 text-xs text-text-muted">
                            No project events recorded for this ticket.
                          </p>
                        }
                      >
                        <ul class="m-0 flex list-none flex-col gap-2 p-0">
                          <For each={d().detail.events}>
                            {(ev) => (
                              <li class="flex flex-col gap-1 rounded-lg border border-border-subtle bg-canvas p-3 text-sm">
                                <div class="flex flex-wrap items-center gap-1.5">
                                  <span class={cx(PILL_NEUTRAL, "font-mono")}>#{ev.seq}</span>
                                  <span class={PILL_NEUTRAL}>{ev.source}</span>
                                  <span class={cx(PILL_LANE, "font-mono")}>{ev.eventType}</span>
                                  <span class="text-xs text-text-muted">
                                    <Timestamp iso={ev.createdAt} />
                                  </span>
                                </div>
                                <div class="text-text-primary">{ev.eventLine}</div>
                              </li>
                            )}
                          </For>
                        </ul>
                      </Show>
                    </div>

                    <div class="flex flex-col gap-2 border-t border-border-subtle pt-4">
                      <h3 class="m-0 text-sm font-semibold text-text-primary">
                        Linked Role Messages ({d().detail.roleMessages.length})
                      </h3>
                      <Show
                        when={d().detail.roleMessages.length > 0}
                        fallback={
                          <p class="m-0 text-xs text-text-muted">No linked role messages.</p>
                        }
                      >
                        <ul class="m-0 flex list-none flex-col gap-2 p-0">
                          <For each={d().detail.roleMessages}>
                            {(msg) => (
                              <li class="flex flex-col gap-1 rounded-lg border border-border-subtle bg-canvas p-3 text-sm">
                                <div class="flex flex-wrap items-center gap-1.5">
                                  <span class={cx(PILL_NEUTRAL, "font-mono")}>
                                    {msg.fromRole} → {msg.toRole}
                                  </span>
                                  <span class={PILL_NEUTRAL}>{msg.status}</span>
                                  <span class="text-xs text-text-muted">
                                    <Timestamp iso={msg.createdAt} />
                                  </span>
                                </div>
                                <strong class="font-semibold text-text-primary">
                                  {msg.subject}
                                </strong>
                                <div class="text-text-secondary">{msg.body}</div>
                              </li>
                            )}
                          </For>
                        </ul>
                      </Show>
                    </div>
                  </section>
                </div>

                <aside
                  class="flex flex-col gap-4 lg:sticky lg:top-28"
                  aria-label="Ticket details and triage controls"
                >
                  <Show when={isActionEnabled(d().actions, "RESET_QUARANTINE")}>
                    <section class="flex flex-col gap-3 rounded-xl border border-status-quarantine-fg/30 bg-surface p-4">
                      <h2 class="m-0 text-sm font-semibold text-status-quarantine-fg">
                        Operational Actions
                      </h2>
                      <Show
                        when={canApproveGates()}
                        fallback={
                          <div
                            class={cx(
                              "flex items-center gap-2 rounded-lg border px-3 py-2 text-xs",
                              BANNER_TONE_CLASSES.info
                            )}
                            role="status"
                            data-scope-note="approvals:decide"
                          >
                            <AlertCircle class="size-3.5 shrink-0" aria-hidden="true" />
                            <span>
                              Read-only mode: resetting quarantined items requires a human actor
                              with <code class="font-mono">approvals:decide</code> scope.
                            </span>
                          </div>
                        }
                      >
                        <div class="flex flex-col gap-3">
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
                          <Button
                            type="button"
                            variant="primary"
                            disabled={actionBusy()}
                            onClick={() => send({ type: "RESET_QUARANTINE" })}
                          >
                            Reset Quarantine Budget
                          </Button>
                        </div>
                      </Show>
                    </section>
                  </Show>

                  <section class="flex flex-col gap-3 rounded-xl border border-border-subtle bg-surface p-4">
                    <h2 class="m-0 text-sm font-semibold text-text-primary">Triage Controls</h2>
                    <Show when={!canWriteTasks()}>
                      <div
                        class={cx(
                          "flex items-center gap-2 rounded-lg border px-3 py-2 text-xs",
                          BANNER_TONE_CLASSES.info
                        )}
                        role="status"
                        data-scope-note="tasks:write"
                      >
                        <AlertCircle class="size-3.5 shrink-0" aria-hidden="true" />
                        <span>
                          Read-only mode: your actor lacks{" "}
                          <code class="font-mono">tasks:write</code> scope. Triage fields cannot be
                          modified.
                        </span>
                      </div>
                    </Show>
                    <div class="flex flex-col gap-3">
                      <Field>
                        <FieldLabel for={statusSelectId}>Status</FieldLabel>
                        <Select
                          id={statusSelectId}
                          value={item().status}
                          disabled={d().statusSelectDisabled}
                          options={d().statusOptions}
                          onValueChange={(next) => {
                            if (canWriteTasks() && isWorkItemStatus(next) && next !== item().status) {
                              send({ type: "SAVE_METADATA", patch: { status: next } });
                            }
                          }}
                        />
                        <Show
                          when={d().hasActiveLease}
                          fallback={
                            <Show when={canWriteTasks() && d().otherAllowedTargets.length === 0}>
                              <FieldDescription>
                                No manual status transitions are available from this state.
                              </FieldDescription>
                            </Show>
                          }
                        >
                          <FieldDescription>
                            Status changes are blocked while an active lease is held.
                          </FieldDescription>
                        </Show>
                      </Field>

                      <Field>
                        <FieldLabel for={prioritySelectId}>Priority</FieldLabel>
                        <Select
                          id={prioritySelectId}
                          value={String(item().priority)}
                          disabled={!canWriteTasks() || actionBusy()}
                          options={PRIORITY_OPTIONS}
                          onValueChange={(next) => {
                            const parsed = Number.parseInt(next, 10);
                            if (canWriteTasks() && Number.isInteger(parsed) && parsed !== item().priority) {
                              send({ type: "SAVE_METADATA", patch: { priority: parsed } });
                            }
                          }}
                        />
                      </Field>

                      <CheckboxRow
                        name="isBrief"
                        checked={item().isBrief}
                        disabled={!canWriteTasks() || actionBusy()}
                        onCheckedChange={(checked) => {
                          if (canWriteTasks() && checked !== item().isBrief) {
                            send({ type: "SAVE_METADATA", patch: { isBrief: checked } });
                          }
                        }}
                      >
                        Brief
                      </CheckboxRow>

                      <Field>
                        <FieldLabel for={laneInputId}>Lane</FieldLabel>
                        <div class="flex items-center gap-2">
                          <TextInput
                            id={laneInputId}
                            type="text"
                            value={metadataDraft.lane}
                            disabled={!canWriteTasks() || actionBusy()}
                            placeholder="e.g. backend, platform"
                            onValueChange={(val) =>
                              setMetadataDraft((draft) => {
                                draft.lane = val;
                              })
                            }
                          />
                          <Button
                            type="button"
                            size="sm"
                            disabled={!canWriteTasks() || actionBusy()}
                            onClick={handleApplyLane}
                          >
                            Apply <span class="sr-only">lane</span>
                          </Button>
                        </div>
                      </Field>

                      <Field>
                        <FieldLabel for={labelsInputId}>Labels</FieldLabel>
                        <Show
                          when={item().labels.length > 0}
                          fallback={<p class="m-0 text-xs text-text-muted">No labels</p>}
                        >
                          <ul class="m-0 flex list-none flex-wrap gap-1.5 p-0">
                            <For each={item().labels}>
                              {(label) => (
                                <li>
                                  <span class={PILL_NEUTRAL}>{label}</span>
                                </li>
                              )}
                            </For>
                          </ul>
                        </Show>
                        <div class="flex items-center gap-2">
                          <TextInput
                            id={labelsInputId}
                            type="text"
                            value={metadataDraft.labels}
                            disabled={!canWriteTasks() || actionBusy()}
                            placeholder="comma-separated labels"
                            onValueChange={(val) =>
                              setMetadataDraft((draft) => {
                                draft.labels = val;
                              })
                            }
                          />
                          <Button
                            type="button"
                            size="sm"
                            disabled={!canWriteTasks() || actionBusy()}
                            onClick={handleApplyLabels}
                          >
                            Apply <span class="sr-only">labels</span>
                          </Button>
                        </div>
                      </Field>
                    </div>
                  </section>

                  <section class="flex flex-col gap-3 rounded-xl border border-border-subtle bg-surface p-4">
                    <h2 class="m-0 text-sm font-semibold text-text-primary">
                      Details &amp; Hierarchy
                    </h2>
                    <dl class="m-0 flex flex-col gap-3 text-xs">
                      <div class="flex flex-col gap-1">
                        <dt class="font-medium text-text-muted">Permanent Link</dt>
                        <dd class="m-0 flex items-center gap-2">
                          <a
                            href={buildTicketPath(item().itemKey)}
                            onClick={(e) => handleTicketLinkClick(e, item().itemKey)}
                            data-touch-target="true"
                            class="inline-flex min-w-0 flex-1 items-center truncate rounded-md border border-border-subtle bg-canvas px-2.5 py-1 font-mono text-xs text-accent no-underline hover:border-border-strong forced-colors:border-[ButtonBorder]"
                          >
                            {buildTicketPath(item().itemKey)}
                          </a>
                          <Button
                            type="button"
                            size="sm"
                            onClick={() => void handleCopyPermalink(d().detail)}
                          >
                            <Copy class="size-3.5 shrink-0" aria-hidden="true" />
                            <span>
                              Copy <span class="sr-only">permanent link</span>
                            </span>
                          </Button>
                        </dd>
                      </div>

                      <Show when={d().detail.targetRepo}>
                        {(repo) => (
                          <div class="flex flex-col gap-1">
                            <dt class="font-medium text-text-muted">Target Repo</dt>
                            <dd class="m-0 flex flex-wrap items-center gap-1.5">
                              <span
                                class={cx(PILL_BASE, getProviderPillClass(repo().provider))}
                                data-provider={repo().provider}
                              >
                                {formatProviderDisplayName(repo().provider)}
                              </span>
                              <span class="font-mono text-text-primary">
                                {repo().owner}/{repo().repo}
                              </span>
                              <span class={cx(PILL_NEUTRAL, "font-mono")}>
                                {repo().defaultBranch}
                              </span>
                            </dd>
                          </div>
                        )}
                      </Show>

                      <Show when={parentItem()}>
                        {(parent) => (
                          <div class="flex flex-col gap-1">
                            <dt class="font-medium text-text-muted">Parent Ticket</dt>
                            <dd class="m-0">
                              <a
                                href={buildTicketPath(parent().itemKey)}
                                onClick={(e) => handleTicketLinkClick(e, parent().itemKey)}
                                data-touch-target="true"
                                class="flex flex-wrap items-center gap-1.5 rounded-md border border-border-subtle bg-canvas px-2.5 py-1.5 text-text-primary no-underline hover:border-border-strong forced-colors:border-[ButtonBorder]"
                              >
                                <span class="font-mono font-semibold">{parent().itemKey}</span>
                                <span class="min-w-0 flex-1 truncate">{parent().title}</span>
                                <StatusBadge status={parent().status} />
                              </a>
                            </dd>
                          </div>
                        )}
                      </Show>

                      <div class="flex flex-col gap-1">
                        <dt class="font-medium text-text-muted">
                          Sub-items ({d().detail.children.length})
                        </dt>
                        <dd class="m-0">
                          <Show
                            when={d().detail.children.length > 0}
                            fallback={<span class="text-text-muted">No sub-items</span>}
                          >
                            <ul class="m-0 flex list-none flex-col gap-1.5 p-0">
                              <For each={d().detail.children}>
                                {(child) => (
                                  <li>
                                    <a
                                      href={buildTicketPath(child.itemKey)}
                                      onClick={(e) => handleTicketLinkClick(e, child.itemKey)}
                                      data-touch-target="true"
                                      class="flex flex-wrap items-center gap-1.5 rounded-md border border-border-subtle bg-canvas px-2.5 py-1.5 text-text-primary no-underline hover:border-border-strong forced-colors:border-[ButtonBorder]"
                                    >
                                      <span class="font-mono font-semibold">{child.itemKey}</span>
                                      <span class="min-w-0 flex-1 truncate">{child.title}</span>
                                      <StatusBadge status={child.status} />
                                    </a>
                                  </li>
                                )}
                              </For>
                            </ul>
                          </Show>
                        </dd>
                      </div>

                      <div class="flex flex-col gap-0.5">
                        <dt class="font-medium text-text-muted">Creator</dt>
                        <dd class="m-0 font-mono text-text-primary">{item().createdBy}</dd>
                      </div>

                      <div class="flex flex-col gap-0.5">
                        <dt class="font-medium text-text-muted">Created</dt>
                        <dd class="m-0 text-text-secondary">
                          <Timestamp iso={item().createdAt} />
                        </dd>
                      </div>

                      <div class="flex flex-col gap-0.5">
                        <dt class="font-medium text-text-muted">Updated</dt>
                        <dd class="m-0 text-text-secondary">
                          <Timestamp iso={item().updatedAt} />
                        </dd>
                      </div>

                      <div class="flex flex-col gap-0.5">
                        <dt class="font-medium text-text-muted">Internal ID</dt>
                        <dd class="m-0 break-all font-mono text-text-secondary">{item().id}</dd>
                      </div>
                    </dl>
                  </section>

                  <section class="flex flex-col gap-3 rounded-xl border border-border-subtle bg-surface p-4">
                    <h2 class="m-0 text-sm font-semibold text-text-primary">Budget Utilization</h2>
                    <div class="flex flex-col gap-3">
                      <BudgetMeter
                        label="Attempts"
                        used={item().attemptsUsed}
                        max={item().budget.maxAttempts}
                        formatValue={(v) => String(v)}
                      />
                      <BudgetMeter
                        label="Fix Rounds"
                        used={item().fixRoundsUsed}
                        max={item().budget.maxFixRounds}
                        formatValue={(v) => String(v)}
                      />
                      <BudgetMeter
                        label="Agent Turns"
                        used={item().turnsUsed}
                        max={item().budget.maxAgentTurns}
                        formatValue={(v) => String(v)}
                      />
                      <BudgetMeter
                        label="Spend USD"
                        used={item().costUsdUsed}
                        max={item().budget.maxCostUsd}
                        formatValue={(v) => `$${v.toFixed(2)}`}
                      />
                    </div>
                  </section>

                  <section class="flex flex-col gap-3 rounded-xl border border-border-subtle bg-surface p-4">
                    <h2 class="m-0 text-sm font-semibold text-text-primary">Dependencies</h2>
                    <div class="flex flex-col gap-3">
                      <div class="flex flex-col gap-1.5">
                        <div class="text-xs font-medium text-text-muted">Blocked By</div>
                        <Show
                          when={d().detail.blockers.length > 0}
                          fallback={<p class="m-0 text-xs text-text-muted">No blockers</p>}
                        >
                          <ul class="m-0 flex list-none flex-col gap-1.5 p-0">
                            <For each={d().detail.blockers}>
                              {(blocker) => (
                                <li>
                                  <a
                                    href={buildTicketPath(blocker.itemKey)}
                                    onClick={(e) => handleTicketLinkClick(e, blocker.itemKey)}
                                    data-touch-target="true"
                                    class="flex flex-wrap items-center gap-1.5 rounded-md border border-border-subtle bg-canvas px-2.5 py-1.5 text-xs text-text-primary no-underline hover:border-border-strong forced-colors:border-[ButtonBorder]"
                                  >
                                    <span class="font-mono font-semibold">{blocker.itemKey}</span>
                                    <span class="min-w-0 flex-1 truncate">{blocker.title}</span>
                                    <StatusBadge status={blocker.status} />
                                  </a>
                                </li>
                              )}
                            </For>
                          </ul>
                        </Show>
                      </div>

                      <div class="flex flex-col gap-1.5">
                        <div class="text-xs font-medium text-text-muted">Unlocks</div>
                        <Show
                          when={d().detail.blockedItems.length > 0}
                          fallback={<p class="m-0 text-xs text-text-muted">No downstream items</p>}
                        >
                          <ul class="m-0 flex list-none flex-col gap-1.5 p-0">
                            <For each={d().detail.blockedItems}>
                              {(dep) => (
                                <li>
                                  <a
                                    href={buildTicketPath(dep.itemKey)}
                                    onClick={(e) => handleTicketLinkClick(e, dep.itemKey)}
                                    data-touch-target="true"
                                    class="flex flex-wrap items-center gap-1.5 rounded-md border border-border-subtle bg-canvas px-2.5 py-1.5 text-xs text-text-primary no-underline hover:border-border-strong forced-colors:border-[ButtonBorder]"
                                  >
                                    <span class="font-mono font-semibold">{dep.itemKey}</span>
                                    <span class="min-w-0 flex-1 truncate">{dep.title}</span>
                                    <StatusBadge status={dep.status} />
                                  </a>
                                </li>
                              )}
                            </For>
                          </ul>
                        </Show>
                      </div>
                    </div>
                  </section>

                  <StatechartInspector detail={d().detail} />
                </aside>
              </div>
            </div>
          );
        }}
      </Match>
    </Switch>
  );
}
