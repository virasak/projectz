import { Listbox, ListboxItem } from "@ui-sdk/solid/listbox";
import {
  createEffect,
  createMemo,
  createSignal,
  createStore,
  createUniqueId,
  For,
  Show,
  untrack,
} from "solid-js";
import { isSpecComplete } from "../../../src/domain/state-machine";
import {
  fetchVerificationPacket,
  fetchWorkItemDetail,
  formatPrLabel,
  getTrustBoundaryMatches,
  type ProjectInbox,
  type ProjectRepositoryRecord,
  sendWorkItemCommand,
  type VerificationPacket,
  type WorkItemDetail,
  type WorkItemRecord,
} from "../api";
import { readStoredInboxOrder, writeStoredInboxOrder } from "../components/app/shellStorage";
import { InlineMarkdown, MarkdownView } from "../components/MarkdownView";
import { QuarantineBudgetFields } from "../components/QuarantineBudgetFields";
import {
  BANNER_TONE_CLASSES,
  BudgetMeter,
  PILL_BASE,
  PILL_BOUNDARY,
  PILL_NEUTRAL,
  PriorityBadge,
  STATUS_PILL_CLASSES,
  StatusBadge,
} from "../components/StatusBadge";
import { formatCiStatusPill } from "../components/ticket/helpers";
import { TicketSpecApprovalSection } from "../components/ticket/TicketSpecApprovalSection";
import { Button } from "../components/ui/Button";
import { cx } from "../components/ui/classes";
import { Field, FieldLabel, Label, TextInput } from "../components/ui/Field";
import { AlertCircle, CheckCircle2, ExternalLink, Inbox } from "../components/ui/icons";
import { PaginationBar } from "../components/ui/PaginationBar";
import { Select } from "../components/ui/Select";
import { toast } from "../components/ui/Toast";
import { VerdictSummaryPills } from "../components/VerdictSummaryPills";
import {
  getDefaultQuarantineResetInputs,
  type QuarantineResetInputs,
  validateAndBuildBudgetOverride,
} from "../lib/budgetReset";
import { isAbortError } from "../lib/errors";
import { formatTimestamp } from "../lib/format";
import {
  buildInboxRows,
  INBOX_ORDER_OPTIONS,
  type InboxOrderMode,
  pageForRowId,
  parseInboxOrderMode,
  sortInboxRows,
} from "../lib/inboxItems";
import { DEFAULT_INBOX_PAGE_SIZE, type PageSize, paginateItems } from "../lib/pagination";
import { isSafeLinkUrl } from "../router";

interface InboxViewProps {
  inbox: ProjectInbox;
  repositories?: readonly ProjectRepositoryRecord[];
  canApproveGates?: boolean;
  canDecideSpecs?: boolean;
  refreshNonce: number;
  onSelectWorkItem: (id: string) => void;
  onMutated: (message: string) => Promise<void> | void;
}

interface PacketEntry {
  key: string;
  packet: VerificationPacket | null;
  error: string | null;
}

interface SelectedItemState {
  projectId: string | null;
  workItemId: string | null;
  detail: WorkItemDetail | null;
  packet: PacketEntry | null;
  error: string | null;
  loading: boolean;
}

interface InboxDataState {
  selected: SelectedItemState;
  busyId: string | null;
  actionError: string | null;
}

interface InboxDraftState {
  notesByGateId: Record<string, string>;
  overridesByItemId: Record<string, QuarantineResetInputs>;
}

interface InboxCursor {
  projectId: string;
  page: number;
  pickedId: string | null;
}

