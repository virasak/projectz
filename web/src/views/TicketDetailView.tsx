import { useActor } from "@xstate/solid";
import {
  createEffect,
  createMemo,
  createSignal,
  createStore,
  For,
  Match,
  onSettled,
  Show,
  Switch,
  untrack,
} from "solid-js";
import {
  createSnapshotFromWorkItem,
  getWorkItemCapabilities,
  hasAction,
  isActionEnabled,
  isSpecComplete,
  toActiveReviewLeaseContext,
  WORK_ITEM_STATUS_META,
} from "../../../src/domain/state-machine";
import type { WorkItemStatus } from "../../../src/domain/types";
import {
  type AuthenticatedActor,
  getTrustBoundaryMatches,
  updateWorkItem,
  type WorkItemDetail,
} from "../api";
import { StatechartInspector } from "../components/StatechartInspector";
import {
  BANNER_TONE_CLASSES,
  LeaseCountdown,
  PILL_BRIEF,
  PILL_LANE,
  PILL_NEUTRAL,
  PriorityBadge,
  ReviewLeaseBadge,
  StatusBadge,
} from "../components/StatusBadge";
import {
  buildDetailTabItems,
  type DetailTabId,
  getDetailTabBadgeCounts,
  groupReviewFindings,
  type TicketEditorState,
  type TicketMetadataDraftState,
} from "../components/ticket/helpers";
import { StateTrajectory } from "../components/ticket/StateTrajectory";
import { declaredBlockerReason } from "../components/ticket/declareBlocker";
import { TicketDeclareBlockerSection } from "../components/ticket/TicketDeclareBlockerSection";
import { TicketSpecApprovalSection } from "../components/ticket/TicketSpecApprovalSection";
import { TicketExternalWaitSection } from "../components/ticket/TicketExternalWaitSection";
import { TicketHistoryAndGates } from "../components/ticket/TicketHistoryAndGates";
import { TicketMediaSection } from "../components/ticket/TicketMediaSection";
import { MergePrConfirmDialog } from "../components/ticket/MergePrConfirmDialog";
import { TicketMergePrSection } from "../components/ticket/TicketMergePrSection";
import { TicketPendingGatesSection } from "../components/ticket/TicketPendingGatesSection";
import { TicketPullRequestsAndReviews } from "../components/ticket/TicketPullRequestsAndReviews";
import { statusMovePatch, StatusMoveDialog } from "../components/ticket/StatusMoveDialog";
import { TicketSidebar } from "../components/ticket/TicketSidebar";
import { TicketSpecSection } from "../components/ticket/TicketSpecSection";
import { TicketUsageSection } from "../components/ticket/TicketUsageSection";
import { TicketVerificationSection } from "../components/ticket/TicketVerificationSection";
import { Button } from "../components/ui/Button";
import { cx } from "../components/ui/classes";
import { AlertCircle, ArrowLeft, Link2, Pencil, X } from "../components/ui/icons";
import type { SelectOption } from "../components/ui/Select";
import { Tabs, TabsNavList, TabsPanel } from "../components/ui/Tabs";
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
} from "../router";

export interface TicketDetailViewProps {
  idOrKey: string;
  currentActor?: AuthenticatedActor | null;
  canWriteTasks?: boolean;
  canApproveGates?: boolean;
  refreshNonce: number;
  backLabel: string;
  backHref: string;
  onNavigateWorkspace: () => void;
  onNavigateTicket: (itemKey: string, options?: { replace?: boolean }) => void;
  onNavigateStatechart?: (status: WorkItemStatus) => void;
  onTicketLoaded: (detail: WorkItemDetail) => void;
  onMutated: (message: string) => Promise<void> | void;
}