export function InboxView(props: InboxViewProps) {
  const canApproveGates = () => props.canApproveGates !== false;
  const canDecideSpecs = () => props.canDecideSpecs === true;
  const specApprovalItems = () => props.inbox.awaitingSpecApprovalItems ?? [];
  const headingId = createUniqueId();
  const orderSelectId = createUniqueId();
  const [inboxOrder, setInboxOrder] = createSignal<InboxOrderMode>(readStoredInboxOrder());
  const [inboxData, setInboxData] = createStore<InboxDataState>({
    selected: {
      projectId: null,
      workItemId: null,
      detail: null,
      packet: null,
      error: null,
      loading: false,
    },
    busyId: null,
    actionError: null,
  });
  const [drafts, setDrafts] = createStore<InboxDraftState>({
    notesByGateId: {},
    overridesByItemId: {},
  });

  const baseInboxRows = createMemo(() => buildInboxRows(props.inbox));
  const inboxRows = createMemo(() => sortInboxRows(baseInboxRows(), inboxOrder()));
  const [cursor, setCursor] = createSignal<InboxCursor | null>(null);
  const [inboxPageSize] = createSignal<PageSize>(DEFAULT_INBOX_PAGE_SIZE);
  const inboxPage = createMemo(() => {
    const state = cursor();
    return state && state.projectId === props.inbox.projectId ? state.page : 1;
  });
  const pickedId = createMemo(() => {
    const state = cursor();
    return state && state.projectId === props.inbox.projectId ? state.pickedId : null;
  });
  const inboxSlice = createMemo(() => paginateItems(inboxRows(), inboxPage(), inboxPageSize()));

  const desiredCursor = createMemo<InboxCursor>(() => {
    const projectId = props.inbox.projectId;
    const rows = inboxRows();
    const pageSize = inboxPageSize();
    const state = cursor();

    if (rows.length === 0) {
      return { projectId, page: 1, pickedId: null };
    }

    if (!state || state.projectId !== projectId) {
      const firstPage = paginateItems(rows, 1, pageSize);
      return { projectId, page: 1, pickedId: firstPage.items[0]?.id ?? null };
    }

    const pickedPage = pageForRowId(rows, state.pickedId, pageSize);
    if (pickedPage !== null && state.pickedId !== null) {
      return { projectId, page: pickedPage, pickedId: state.pickedId };
    }

    const clamped = paginateItems(rows, state.page, pageSize);
    return { projectId, page: clamped.page, pickedId: clamped.items[0]?.id ?? null };
  });

  createEffect(desiredCursor, (next) => {
    setCursor((prev) =>
      prev &&
      prev.projectId === next.projectId &&
      prev.page === next.page &&
      prev.pickedId === next.pickedId
        ? prev
        : next
    );
  });

  const [paneOpen, setPaneOpen] = createSignal(false);
  const [focusSelectedOption, setFocusSelectedOption] = createSignal(false);
  let listRoot: HTMLDivElement | undefined;

  const selectedId = createMemo(() => {
    const visibleRows = inboxSlice().items;
    if (visibleRows.length === 0) {
      return null;
    }
    const picked = pickedId();
    if (picked !== null && visibleRows.some((row) => row.id === picked)) {
      return picked;
    }
    return visibleRows[0]?.id ?? null;
  });

  const selectedRow = createMemo(
    () => inboxSlice().items.find((row) => row.id === selectedId()) ?? null
  );

  const handlePageChange = (next: number) => {
    const slice = paginateItems(inboxRows(), next, inboxPageSize());
    setCursor({
      projectId: props.inbox.projectId,
      page: slice.page,
      pickedId: slice.items[0]?.id ?? null,
    });
  };

  const selectedGates = createMemo(() => {
    const id = selectedId();
    if (id === null) {
      return [];
    }
    return props.inbox.pendingGates.filter((gate) => gate.workItemId === id);
  });

  const openReadingPane = () => {
    setPaneOpen(true);
  };

  const handleBackToInbox = () => {
    setPaneOpen(false);
    setFocusSelectedOption(true);
  };

  createEffect(
    () => focusSelectedOption(),
    (shouldFocus) => {
      if (!shouldFocus) {
        return;
      }
      queueMicrotask(() => {
        listRoot?.querySelector<HTMLElement>('[role="option"][aria-selected="true"]')?.focus();
        setFocusSelectedOption(false);
      });
    }
  );

  const matchesSelected = (id: string) =>
    inboxData.selected.projectId === props.inbox.projectId && inboxData.selected.workItemId === id;

  const detailForItem = (id: string): WorkItemDetail | null =>
    matchesSelected(id) ? inboxData.selected.detail : null;

  const packetForItem = (id: string): PacketEntry | null =>
    matchesSelected(id) ? inboxData.selected.packet : null;

  const errorForItem = (id: string): string | null =>
    matchesSelected(id) ? inboxData.selected.error : null;

  const isLoadingForItem = (id: string): boolean => {
    if (props.refreshNonce < 0) {
      return false;
    }
    if (!matchesSelected(id)) {
      return true;
    }
    return inboxData.selected.loading;
  };

  const fetchKey = createMemo(
    () => `${props.inbox.projectId}\0${selectedId() ?? ""}\0${props.refreshNonce}`
  );

  createEffect(fetchKey, () => {
    const projectId = untrack(() => props.inbox.projectId);
    const id = untrack(selectedId);
    const nonce = untrack(() => props.refreshNonce);
    if (nonce < 0 || id === null) {
      setInboxData((draft) => {
        draft.selected = {
          projectId: null,
          workItemId: null,
          detail: null,
          packet: null,
          error: null,
          loading: false,
        };
      });
      return;
    }

    const controller = new AbortController();
    setInboxData((draft) => {
      const sameItem =
        draft.selected.projectId === projectId && draft.selected.workItemId === id;
      draft.selected = {
        projectId,
        workItemId: id,
        detail: sameItem ? draft.selected.detail : null,
        packet: sameItem ? draft.selected.packet : null,
        error: null,
        loading: true,
      };
    });

    void (async () => {
      try {
        const detail = await fetchWorkItemDetail(id, { signal: controller.signal });
        if (controller.signal.aborted) {
          return;
        }
        const packetKey =
          detail.pullRequests.find((pr) => pr.verificationR2Key)?.verificationR2Key ??
          detail.artifactUris.find((u) => u.r2Key.includes("verification-"))?.r2Key ??
          null;

        let packetEntry: PacketEntry | null = null;
        if (packetKey) {
          try {
            const packet = await fetchVerificationPacket(packetKey, { signal: controller.signal });
            if (controller.signal.aborted) {
              return;
            }
            packetEntry = { key: packetKey, packet, error: null };
          } catch (err: unknown) {
            if (controller.signal.aborted || isAbortError(err)) {
              return;
            }
            packetEntry = {
              key: packetKey,
              packet: null,
              error: err instanceof Error ? err.message : "Failed to load verification packet",
            };
          }
        }

        if (controller.signal.aborted) {
          return;
        }
        // Commit detail and packet together so a live refresh never flickers the packet section.
        setInboxData((draft) => {
          draft.selected = {
            projectId,
            workItemId: id,
            detail,
            packet: packetEntry,
            error: null,
            loading: false,
          };
        });
      } catch (err: unknown) {
        if (controller.signal.aborted || isAbortError(err)) {
          return;
        }
        const message = err instanceof Error ? err.message : "Failed to load work item details";
        setInboxData((draft) => {
          const sameItem =
            draft.selected.projectId === projectId && draft.selected.workItemId === id;
          draft.selected = {
            projectId,
            workItemId: id,
            detail: sameItem ? draft.selected.detail : null,
            packet: sameItem ? draft.selected.packet : null,
            error: message,
            loading: false,
          };
        });
      }
    })();

    return () => {
      controller.abort();
    };
  });

  const handleGateDecision = async (
    workItemId: string,
    gateId: string,
    itemKey: string,
    decision: "approved" | "rejected"
  ) => {
    if (!canApproveGates()) {
      return;
    }
    setInboxData((draft) => {
      draft.busyId = gateId;
      draft.actionError = null;
    });
    try {
      const note = drafts.notesByGateId[gateId];
      const trimmedNote = note && note.trim().length > 0 ? note.trim() : undefined;
      await sendWorkItemCommand(workItemId, {
        type: "decide_approval_gate",
        gateId,
        decision,
        decisionNote: trimmedNote,
      });
      setDrafts((draft) => {
        delete draft.notesByGateId[gateId];
      });
      await props.onMutated(
        decision === "approved"
          ? `Approved gate for ${itemKey}`
          : `Requested changes for ${itemKey}`
      );
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : "Failed to decide gate";
      setInboxData((draft) => {
        draft.actionError = message;
      });
      toast.error("Gate decision failed", { description: message });
    } finally {
      setInboxData((draft) => {
        draft.busyId = null;
      });
    }
  };

  const getInputsForItem = (item: WorkItemRecord): QuarantineResetInputs =>
    drafts.overridesByItemId[item.id] ?? getDefaultQuarantineResetInputs(item);

  const handleResetQuarantine = async (workItemId: string, itemKey: string) => {
    if (!canApproveGates()) {
      return;
    }
    const item = props.inbox.quarantinedItems.find((entry) => entry.id === workItemId);
    if (!item) {
      return;
    }
    const validation = validateAndBuildBudgetOverride(item, getInputsForItem(item));
    if (validation.budgetOverride === null) {
      return;
    }

    setInboxData((draft) => {
      draft.busyId = workItemId;
      draft.actionError = null;
    });
    try {
      await sendWorkItemCommand(workItemId, {
        type: "reset_quarantine",
        budgetOverride: validation.budgetOverride,
      });
      setDrafts((draft) => {
        delete draft.overridesByItemId[workItemId];
      });
      await props.onMutated(`Reset quarantine budget and requeued ${itemKey}`);
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : "Failed to reset quarantine";
      setInboxData((draft) => {
        draft.actionError = message;
      });
      toast.error("Failed to reset quarantine", { description: message });
    } finally {
      setInboxData((draft) => {
        draft.busyId = null;
      });
    }
  };

  const requestSpecChanges = async (workItemId: string, itemKey: string, reason: string) => {
    if (!canDecideSpecs()) {
      return;
    }
    const note = reason.trim();
    if (note.length === 0) {
      setInboxData((draft) => {
        draft.actionError = "Spec change feedback is required.";
      });
      return;
    }
    setInboxData((draft) => {
      draft.busyId = workItemId;
      draft.actionError = null;
    });
    try {
      await sendWorkItemCommand(workItemId, {
        type: "request_spec_changes",
        reason: note,
      });
      await props.onMutated(`Requested spec changes on ${itemKey}`);
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : "Failed to request spec changes";
      setInboxData((draft) => {
        draft.actionError = message;
      });
      toast.error("Failed to request spec changes", { description: message });
    } finally {
      setInboxData((draft) => {
        draft.busyId = null;
      });
    }
  };

  const approveSpec = async (workItemId: string, itemKey: string) => {
    if (!canDecideSpecs()) {
      return;
    }
    setInboxData((draft) => {
      draft.busyId = workItemId;
      draft.actionError = null;
    });
    try {
      await sendWorkItemCommand(workItemId, {
        type: "approve_spec",
      });
      await props.onMutated(`Approved spec for ${itemKey}`);
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : "Failed to approve spec";
      setInboxData((draft) => {
        draft.actionError = message;
      });
      toast.error("Failed to approve spec", { description: message });
    } finally {
      setInboxData((draft) => {
        draft.busyId = null;
      });
    }
  };

  const totalCount = () =>
    props.inbox.pendingGates.length +
    props.inbox.quarantinedItems.length +
    specApprovalItems().length;

  return (
    <section aria-labelledby={headingId} class="flex flex-col gap-4">
      <div class="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 id={headingId} class="m-0 text-xl font-semibold tracking-tight text-text-primary">
            Human Review &amp; Approval Inbox
          </h1>
          <p class="mt-0.5 mb-0 text-xs text-text-secondary">
            <span class="tabular-nums">{props.inbox.pendingGates.length}</span> pending approval
            gate(s) · <span class="tabular-nums">{specApprovalItems().length}</span> spec
            approval(s) · <span class="tabular-nums">{props.inbox.quarantinedItems.length}</span>{" "}
            quarantined item(s)
          </p>
        </div>
      </div>

      <Show when={!canApproveGates()}>
        <div
          class={cx(
            "flex items-center gap-2 rounded-lg border px-3.5 py-2.5 text-xs",
            BANNER_TONE_CLASSES.info
          )}
          role="status"
          data-scope-note="approvals:decide"
        >
          <AlertCircle class="size-3.5 shrink-0" aria-hidden="true" />
          <span>
            Read-only mode: approving gates and resetting quarantined items require a human actor
            with <code class="font-mono">approvals:decide</code> scope.
          </span>
        </div>
      </Show>

      <Show when={inboxData.actionError}>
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

      <Show when={totalCount() === 0}>
        <div class="flex flex-col items-start gap-2 rounded-xl border border-border-subtle bg-surface p-6">
          <div class="inline-flex size-9 items-center justify-center rounded-lg bg-surface-muted text-text-secondary">
            <Inbox class="size-4" aria-hidden="true" />
          </div>
          <h2 class="m-0 text-base font-semibold text-text-primary">Inbox Clear</h2>
          <p class="m-0 text-sm text-text-secondary">
            No work items are currently awaiting human approval, waiting on spec approval, or
            quarantined for budget breaches.
          </p>
        </div>
      </Show>

      <Show when={totalCount() > 0 && selectedId()}>
        {(activeId) => (
          <div class="grid grid-cols-1 gap-4 lg:grid-cols-[minmax(16rem,22rem)_minmax(0,1fr)]">
            <div
              data-inbox-pane="list"
              class={cx(
                "flex min-w-0 flex-col gap-2 lg:sticky lg:top-0 lg:max-h-[calc(100dvh-8rem)]",
                paneOpen() && "max-lg:hidden"
              )}
            >
              <div class="flex items-center gap-2">
                <Label for={orderSelectId} class="shrink-0 text-xs font-medium text-text-secondary">
                  Order by
                </Label>
                <Select
                  id={orderSelectId}
                  ariaLabel="Order by"
                  class="min-w-0 flex-1"
                  value={inboxOrder()}
                  onValueChange={(val) => {
                    const parsed = parseInboxOrderMode(val);
                    if (!parsed) {
                      return;
                    }
                    const currentId = selectedId();
                    const nextRows = sortInboxRows(baseInboxRows(), parsed);
                    const targetPage = pageForRowId(nextRows, currentId, inboxPageSize()) ?? 1;
                    setInboxOrder(parsed);
                    setCursor({
                      projectId: props.inbox.projectId,
                      page: targetPage,
                      pickedId: currentId,
                    });
                    writeStoredInboxOrder(parsed);
                  }}
                  options={INBOX_ORDER_OPTIONS}
                />
              </div>
              <Listbox
                ref={(element) => {
                  listRoot = element;
                }}
                aria-label="Approval inbox"
                loop={false}
                class="flex min-h-0 flex-1 flex-col gap-2 lg:overflow-y-auto"
                value={activeId()}
                onValueChange={(value) => {
                  if (typeof value === "string") {
                    setCursor({
                      projectId: props.inbox.projectId,
                      page: inboxSlice().page,
                      pickedId: value,
                    });
                  }
                }}
                onClick={openReadingPane}
                onKeyDown={(event) => {
                  if (event.key === "Enter" || event.key === " ") {
                    openReadingPane();
                  }
                }}
              >
                <For each={inboxSlice().items}>
                  {(row) => (
                    <ListboxItem
                      value={row.id}
                      class="cursor-pointer rounded-lg border border-border-subtle bg-surface px-3 py-2 text-left outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring aria-selected:bg-surface-muted"
                    >
                      <span class="block truncate text-sm font-medium text-text-primary">
                        {row.title}
                      </span>
                      <span class="mt-1 flex flex-wrap items-center gap-1">
                        <span class={cx(PILL_NEUTRAL, "font-mono")}>{row.itemKey}</span>
                        <Show when={row.priority !== null ? { value: row.priority } : null}>
                          {(p) => <PriorityBadge priority={p().value} />}
                        </Show>
                        <For each={row.gateTypes}>
                          {(gateType) => <span class={PILL_BOUNDARY}>{gateType}</span>}
                        </For>
                        <Show when={row.awaitingSpec}>
                          <span class={PILL_NEUTRAL}>Spec</span>
                        </Show>
                        <Show when={row.quarantined}>
                          <span class={PILL_NEUTRAL}>Quarantine</span>
                        </Show>
                      </span>
                      <span class="mt-1 block truncate text-xs text-text-muted">{row.snippet}</span>
                      <Show when={row.updatedAt}>
                        {(updatedAt) => (
                          <span
                            class="mt-1 block text-[11px] text-text-muted tabular-nums"
                            data-inbox-updated="true"
                          >
                            Updated {formatTimestamp(updatedAt())}
                          </span>
                        )}
                      </Show>
                    </ListboxItem>
                  )}
                </For>
              </Listbox>
              <PaginationBar
                ariaLabel="Approval inbox pagination"
                page={inboxSlice().page}
                pageSize={inboxPageSize()}
                totalItems={inboxRows().length}
                defaultPageSize={DEFAULT_INBOX_PAGE_SIZE}
                compact={true}
                onPageChange={handlePageChange}
                class="shrink-0 pt-1"
              />
            </div>

            <div
              data-inbox-pane="reading"
              aria-busy={isLoadingForItem(activeId()) ? "true" : undefined}
              class={cx("flex min-w-0 flex-col gap-4", !paneOpen() && "max-lg:hidden")}
            >
              <Show when={selectedRow()}>
                {(row) => (
                  <div class="flex flex-wrap items-start justify-between gap-3">
                    <div class="flex min-w-0 flex-col items-start gap-1.5">
                      <Button
                        type="button"
                        size="sm"
                        class="lg:hidden"
                        data-action="inbox-back"
                        onClick={handleBackToInbox}
                      >
                        Back to inbox
                      </Button>
                      <span class={cx(PILL_NEUTRAL, "font-mono")}>{row().itemKey}</span>
                      <h2 class="m-0 truncate text-base font-semibold tracking-tight text-text-primary">
                        {row().title}
                      </h2>
                    </div>
                    <Button
                      type="button"
                      size="sm"
                      onClick={() => props.onSelectWorkItem(row().id)}
                    >
                      Open ticket
                    </Button>
                  </div>
                )}
              </Show>

              <Show when={isLoadingForItem(activeId()) && !detailForItem(activeId())}>
                <p
                  class="m-0 text-sm text-text-secondary"
                  role="status"
                  data-inbox-loading="true"
                >
                  Loading ticket details and verification packet…
                </p>
              </Show>

              <Show
                when={
                  specApprovalItems().some((item) => item.id === activeId())
                    ? undefined
                    : errorForItem(activeId())
                }
              >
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
                    <span>Failed to load ticket details: {err()}</span>
                  </div>
                )}
              </Show>

              <div class="flex flex-col gap-4">
                <For each={selectedGates()}>
                  {(gate) => {
                    const detail = () => detailForItem(gate.workItemId);
                    const packetEntry = () => packetForItem(gate.workItemId);
                    const packet = () => packetEntry()?.packet ?? null;
                    const globs = () =>
                      props.inbox.trustBoundaryGlobs ?? detail()?.project.trustBoundaryGlobs ?? [];
                    const filesChanged = () =>
                      packet()?.filesChanged ??
                      detail()?.checkpoints.flatMap((cp) => cp.filesTouched) ??
                      [];
                    const uniqueFiles = createMemo(() => Array.from(new Set(filesChanged())));
                    const boundaryMatches = createMemo(() =>
                      getTrustBoundaryMatches(uniqueFiles(), globs())
                    );
                    const primaryPr = () => detail()?.pullRequests[0] ?? null;
                    const criteriaCaptionId = `criteria-caption-${gate.id}`;
                    const commandsCaptionId = `commands-caption-${gate.id}`;

                    const allTestsPassed = () => {
                      const p = packet();
                      return (
                        p !== null &&
                        p.testsRun.length > 0 &&
                        p.testsRun.every((test) => test.passed)
                      );
                    };
                    const hasBlockingFinding = () =>
                      detail()?.reviewFindings.some(
                        (f) =>
                          !f.isResolved &&
                          (f.verdict === "changes_requested" ||
                            f.severity === "error" ||
                            f.severity === "critical")
                      ) ?? false;

                    return (
                      <article
                        class="flex flex-col gap-4 rounded-xl border border-border-subtle border-l-4 border-l-status-approval-fg bg-surface p-4 shadow-2xs sm:p-5"
                        data-kind="approval"
                        aria-labelledby={`gate-title-${gate.id}`}
                      >
                        <div class="flex flex-wrap items-start justify-between gap-3">
                          <div class="flex min-w-0 flex-col gap-1.5">
                            <div class="flex flex-wrap items-center gap-1.5">
                              <span class={cx(PILL_NEUTRAL, "font-mono")}>{gate.itemKey}</span>
                              <Show when={detail()}>
                                {(d) => <PriorityBadge priority={d().workItem.priority} />}
                              </Show>
                              <StatusBadge status="awaiting_human_approval" />
                              <span class={PILL_BOUNDARY}>{gate.gateType}</span>
                              <span class={cx(PILL_NEUTRAL, "font-mono tabular-nums")}>
                                Blast radius: {uniqueFiles().length} file(s) ·{" "}
                                {boundaryMatches().length} trust-boundary
                              </span>
                            </div>
                            <h2
                              id={`gate-title-${gate.id}`}
                              class="m-0 text-base font-semibold tracking-tight text-text-primary"
                            >
                              {gate.workItemTitle}
                            </h2>
                          </div>
                        </div>

                        <div class="text-sm text-text-primary">
                          <strong>Gate Reason:</strong> {gate.reason}{" "}
                          <span class="text-xs text-text-muted">
                            (Requested by {gate.requestedBy})
                          </span>
                        </div>

                        <Show when={boundaryMatches().length > 0}>
                          <div class="flex flex-col gap-1.5">
                            <div class="text-xs font-medium text-text-muted">
                              Trust-Boundary Matched Files
                            </div>
                            <ul class="m-0 flex list-none flex-wrap gap-1.5 p-0">
                              <For each={boundaryMatches()}>
                                {(file) => (
                                  <li>
                                    <span class={cx(PILL_BOUNDARY, "font-mono")}>{file}</span>
                                  </li>
                                )}
                              </For>
                            </ul>
                          </div>
                        </Show>

                        <Show when={primaryPr()}>
                          {(pr) => {
                            const ciPill = () => formatCiStatusPill(pr().ciStatus);
                            const prLabel = () =>
                              formatPrLabel(
                                pr().prNumber,
                                props.repositories?.find((r) => r.id === pr().repoId)?.provider ??
                                  (detail()?.targetRepo?.id === pr().repoId
                                    ? (detail()?.targetRepo?.provider ?? null)
                                    : null),
                                pr().prUrl
                              );
                            return (
                              <div class="flex flex-wrap items-center gap-2">
                                <Show
                                  when={isSafeLinkUrl(pr().prUrl)}
                                  fallback={
                                    <span class={cx(PILL_NEUTRAL, "font-mono")}>
                                      {prLabel()} (unsafe link suppressed)
                                    </span>
                                  }
                                >
                                  <Button
                                    size="sm"
                                    render={(renderProps) => (
                                      <a
                                        {...renderProps}
                                        href={pr().prUrl}
                                        target="_blank"
                                        rel="noopener noreferrer"
                                      >
                                        <ExternalLink
                                          class="size-3.5 shrink-0"
                                          aria-hidden="true"
                                        />
                                        <span>Open {prLabel()} Diff</span>
                                      </a>
                                    )}
                                  />
                                </Show>
                                <span class={cx(PILL_NEUTRAL, "font-mono")}>{pr().branchName}</span>
                                <span class={cx(PILL_NEUTRAL, "font-mono")}>
                                  {pr().headSha.slice(0, 8)}
                                </span>
                                <span
                                  class={cx(PILL_BASE, STATUS_PILL_CLASSES[ciPill().statusKey])}
                                  data-status={ciPill().statusKey}
                                >
                                  {ciPill().label}
                                </span>
                              </div>
                            );
                          }}
                        </Show>

                        <Show when={packetEntry()?.error}>
                          {(err) => (
                            <div
                              class={cx(
                                "flex items-center gap-2 rounded-lg border px-3 py-2 text-xs font-medium",
                                BANNER_TONE_CLASSES.error
                              )}
                              data-tone="error"
                            >
                              <AlertCircle class="size-4 shrink-0" aria-hidden="true" />
                              <span>Failed to load R2 verification packet: {err()}</span>
                            </div>
                          )}
                        </Show>

                        <Show
                          when={
                            !packetEntry() &&
                            !errorForItem(gate.workItemId) &&
                            (!isLoadingForItem(gate.workItemId) || detail() !== null)
                          }
                        >
                          <p class="m-0 text-xs text-text-muted">
                            No R2 verification packet attached to this gate.
                          </p>
                        </Show>

                        <Show when={packet()}>
                          {(p) => (
                            <>
                              <div class="text-sm text-text-primary">
                                <strong>Verification Packet Summary:</strong> {p().summary}
                                <Show when={p().diffSummary}>
                                  {(diff) => (
                                    <span class="text-xs text-text-muted"> ({diff()})</span>
                                  )}
                                </Show>
                              </div>

                              <section
                                tabindex={0}
                                aria-labelledby={commandsCaptionId}
                                class="responsive-table-wrap overflow-x-auto rounded-lg border border-border-subtle"
                              >
                                <table
                                  data-responsive-table="true"
                                  class="w-full border-collapse text-left text-xs"
                                >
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
                                            <td
                                              data-label="Exit Code"
                                              class="px-3 py-2 whitespace-nowrap"
                                            >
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
                                            <td
                                              data-label="Summary"
                                              class="px-3 py-2 text-text-secondary"
                                            >
                                              {run.outputSummary ?? "—"}
                                            </td>
                                          </tr>
                                        );
                                      }}
                                    </For>
                                  </tbody>
                                </table>
                              </section>
                            </>
                          )}
                        </Show>

                        <Show
                          when={(() => {
                            const d = detail();
                            return d && d.workItem.acceptanceCriteria.length > 0 ? d : null;
                          })()}
                        >
                          {(d) => (
                            <section
                              tabindex={0}
                              aria-labelledby={criteriaCaptionId}
                              class="responsive-table-wrap overflow-x-auto rounded-lg border border-border-subtle"
                            >
                              <table
                                data-responsive-table="true"
                                class="w-full border-collapse text-left text-xs"
                              >
                                <caption
                                  id={criteriaCaptionId}
                                  class="border-b border-border-subtle bg-surface-muted/40 px-3 py-2 text-left text-xs font-semibold text-text-secondary"
                                >
                                  Acceptance Criteria Verification (
                                  {d().workItem.acceptanceCriteria.length})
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
                                  <For each={d().workItem.acceptanceCriteria}>
                                    {(criterion) => {
                                      const criterionState = createMemo(() => {
                                        const p = packet();
                                        if (!p) {
                                          return {
                                            status: "blocked" as const,
                                            label: "Pending Packet",
                                            evidence: "No verification packet linked",
                                          };
                                        }
                                        const blocking = hasBlockingFinding();
                                        return {
                                          status:
                                            allTestsPassed() && !blocking
                                              ? ("done" as const)
                                              : ("quarantined" as const),
                                          label:
                                            allTestsPassed() && !blocking ? "Pass" : "Needs Review",
                                          evidence: blocking
                                            ? "Open blocking review finding"
                                            : `${p.testsRun.filter((t) => t.passed).length}/${p.testsRun.length} test commands passed`,
                                        };
                                      });
                                      return (
                                        <tr>
                                          <th
                                            scope="row"
                                            class="px-3 py-2 font-medium text-text-primary"
                                          >
                                            <InlineMarkdown text={criterion} />
                                          </th>
                                          <td
                                            data-label="Status"
                                            class="px-3 py-2 whitespace-nowrap"
                                          >
                                            <span
                                              class={cx(
                                                PILL_BASE,
                                                STATUS_PILL_CLASSES[criterionState().status]
                                              )}
                                              data-status={criterionState().status}
                                            >
                                              {criterionState().label}
                                            </span>
                                          </td>
                                          <td
                                            data-label="Evidence"
                                            class="px-3 py-2 text-text-secondary"
                                          >
                                            {criterionState().evidence}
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

                        <Show
                          when={(() => {
                            const d = detail();
                            return d && d.reviewFindings.length > 0 ? d : null;
                          })()}
                        >
                          {(d) => (
                            <div class="flex flex-col gap-2">
                              <strong class="text-xs font-semibold uppercase tracking-wider text-text-muted">
                                Review Findings ({d().reviewFindings.length})
                              </strong>
                              <ul class="m-0 flex list-none flex-col gap-2 p-0">
                                <For each={d().reviewFindings}>
                                  {(finding) => (
                                    <li class="flex flex-col gap-1.5 rounded-lg border border-border-subtle bg-canvas p-3 text-sm">
                                      <div class="flex flex-wrap items-center gap-1.5">
                                        <span class={cx(PILL_NEUTRAL, "font-mono")}>
                                          {finding.actorId}
                                        </span>
                                        <span class={PILL_NEUTRAL}>{finding.verdict}</span>
                                        <span class={PILL_NEUTRAL}>{finding.severity}</span>
                                        <Show when={finding.filePath}>
                                          <span class={cx(PILL_BOUNDARY, "font-mono")}>
                                            {finding.filePath}
                                            {finding.lineNumber !== null
                                              ? `:${finding.lineNumber}`
                                              : ""}
                                          </span>
                                        </Show>
                                      </div>
                                      <div class="text-text-primary">{finding.body}</div>
                                    </li>
                                  )}
                                </For>
                              </ul>
                            </div>
                          )}
                        </Show>

                        <div class="flex flex-col gap-2">
                          <strong class="text-xs font-semibold uppercase tracking-wider text-text-muted">
                            Latest Reviewer Verdicts
                          </strong>
                          <Show
                            when={
                              (props.inbox.verdictsByWorkItemId[gate.workItemId] ?? []).length > 0
                            }
                            fallback={
                              <p class="m-0 text-xs text-text-muted">
                                No reviewer verdicts recorded yet
                              </p>
                            }
                          >
                            <VerdictSummaryPills
                              verdicts={props.inbox.verdictsByWorkItemId[gate.workItemId] ?? []}
                              mode="detailed"
                            />
                          </Show>
                        </div>

                        <Show when={canApproveGates()}>
                          <div class="flex flex-wrap items-end gap-3 border-t border-border-subtle pt-3">
                            <Field class="min-w-0 w-full sm:min-w-64 sm:flex-1">
                              <FieldLabel>Decision Note</FieldLabel>
                              <TextInput
                                type="text"
                                value={drafts.notesByGateId[gate.id] ?? ""}
                                onValueChange={(next) =>
                                  setDrafts((draft) => {
                                    draft.notesByGateId[gate.id] = next;
                                  })
                                }
                                placeholder="Optional approval or change-request rationale"
                              />
                            </Field>
                            <div class="flex w-full items-center gap-2 sm:w-auto">
                              <Button
                                variant="approve"
                                class="flex-1 sm:flex-none"
                                disabled={inboxData.busyId === gate.id}
                                onClick={() =>
                                  handleGateDecision(
                                    gate.workItemId,
                                    gate.id,
                                    gate.itemKey,
                                    "approved"
                                  )
                                }
                              >
                                <CheckCircle2 class="size-4 shrink-0" aria-hidden="true" />
                                <span>Approve Gate</span>
                              </Button>
                              <Button
                                variant="danger"
                                class="flex-1 sm:flex-none"
                                disabled={inboxData.busyId === gate.id}
                                onClick={() =>
                                  handleGateDecision(
                                    gate.workItemId,
                                    gate.id,
                                    gate.itemKey,
                                    "rejected"
                                  )
                                }
                              >
                                Request Changes
                              </Button>
                            </div>
                          </div>
                        </Show>
                      </article>
                    );
                  }}
                </For>

                <For each={specApprovalItems().filter((item) => item.id === activeId())}>
                  {(item) => {
                    const detail = () => detailForItem(item.id);
                    const unfinishedBlockers = () =>
                      detail()?.blockers.filter((blocker) => blocker.status !== "done").length;
                    const showApprove = () =>
                      canDecideSpecs() && isSpecComplete(item) && unfinishedBlockers() === 0;
                    return (
                      <article
                        class="flex flex-col gap-3 rounded-xl border border-border-subtle bg-surface p-4"
                        data-kind="spec-approval"
                      >
                        <div class="flex flex-wrap items-center gap-2">
                          <span class={cx(PILL_NEUTRAL, "font-mono")}>{item.itemKey}</span>
                          <StatusBadge status={item.status} />
                          <h2 class="m-0 text-base font-semibold text-text-primary">
                            {item.title}
                          </h2>
                        </div>
                        <Show
                          when={item.specMarkdown.trim().length > 0}
                          fallback={
                            <p class="m-0 text-xs text-text-muted">
                              No specification markdown provided.
                            </p>
                          }
                        >
                          <MarkdownView markdown={item.specMarkdown} />
                        </Show>
                        <Show when={item.acceptanceCriteria.length > 0}>
                          <ul class="m-0 flex list-disc flex-col gap-1 pl-5 text-sm text-text-primary">
                            <For each={item.acceptanceCriteria}>
                              {(criterion) => (
                                <li>
                                  <InlineMarkdown text={criterion} />
                                </li>
                              )}
                            </For>
                          </ul>
                        </Show>
                        <Show when={errorForItem(item.id)}>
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
                              <span>Failed to load ticket details: {err()}</span>
                            </div>
                          )}
                        </Show>
                        <TicketSpecApprovalSection
                          variant="inbox"
                          workItemId={item.id}
                          specFeedback={
                            item.specFeedback ?? detail()?.workItem.specFeedback ?? null
                          }
                          showApprove={showApprove()}
                          showRequestChanges={canDecideSpecs()}
                          actionBusy={inboxData.busyId === item.id}
                          onApprove={() => void approveSpec(item.id, item.itemKey)}
                          onRequestChanges={(reason) =>
                            void requestSpecChanges(item.id, item.itemKey, reason)
                          }
                        />
                      </article>
                    );
                  }}
                </For>

                <For each={props.inbox.quarantinedItems.filter((item) => item.id === activeId())}>
                  {(item) => {
                    const detail = () => detailForItem(item.id);
                    const inputs = () => getInputsForItem(item);
                    const resetValidation = createMemo(() =>
                      validateAndBuildBudgetOverride(item, inputs())
                    );

                    return (
                      <article
                        class="flex flex-col gap-4 rounded-xl border border-border-subtle border-l-4 border-l-status-quarantine-fg bg-surface p-4 shadow-2xs sm:p-5"
                        data-kind="quarantine"
                        aria-labelledby={`quarantine-title-${item.id}`}
                      >
                        <div class="flex flex-wrap items-start justify-between gap-3">
                          <div class="flex min-w-0 flex-col gap-1.5">
                            <div class="flex flex-wrap items-center gap-1.5">
                              <span class={cx(PILL_NEUTRAL, "font-mono")}>{item.itemKey}</span>
                              <PriorityBadge priority={item.priority} />
                              <StatusBadge status="quarantined" />
                              <span class={PILL_NEUTRAL}>{item.type}</span>
                            </div>
                            <h2
                              id={`quarantine-title-${item.id}`}
                              class="m-0 text-base font-semibold tracking-tight text-text-primary"
                            >
                              {item.title}
                            </h2>
                          </div>
                        </div>

                        <div class="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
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

                        <Show
                          when={(() => {
                            const d = detail();
                            return d && d.checkpoints.length > 0 ? d : null;
                          })()}
                        >
                          {(d) => (
                            <div class="flex flex-col gap-2">
                              <strong class="text-xs font-semibold uppercase tracking-wider text-text-muted">
                                Checkpoint Runaway History ({d().checkpoints.length})
                              </strong>
                              <ol class="m-0 flex list-none flex-col gap-2 p-0">
                                <For each={d().checkpoints}>
                                  {(cp) => (
                                    <li class="flex flex-col gap-1.5 rounded-lg border border-border-subtle bg-canvas p-3 text-sm">
                                      <div class="flex flex-wrap items-center gap-1.5">
                                        <span class={cx(PILL_NEUTRAL, "font-mono")}>
                                          {cp.actorId}
                                        </span>
                                        <span class={cx(PILL_BOUNDARY, "font-mono tabular-nums")}>
                                          +{cp.turnsUsedDelta} turns · +$
                                          {cp.costUsdDelta.toFixed(2)}
                                        </span>
                                        <Show when={cp.gitBranch}>
                                          <span class={cx(PILL_NEUTRAL, "font-mono")}>
                                            {cp.gitBranch}
                                          </span>
                                        </Show>
                                      </div>
                                      <strong class="text-text-primary">{cp.summary}</strong>
                                      <div class="text-xs text-text-muted">Next: {cp.nextStep}</div>
                                    </li>
                                  )}
                                </For>
                              </ol>
                            </div>
                          )}
                        </Show>

                        <div class="flex flex-col gap-2">
                          <strong class="text-xs font-semibold uppercase tracking-wider text-text-muted">
                            Latest Reviewer Verdicts
                          </strong>
                          <Show
                            when={(props.inbox.verdictsByWorkItemId[item.id] ?? []).length > 0}
                            fallback={
                              <p class="m-0 text-xs text-text-muted">
                                No reviewer verdicts recorded yet
                              </p>
                            }
                          >
                            <VerdictSummaryPills
                              verdicts={props.inbox.verdictsByWorkItemId[item.id] ?? []}
                              mode="detailed"
                            />
                          </Show>
                        </div>

                        <Show when={canApproveGates()}>
                          <div class="flex flex-wrap items-end gap-3 border-t border-border-subtle pt-3">
                            <div class="min-w-0 flex-1">
                              <QuarantineBudgetFields
                                inputs={inputs()}
                                fieldErrors={resetValidation().fieldErrors}
                                disabled={inboxData.busyId === item.id}
                                gridClass="grid w-full grid-cols-2 gap-2.5 lg:grid-cols-4"
                                onFieldChange={(field, value) =>
                                  setDrafts((draft) => {
                                    const current =
                                      draft.overridesByItemId[item.id] ??
                                      getDefaultQuarantineResetInputs(item);
                                    draft.overridesByItemId[item.id] = {
                                      ...current,
                                      [field]: value,
                                    };
                                  })
                                }
                              />
                            </div>
                            <Button
                              variant="primary"
                              class="w-full sm:w-auto"
                              disabled={
                                inboxData.busyId === item.id ||
                                resetValidation().budgetOverride === null
                              }
                              onClick={() => handleResetQuarantine(item.id, item.itemKey)}
                            >
                              Reset Quarantine Budget
                            </Button>
                          </div>
                        </Show>
                      </article>
                    );
                  }}
                </For>
              </div>
            </div>
          </div>
        )}
      </Show>
    </section>
  );
}