export function TicketDetailView(props: TicketDetailViewProps) {
  const canWriteTasks = () => props.canWriteTasks !== false;
  const canApproveGates = () => props.canApproveGates !== false;
  const [snapshot, send, actorRef] = useActor(ticketPageMachine);

  const [activeTab, setActiveTab] = createSignal<DetailTabId>("overview");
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
  const nowMs = createNowClock(() =>
    Boolean(detail()?.workItem.leaseExpiresAt || (detail()?.workItem.reviewLeases ?? []).length > 0)
  );
  const loadedItemId = createMemo(() => detail()?.workItem.id ?? "");
  const serverLane = createMemo(() => detail()?.workItem.lane ?? "");
  const serverLabels = createMemo(() => detail()?.workItem.labels.join(", ") ?? "");
  const metadataKey = createMemo(() => `${loadedItemId()}\0${serverLane()}\0${serverLabels()}`);
  const [statusMoveTarget, setStatusMoveTarget] = createSignal<WorkItemStatus | null>(null);
  const [statusMoveBusy, setStatusMoveBusy] = createSignal(false);
  const [mergeConfirmOpen, setMergeConfirmOpen] = createSignal(false);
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
  const maxAttemptsInput = () => snapshot.context.maxAttemptsInput;
  const maxFixRoundsInput = () => snapshot.context.maxFixRoundsInput;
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
    snapshot.matches("resumingExternal") ||
    snapshot.matches("declaringBlocker") ||
    snapshot.matches("approvingSpec") ||
    snapshot.matches("requestingSpecChanges") ||
    snapshot.matches("mergingPr");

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
        setActiveTab("overview");
        setMergeConfirmOpen(false);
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
      setMergeConfirmOpen(false);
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
        setActiveTab("overview");
        setMergeConfirmOpen(false);
        setEditor((draft) => {
          draft.editing = false;
        });
      }
      send({ type: "LOAD", idOrKey });
    }
  );

  createEffect(
    () => detail()?.mergeEligibility?.eligible === true,
    (eligible) => {
      if (!eligible) {
        setMergeConfirmOpen(false);
      }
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
      activeReviewLeases: toActiveReviewLeaseContext(item.reviewLeases),
      nowMs: nowMs(),
      externalWait: item.externalWait,
      trustBoundaryGlobs: currentDetail.project.trustBoundaryGlobs,
    });

    const unfinishedBlockersCount = currentDetail.blockers.filter(
      (blocker) => blocker.status !== "done"
    ).length;
    const caps = getWorkItemCapabilities(machineSnap, {
      nowMs: nowMs(),
      specComplete: isSpecComplete(item),
      unfinishedBlockersCount,
      permissions: { canWriteTasks: canWriteTasks(), actorRole: props.currentActor?.role },
    });
    const declareBlockerEnabled = isActionEnabled(
      getWorkItemCapabilities(machineSnap, {
        nowMs: nowMs(),
        specComplete: isSpecComplete(item),
      }).actions,
      "DECLARE_BLOCKER"
    );
    const otherAllowedTargets = caps.statusTargets;
    const statusOptions: SelectOption[] = Array.from(
      new Set([item.status, ...otherAllowedTargets])
    ).map((status) => ({
      value: status,
      label: WORK_ITEM_STATUS_META[status].label,
    }));
    const hasActiveLease = caps.hasActiveLease;
    const statusSelectDisabled =
      !canWriteTasks() || actionBusy() || otherAllowedTargets.length === 0 || hasActiveLease;

    const hasVerificationSection = packetEntry() !== null || currentDetail.artifactUris.length > 0;
    const tabItems = buildDetailTabItems(
      getDetailTabBadgeCounts(currentDetail, { mode: "page", hasVerificationSection })
    );

    return {
      detail: currentDetail,
      item,
      parentItem: currentDetail.parent,
      packet,
      packetBoundarySet,
      hasVerificationSection,
      tabItems,
      findingsByVerdictId,
      ungroupedFindings,
      pendingGates,
      decidedGates,
      artifactUriByKey,
      allTestsPassed,
      hasBlockingFinding,
      statusOptions,
      hasActiveLease,
      declareBlockerEnabled,
      actions: caps.actions,
      otherAllowedTargets,
      statusSelectDisabled,
      showApproveSpec:
        otherAllowedTargets.includes("ready") && hasAction(caps.actions, "REQUEST_SPEC_CHANGES"),
      showRequestSpecChanges: isActionEnabled(caps.actions, "REQUEST_SPEC_CHANGES"),
    };
  });

  const confirmStatusMove = async (reason: string | undefined) => {
    const target = statusMoveTarget();
    const current = detail()?.workItem;
    if (!target || !current || statusMoveBusy()) {
      return;
    }
    setStatusMoveBusy(true);
    try {
      const updated = await updateWorkItem(
        current.id,
        statusMovePatch(target, current.status, reason)
      );
      setStatusMoveTarget(null);
      void props.onMutated(`Updated ${updated.itemKey}`);
      send({ type: "REFRESH", idOrKey: updated.itemKey });
    } catch (error) {
      toast.error("Update failed", {
        description: error instanceof Error ? error.message : "Failed to update ticket metadata",
      });
    } finally {
      setStatusMoveBusy(false);
    }
  };

  const titleInvalid = () => editor.touched.title && editor.title.trim().length === 0;
  const specInvalid = () => editor.touched.spec && editor.spec.trim().length === 0;

  const enterEditMode = () => {
    if (!canWriteTasks()) return;
    const item = detail()?.workItem;
    if (!item) return;
    setActiveTab("overview");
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
                <Tabs
                  value={activeTab()}
                  onValueChange={setActiveTab}
                  class="flex min-w-0 flex-col gap-5"
                >
                  <div class="border-b border-border-subtle">
                    <TabsNavList
                      ariaLabel="Ticket detail sections"
                      items={d().tabItems}
                      class="flex-nowrap overflow-x-auto scrollbar-none"
                    />
                  </div>

                  <TabsPanel value="overview" keepMounted class="flex flex-col gap-5">
                    <Show when={activeTab() === "overview"}>
                      <Show
                        when={
                          Boolean(item().activeLeaseActorId && item().leaseExpiresAt) ||
                          (item().reviewLeases ?? []).length > 0
                        }
                      >
                        <section class="flex flex-col gap-2.5 rounded-xl border border-status-active-fg/30 bg-status-active-bg/30 p-4">
                          <h2 class="m-0 text-xs font-semibold uppercase tracking-wider text-status-active-fg">
                            Active Lease
                          </h2>
                          <div class="flex flex-col gap-1.5">
                            <Show when={item().activeLeaseActorId && item().leaseExpiresAt}>
                              <div class="flex flex-wrap items-center gap-2">
                                <LeaseCountdown
                                  actorId={item().activeLeaseActorId}
                                  expiresAt={item().leaseExpiresAt}
                                  nowMs={nowMs()}
                                  status={item().status}
                                />
                                <Show when={item().activeFencingToken > 0}>
                                  <span class={cx(PILL_NEUTRAL, "font-mono")}>
                                    Fencing token #{item().activeFencingToken}
                                  </span>
                                </Show>
                              </div>
                            </Show>
                            <For each={item().reviewLeases ?? []} keyed={(lease) => lease.leaseId}>
                              {(lease) => <ReviewLeaseBadge lease={lease()} nowMs={nowMs()} />}
                            </For>
                          </div>
                        </section>
                      </Show>

                      <Show
                        when={hasAction(d().actions, "RESUME_FROM_EXTERNAL") && item().externalWait}
                      >
                        {(wait) => (
                          <TicketExternalWaitSection
                            wait={wait()}
                            canWriteTasks={canWriteTasks()}
                            resumeEnabled={isActionEnabled(d().actions, "RESUME_FROM_EXTERNAL")}
                            actionBusy={actionBusy()}
                            onResume={() => send({ type: "RESUME_EXTERNAL" })}
                          />
                        )}
                      </Show>

                      <TicketSpecApprovalSection
                        variant="page"
                        workItemId={item().id}
                        specFeedback={item().specFeedback}
                        showApprove={d().showApproveSpec}
                        showRequestChanges={d().showRequestSpecChanges}
                        actionBusy={actionBusy()}
                        onApprove={() => send({ type: "APPROVE_SPEC" })}
                        onRequestChanges={(reason) =>
                          send({ type: "REQUEST_SPEC_CHANGES", reason })
                        }
                      />

                      <TicketDeclareBlockerSection
                        variant="page"
                        workItemId={item().id}
                        offered={d().declareBlockerEnabled}
                        canWriteTasks={canWriteTasks()}
                        isLeaseHolder={props.currentActor?.id === item().activeLeaseActorId}
                        recordedReason={declaredBlockerReason(item().status, d().detail.events)}
                        actionBusy={actionBusy()}
                        onDeclare={(reason) => send({ type: "DECLARE_BLOCKER", reason })}
                      />

                      <TicketPendingGatesSection
                        pendingGates={d().pendingGates}
                        canApproveGates={canApproveGates()}
                        decisionNote={decisionNote()}
                        actionBusy={actionBusy()}
                        variant="card"
                        onDecisionNoteChange={(value) => send({ type: "SET_DECISION_NOTE", value })}
                        onDecideGate={(gateId, decision) =>
                          send({ type: "DECIDE_GATE", gateId, decision })
                        }
                      />

                      <TicketMergePrSection
                        eligibility={d().detail.mergeEligibility}
                        canApproveGates={canApproveGates()}
                        actionBusy={actionBusy()}
                        variant="card"
                        onRequestMerge={() => setMergeConfirmOpen(true)}
                      />

                      <TicketSpecSection
                        specMarkdown={item().specMarkdown}
                        acceptanceCriteria={item().acceptanceCriteria}
                        packet={packet()}
                        allTestsPassed={d().allTestsPassed}
                        hasBlockingFinding={d().hasBlockingFinding}
                        canWriteTasks={canWriteTasks()}
                        specMode={editor.specMode}
                        editing={editor.editing}
                        title={editor.title}
                        spec={editor.spec}
                        criteria={editor.criteria}
                        titleInvalid={titleInvalid()}
                        specInvalid={specInvalid()}
                        actionBusy={actionBusy()}
                        savingContent={savingContent()}
                        onSpecModeChange={(mode) =>
                          setEditor((draft) => {
                            draft.specMode = mode;
                          })
                        }
                        onTitleChange={(val) =>
                          setEditor((draft) => {
                            draft.title = val;
                          })
                        }
                        onSpecChange={(val) =>
                          setEditor((draft) => {
                            draft.spec = val;
                          })
                        }
                        onCriteriaChange={(val) =>
                          setEditor((draft) => {
                            draft.criteria = val;
                          })
                        }
                        onTitleBlur={() =>
                          setEditor((draft) => {
                            draft.touched.title = true;
                          })
                        }
                        onSpecBlur={() =>
                          setEditor((draft) => {
                            draft.touched.spec = true;
                          })
                        }
                        onTitleInputRef={(el) => {
                          titleInputRef = el;
                        }}
                        onSpecInputRef={(el) => {
                          specInputRef = el;
                        }}
                        onSubmit={handleSaveContent}
                        onCancel={() =>
                          setEditor((draft) => {
                            draft.editing = false;
                          })
                        }
                      />
                    </Show>
                  </TabsPanel>

                  <TabsPanel value="reviews" keepMounted class="flex flex-col gap-5">
                    <Show when={activeTab() === "reviews"}>
                      <Show
                        when={
                          d().detail.pullRequests.length > 0 ||
                          d().detail.reviewVerdicts.length > 0 ||
                          d().detail.reviewFindings.length > 0 ||
                          d().hasVerificationSection
                        }
                        fallback={
                          <section class="rounded-xl border border-border-subtle bg-surface p-4 sm:p-5">
                            <p class="m-0 text-xs text-text-muted">
                              No pull requests, verification packets, or review verdicts recorded
                              yet.
                            </p>
                          </section>
                        }
                      >
                        <TicketVerificationSection
                          packetEntry={packetEntry()}
                          packetBoundarySet={d().packetBoundarySet}
                          artifactUris={d().detail.artifactUris}
                        />

                        <TicketPullRequestsAndReviews
                          pullRequests={d().detail.pullRequests}
                          targetRepo={d().detail.targetRepo}
                          reviewVerdicts={d().detail.reviewVerdicts}
                          reviewFindings={d().detail.reviewFindings}
                          lastReviewedSha={d().detail.lastReviewedSha}
                          findingsByVerdictId={d().findingsByVerdictId}
                          ungroupedFindings={d().ungroupedFindings}
                          mergeEligibility={d().detail.mergeEligibility}
                          canApproveGates={canApproveGates()}
                          actionBusy={actionBusy()}
                          onRequestMerge={() => setMergeConfirmOpen(true)}
                        />
                      </Show>
                    </Show>
                  </TabsPanel>

                  <TabsPanel value="media" keepMounted class="flex flex-col gap-5">
                    <Show when={activeTab() === "media"}>
                      <TicketMediaSection media={d().detail.media} variant="card" />
                    </Show>
                  </TabsPanel>

                  <TabsPanel value="activity" keepMounted class="flex flex-col gap-5">
                    <Show when={activeTab() === "activity"}>
                      <TicketHistoryAndGates
                        checkpoints={d().detail.checkpoints}
                        trustBoundaryGlobs={d().detail.project.trustBoundaryGlobs}
                        artifactUriByKey={d().artifactUriByKey}
                        decidedGates={d().decidedGates}
                        events={d().detail.events}
                        roleMessages={d().detail.roleMessages}
                      />

                      <TicketUsageSection
                        usageSummary={d().detail.usageSummary}
                        usageEvents={d().detail.usageEvents}
                      />
                    </Show>
                  </TabsPanel>

                  <TabsPanel value="state" keepMounted class="flex flex-col gap-5">
                    <Show when={activeTab() === "state"}>
                      <StateTrajectory
                        workItem={item()}
                        events={d().detail.trajectoryEvents ?? d().detail.events}
                        checkpoints={d().detail.checkpoints}
                        reviewVerdicts={d().detail.reviewVerdicts}
                        reviewFindings={d().detail.reviewFindings}
                        approvalGates={d().detail.approvalGates}
                        nowMs={nowMs()}
                      />

                      <StatechartInspector
                        detail={d().detail}
                        nowMs={nowMs()}
                        onNavigateStatechart={props.onNavigateStatechart}
                      />
                    </Show>
                  </TabsPanel>
                </Tabs>

                <TicketSidebar
                  detail={d().detail}
                  actions={d().actions}
                  statusOptions={d().statusOptions}
                  otherAllowedTargets={d().otherAllowedTargets}
                  hasActiveLease={d().hasActiveLease}
                  statusSelectDisabled={d().statusSelectDisabled || statusMoveBusy()}
                  canWriteTasks={canWriteTasks()}
                  canApproveGates={canApproveGates()}
                  actionBusy={actionBusy() || statusMoveBusy()}
                  statusChangeLocked={statusMoveTarget() !== null || statusMoveBusy()}
                  onRequestStatusChange={(status) => {
                    if (statusMoveTarget() !== null || statusMoveBusy()) {
                      return;
                    }
                    if (!d().otherAllowedTargets.includes(status)) {
                      return;
                    }
                    setStatusMoveTarget(status);
                  }}
                  maxAttemptsInput={maxAttemptsInput()}
                  maxFixRoundsInput={maxFixRoundsInput()}
                  maxTurnsInput={maxTurnsInput()}
                  maxCostInput={maxCostInput()}
                  laneDraft={metadataDraft.lane}
                  labelsDraft={metadataDraft.labels}
                  onMaxAttemptsChange={(value) => send({ type: "SET_MAX_ATTEMPTS", value })}
                  onMaxFixRoundsChange={(value) => send({ type: "SET_MAX_FIX_ROUNDS", value })}
                  onMaxTurnsChange={(value) => send({ type: "SET_MAX_TURNS", value })}
                  onMaxCostChange={(value) => send({ type: "SET_MAX_COST", value })}
                  onResetQuarantine={() => send({ type: "RESET_QUARANTINE" })}
                  onSaveMetadata={(patch) => send({ type: "SAVE_METADATA", patch })}
                  onLaneDraftChange={(val) =>
                    setMetadataDraft((draft) => {
                      draft.lane = val;
                    })
                  }
                  onLabelsDraftChange={(val) =>
                    setMetadataDraft((draft) => {
                      draft.labels = val;
                    })
                  }
                  onApplyLane={handleApplyLane}
                  onApplyLabels={handleApplyLabels}
                  onCopyPermalink={(currentDetail) => void handleCopyPermalink(currentDetail)}
                  onTicketLinkClick={handleTicketLinkClick}
                />
                <StatusMoveDialog
                  item={
                    statusMoveTarget()
                      ? {
                          id: d().item.id,
                          itemKey: d().item.itemKey,
                          title: d().item.title,
                          status: d().item.status,
                        }
                      : null
                  }
                  targetStatus={statusMoveTarget()}
                  pending={statusMoveBusy()}
                  onOpenChange={(open) => {
                    if (!open && !statusMoveBusy()) {
                      setStatusMoveTarget(null);
                    }
                  }}
                  onConfirm={(reason) => void confirmStatusMove(reason)}
                />
                <MergePrConfirmDialog
                  open={mergeConfirmOpen()}
                  itemKey={d().item.itemKey}
                  eligibility={d().detail.mergeEligibility}
                  pending={snapshot.matches("mergingPr")}
                  onOpenChange={(open) => {
                    if (!open && !snapshot.matches("mergingPr")) {
                      setMergeConfirmOpen(false);
                    }
                  }}
                  onConfirm={() => {
                    const eligibility = d().detail.mergeEligibility;
                    const pr = eligibility?.pr;
                    if (!eligibility?.eligible || !pr || actionBusy()) {
                      return;
                    }
                    send({
                      type: "MERGE_PR",
                      prNumber: pr.prNumber,
                      headSha: pr.headSha,
                      mergeMethod: eligibility.defaultMergeMethod,
                    });
                  }}
                />
              </div>
            </div>
          );
        }}
      </Match>
    </Switch>
  );
}
