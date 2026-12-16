import { useActor } from "@xstate/solid";
import {
  createEffect,
  createMemo,
  createSignal,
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
  getAllowedUpdateStatuses,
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
import { BudgetMeter, LeaseCountdown, PriorityBadge, StatusBadge } from "../components/StatusBadge";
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
import { SegmentedControl, type SegmentedOption } from "../components/ui/SegmentedControl";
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

function Timestamp(props: { iso: string }) {
  return (
    <time datetime={props.iso} title={props.iso}>
      {formatTimestamp(props.iso)}
    </time>
  );
}

function toArtifactHref(r2Key: string): string {
  const normalized = r2Key.startsWith("artifacts/") ? r2Key.slice("artifacts/".length) : r2Key;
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

export function TicketDetailView(props: TicketDetailViewProps) {
  const [snapshot, send, actorRef] = useActor(ticketPageMachine);
  const criteriaCaptionId = createUniqueId();
  const commandsCaptionId = createUniqueId();
  const statusSelectId = createUniqueId();
  const prioritySelectId = createUniqueId();
  const laneInputId = createUniqueId();
  const labelsInputId = createUniqueId();

  const [nowMs, setNowMs] = createSignal(Date.now());
  const [specMode, setSpecMode] = createSignal<SpecViewMode>("rendered");
  const [isEditingContent, setIsEditingContent] = createSignal(false);
  const [titleDraft, setTitleDraft] = createSignal("");
  const [specDraft, setSpecDraft] = createSignal("");
  const [criteriaDraft, setCriteriaDraft] = createSignal("");
  const [titleTouched, setTitleTouched] = createSignal(false);
  const [specTouched, setSpecTouched] = createSignal(false);
  const [laneDraft, setLaneDraft] = createSignal("");
  const [labelsDraft, setLabelsDraft] = createSignal("");

  const detail = () => snapshot.context.detail;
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
        setIsEditingContent(false);
      }
      if (loadedWorkItemId !== null && loadedWorkItemId !== event.detail.workItem.id) {
        setIsEditingContent(false);
        setSpecMode("rendered");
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
      const loadedItem = detail()?.workItem;
      if (loadedItem && loadedItem.itemKey !== idOrKey && loadedItem.id !== idOrKey) {
        setIsEditingContent(false);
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

  createEffect(
    () => detail()?.workItem.leaseExpiresAt ?? null,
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

  createEffect(
    () => {
      const item = detail()?.workItem;
      return item ? { id: item.id, lane: item.lane ?? "", labels: item.labels.join(", ") } : null;
    },
    (next) => {
      if (!next) {
        return;
      }
      setLaneDraft(next.lane);
      setLabelsDraft(next.labels);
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

    const allowedTargets = getAllowedUpdateStatuses(machineSnap, nowMs());
    const statusOptions: SelectOption[] = Array.from(new Set([item.status, ...allowedTargets])).map(
      (status) => ({
        value: status,
        label: WORK_ITEM_STATUS_META[status].label,
      })
    );
    const hasActiveLease =
      (item.status === "leased" || item.status === "in_progress") &&
      item.leaseExpiresAt !== null &&
      Date.parse(item.leaseExpiresAt) > nowMs();
    const otherAllowedTargets = allowedTargets.filter((status) => status !== item.status);
    const statusSelectDisabled =
      actionBusy() ||
      allowedTargets.length === 0 ||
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
      otherAllowedTargets,
      statusSelectDisabled,
    };
  });

  const titleInvalid = () => titleTouched() && titleDraft().trim().length === 0;
  const specInvalid = () => specTouched() && specDraft().trim().length === 0;

  const enterEditMode = () => {
    const item = detail()?.workItem;
    if (!item) return;
    setTitleDraft(item.title);
    setSpecDraft(item.specMarkdown);
    setCriteriaDraft(item.acceptanceCriteria.join("\n"));
    setTitleTouched(false);
    setSpecTouched(false);
    setIsEditingContent(true);
  };

  const handleSaveContent = (event: SubmitEvent) => {
    event.preventDefault();
    setTitleTouched(true);
    setSpecTouched(true);

    const trimmedTitle = titleDraft().trim();
    const trimmedSpec = specDraft().trim();
    if (trimmedTitle.length === 0) {
      titleInputRef?.focus();
      return;
    }
    if (trimmedSpec.length === 0) {
      specInputRef?.focus();
      return;
    }

    const acceptanceCriteria = criteriaDraft()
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
    const trimmed = laneDraft().trim();
    send({
      type: "SAVE_METADATA",
      patch: { lane: trimmed.length > 0 ? trimmed : null },
    });
  };

  const handleApplyLabels = () => {
    const labels = labelsDraft()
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
        <div class="ticket-page">
          <div class="ticket-header-top">
            <a href={props.backHref} onClick={handleWorkspaceLinkClick} class="ticket-back-link">
              ← {props.backLabel}
            </a>
          </div>
          <section class="ticket-card" aria-busy="true">
            <h1>Loading {props.idOrKey}…</h1>
            <p class="field-hint">
              Fetching work item specification, verification packets, checkpoints, and statechart…
            </p>
          </section>
        </div>
      </Match>

      <Match when={notFound()}>
        <div class="ticket-page">
          <section class="empty-state">
            <h1>Ticket Not Found</h1>
            <p>
              No work item matching <code class="mono">{props.idOrKey}</code> was found.
            </p>
            <Button
              variant="primary"
              render={(renderProps) => (
                <a {...renderProps} href={props.backHref} onClick={handleWorkspaceLinkClick}>
                  Return to Workspace
                </a>
              )}
            >
              Return to Workspace
            </Button>
          </section>
        </div>
      </Match>

      <Match when={(loadError() || Boolean(error())) && !detail()}>
        <div class="ticket-page">
          <div class="ticket-header-top">
            <a href={props.backHref} onClick={handleWorkspaceLinkClick} class="ticket-back-link">
              ← {props.backLabel}
            </a>
          </div>
          <section class="ticket-card">
            <h1>Unable to Load Ticket</h1>
            <div class="status-banner" data-tone="error" role="alert">
              <span>{error() ?? "Failed to load work item details"}</span>
            </div>
            <div class="ticket-header-actions">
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
              >
                Return to Workspace
              </Button>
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
            <div class="ticket-page">
              <header class="ticket-header">
                <div class="ticket-header-top">
                  <div class="ticket-header-nav">
                    <a
                      href={props.backHref}
                      onClick={handleWorkspaceLinkClick}
                      class="ticket-back-link"
                    >
                      ← {props.backLabel}
                    </a>

                    <nav aria-label="Breadcrumbs" class="ticket-breadcrumb">
                      <ol>
                        <li>
                          <a
                            href={buildWorkspaceUrl({ projectKey: d().detail.project.key })}
                            onClick={handleWorkspaceLinkClick}
                          >
                            {d().detail.project.key}
                          </a>
                        </li>
                        <Show when={parentItem()}>
                          {(parent) => (
                            <li>
                              <a
                                href={buildTicketPath(parent().itemKey)}
                                onClick={(e) => handleTicketLinkClick(e, parent().itemKey)}
                              >
                                {parent().itemKey}
                              </a>
                            </li>
                          )}
                        </Show>
                        <li>
                          <a
                            href={buildTicketPath(item().itemKey)}
                            aria-current="page"
                            onClick={(e) => handleTicketLinkClick(e, item().itemKey)}
                          >
                            {item().itemKey}
                          </a>
                        </li>
                      </ol>
                    </nav>
                  </div>

                  <div class="ticket-header-actions">
                    <Button
                      type="button"
                      size="sm"
                      onClick={() => void handleCopyPermalink(d().detail)}
                    >
                      Copy Link
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      aria-expanded={isEditingContent() ? "true" : "false"}
                      onClick={() =>
                        isEditingContent() ? setIsEditingContent(false) : enterEditMode()
                      }
                    >
                      {isEditingContent() ? "Cancel Edit" : "Edit Content"}
                    </Button>
                  </div>
                </div>

                <div class="work-card-badges">
                  <span class="pill pill-neutral mono">{item().itemKey}</span>
                  <StatusBadge status={item().status} />
                  <PriorityBadge priority={item().priority} />
                  <span class="pill pill-neutral">{item().type}</span>
                  <Show when={item().lane}>
                    {(lane) => <span class="pill pill-lane">{lane()}</span>}
                  </Show>
                  <Show when={item().isBrief}>
                    <span class="pill pill-brief">Brief</span>
                  </Show>
                </div>

                <h1>{item().title}</h1>
              </header>

              <Show when={error()}>
                {(err) => (
                  <div class="status-banner" data-tone="error" role="alert">
                    <span>{err()}</span>
                  </div>
                )}
              </Show>

              <div class="ticket-layout">
                <div class="ticket-main">
                  <Show when={item().activeLeaseActorId && item().leaseExpiresAt}>
                    <section class="ticket-card ticket-lease-banner">
                      <h2>Active Lease</h2>
                      <div class="inbox-meta">
                        <LeaseCountdown
                          actorId={item().activeLeaseActorId}
                          expiresAt={item().leaseExpiresAt}
                          nowMs={nowMs()}
                        />
                        <span class="pill pill-neutral mono">
                          Fencing token #{item().activeFencingToken}
                        </span>
                      </div>
                    </section>
                  </Show>

                  <Show when={item().status === "awaiting_external" && item().externalWait}>
                    {(wait) => (
                      <section class="ticket-card">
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
                            <span class="field-hint">
                              <Timestamp iso={wait().pausedAt} />
                            </span>
                          </div>
                          <div class="field-hint">
                            Check command: <code class="mono">{wait().checkCommand}</code>
                          </div>
                          <div>
                            <strong>Remaining work:</strong> {wait().remainingWork}
                          </div>
                          <div class="inbox-actions">
                            <Button
                              type="button"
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

                  <section class="ticket-card">
                    <div class="ticket-card-header">
                      <h2>Specification &amp; Acceptance Criteria</h2>
                      <Show when={!isEditingContent()}>
                        <SegmentedControl
                          ariaLabel="Specification view mode"
                          value={specMode()}
                          onValueChange={setSpecMode}
                          options={SPEC_MODE_OPTIONS}
                        />
                      </Show>
                    </div>

                    <Show
                      when={isEditingContent()}
                      fallback={
                        <>
                          <Show
                            when={item().specMarkdown.trim().length > 0}
                            fallback={<p class="field-hint">No specification markdown provided.</p>}
                          >
                            <Show
                              when={specMode() === "rendered"}
                              fallback={<pre class="spec-block">{item().specMarkdown}</pre>}
                            >
                              <MarkdownView markdown={item().specMarkdown} class="markdown-body" />
                            </Show>
                          </Show>

                          <div class="ticket-subsection">
                            <h3>Acceptance Criteria ({item().acceptanceCriteria.length})</h3>
                            <Show
                              when={item().acceptanceCriteria.length > 0}
                              fallback={<p class="field-hint">No acceptance criteria specified.</p>}
                            >
                              <Show
                                when={packet()}
                                fallback={
                                  <ul class="ticket-criteria-list">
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
                                    class="table-wrapper"
                                  >
                                    <table class="criteria-table">
                                      <caption id={criteriaCaptionId}>
                                        Acceptance Criteria Verification (
                                        {item().acceptanceCriteria.length})
                                      </caption>
                                      <thead>
                                        <tr>
                                          <th scope="col">Acceptance Criterion</th>
                                          <th scope="col">Status</th>
                                          <th scope="col">Evidence</th>
                                        </tr>
                                      </thead>
                                      <tbody>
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
                                                <th scope="row">{criterion}</th>
                                                <td>
                                                  <span
                                                    class="pill pill-status"
                                                    data-status={status()}
                                                  >
                                                    {label()}
                                                  </span>
                                                </td>
                                                <td>{evidence()}</td>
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
                      <form class="dialog-form" onSubmit={handleSaveContent} novalidate>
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
                            value={titleDraft()}
                            onBlur={() => setTitleTouched(true)}
                            onValueChange={setTitleDraft}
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
                            value={specDraft()}
                            onBlur={() => setSpecTouched(true)}
                            onValueChange={setSpecDraft}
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
                            value={criteriaDraft()}
                            onValueChange={setCriteriaDraft}
                          />
                        </Field>

                        <div class="ticket-edit-actions">
                          <Button type="submit" variant="primary" disabled={actionBusy()}>
                            {savingContent() ? "Saving…" : "Save Changes"}
                          </Button>
                          <Button
                            type="button"
                            disabled={actionBusy()}
                            onClick={() => setIsEditingContent(false)}
                          >
                            Cancel
                          </Button>
                        </div>
                      </form>
                    </Show>
                  </section>

                  <Show when={packetEntry() !== null || d().detail.artifactUris.length > 0}>
                    <section class="ticket-card">
                      <h2>Verification Packet &amp; Artifacts</h2>

                      <Show when={packetEntry()?.error}>
                        {(err) => (
                          <div class="status-banner" data-tone="error" role="alert">
                            <span>Failed to load R2 verification packet: {err()}</span>
                          </div>
                        )}
                      </Show>

                      <Show when={packet()}>
                        {(p) => (
                          <div class="ticket-subsection-stack">
                            <div class="inbox-meta">
                              <span class="pill pill-neutral mono">{p().actorId}</span>
                              <span class="pill pill-neutral mono">token #{p().fencingToken}</span>
                              <span class="field-hint">
                                <Timestamp iso={p().createdAt} />
                              </span>
                            </div>

                            <div>
                              <strong>Summary:</strong> {p().summary}
                              <Show when={p().diffSummary}>
                                {(diff) => <div class="field-hint">{diff()}</div>}
                              </Show>
                            </div>

                            <section
                              tabindex={0}
                              aria-labelledby={commandsCaptionId}
                              class="table-wrapper"
                            >
                              <table class="commands-table">
                                <caption id={commandsCaptionId}>
                                  Commands Executed ({p().testsRun.length})
                                </caption>
                                <thead>
                                  <tr>
                                    <th scope="col">Command</th>
                                    <th scope="col">Exit Code</th>
                                    <th scope="col">Summary</th>
                                  </tr>
                                </thead>
                                <tbody>
                                  <For each={p().testsRun}>
                                    {(run) => {
                                      const exitCode = run.exitCode ?? (run.passed ? 0 : 1);
                                      return (
                                        <tr>
                                          <th scope="row" class="mono">
                                            {run.command}
                                          </th>
                                          <td>
                                            <span
                                              class="pill pill-status mono"
                                              data-status={run.passed ? "done" : "quarantined"}
                                            >
                                              {run.passed ? "PASS" : "FAIL"} (exit {exitCode})
                                            </span>
                                          </td>
                                          <td>{run.outputSummary ?? "—"}</td>
                                        </tr>
                                      );
                                    }}
                                  </For>
                                </tbody>
                              </table>
                            </section>

                            <Show when={p().filesChanged.length > 0}>
                              <div>
                                <div class="field-hint">
                                  Files Changed ({p().filesChanged.length})
                                </div>
                                <ul class="inline-list">
                                  <For each={p().filesChanged}>
                                    {(file) => (
                                      <li>
                                        <span
                                          class={`pill mono ${
                                            d().packetBoundarySet.has(file.replace(/^\.\//, ""))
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
                              </div>
                            </Show>
                          </div>
                        )}
                      </Show>

                      <Show when={d().detail.artifactUris.length > 0}>
                        <div class="ticket-subsection">
                          <h3>Artifact URIs ({d().detail.artifactUris.length})</h3>
                          <ul class="activity-list">
                            <For each={d().detail.artifactUris}>
                              {(artifact) => (
                                <li class="activity-item">
                                  <a
                                    href={artifact.uri || toArtifactHref(artifact.r2Key)}
                                    target="_blank"
                                    rel="noopener noreferrer"
                                    class="mono"
                                  >
                                    {artifact.r2Key}
                                  </a>
                                </li>
                              )}
                            </For>
                          </ul>
                        </div>
                      </Show>
                    </section>
                  </Show>

                  <Show when={d().detail.pullRequests.length > 0}>
                    <section class="ticket-card">
                      <h2>Pull Requests ({d().detail.pullRequests.length})</h2>
                      <ul class="findings-list">
                        <For each={d().detail.pullRequests}>
                          {(pr) => {
                            const prProvider =
                              d().detail.targetRepo?.id === pr.repoId
                                ? (d().detail.targetRepo?.provider ?? null)
                                : null;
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
                                  <span class="pill pill-neutral mono">
                                    {pr.headSha.slice(0, 8)}
                                  </span>
                                  <span class="field-hint">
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
                    <section class="ticket-card">
                      <div class="ticket-card-header">
                        <h2>
                          Review Verdicts &amp; Findings ({d().detail.reviewVerdicts.length} verdict
                          {d().detail.reviewVerdicts.length === 1 ? "" : "s"} ·{" "}
                          {d().detail.reviewFindings.length} finding
                          {d().detail.reviewFindings.length === 1 ? "" : "s"})
                        </h2>
                        <Show when={d().detail.lastReviewedSha}>
                          {(sha) => (
                            <span class="pill pill-neutral mono">
                              Last reviewed SHA: {sha().slice(0, 9)}
                            </span>
                          )}
                        </Show>
                      </div>

                      <Show when={d().detail.reviewVerdicts.length > 0}>
                        <ul class="findings-list">
                          <For each={d().detail.reviewVerdicts}>
                            {(v) => {
                              const groupedFindings = () => d().findingsByVerdictId.get(v.id) ?? [];
                              const providerModel = [v.provider, v.model]
                                .filter(Boolean)
                                .join(" / ");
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
                                    <span class="field-hint">
                                      <Timestamp iso={v.createdAt} />
                                    </span>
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
                                              <span class="pill pill-neutral">
                                                {finding.severity}
                                              </span>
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
                      </Show>

                      <Show when={d().ungroupedFindings.length > 0}>
                        <div class="ticket-subsection">
                          <h3>
                            {d().detail.reviewVerdicts.length > 0
                              ? "Additional Review Findings"
                              : "Review Findings"}
                          </h3>
                          <ul class="findings-list">
                            <For each={d().ungroupedFindings}>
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
                        </div>
                      </Show>
                    </section>
                  </Show>

                  <Show when={d().detail.media.length > 0}>
                    <section class="ticket-card">
                      <h2>Screenshots &amp; Media ({d().detail.media.length})</h2>
                      <div class="media-grid">
                        <For each={d().detail.media}>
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
                                  <img
                                    src={m.url}
                                    alt={m.label}
                                    loading="lazy"
                                    class="media-thumb"
                                  />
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

                  <section class="ticket-card">
                    <h2>Checkpoint Timeline ({d().detail.checkpoints.length})</h2>
                    <Show
                      when={d().detail.checkpoints.length > 0}
                      fallback={<p class="field-hint">No checkpoints recorded yet.</p>}
                    >
                      <ol class="checkpoint-list">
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
                                ? (d().artifactUriByKey.get(cp.artifactR2Key) ??
                                  toArtifactHref(cp.artifactR2Key))
                                : null;
                            return (
                              <li class="checkpoint-item">
                                <div class="inbox-meta">
                                  <span class="field-hint">
                                    <Timestamp iso={cp.createdAt} />
                                  </span>
                                  <span class="pill pill-neutral mono">{cp.actorId}</span>
                                  <span class="pill pill-neutral mono">
                                    token #{cp.fencingToken}
                                  </span>
                                  <span class="pill pill-neutral mono tabular">
                                    +{cp.turnsUsedDelta} turns · +${cp.costUsdDelta.toFixed(2)}
                                  </span>
                                  <Show when={cp.gitBranch}>
                                    <span class="pill pill-neutral mono">{cp.gitBranch}</span>
                                  </Show>
                                  <Show when={cp.gitHeadSha}>
                                    {(sha) => (
                                      <span class="pill pill-neutral mono">
                                        {sha().slice(0, 8)}
                                      </span>
                                    )}
                                  </Show>
                                </div>
                                <strong>{cp.summary}</strong>
                                <Show when={cp.decisions.length > 0}>
                                  <ul>
                                    <For each={cp.decisions}>
                                      {(decision) => <li>{decision}</li>}
                                    </For>
                                  </ul>
                                </Show>
                                <Show when={cp.filesTouched.length > 0}>
                                  <ul class="inline-list">
                                    <For each={cp.filesTouched}>
                                      {(file) => (
                                        <li>
                                          <span
                                            class={`pill mono ${
                                              boundarySet().has(file.replace(/^\.\//, ""))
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
                                <Show when={cp.artifactR2Key && cpArtifactHref()}>
                                  {(href) => (
                                    <div class="field-hint">
                                      Artifact:{" "}
                                      <a
                                        href={href()}
                                        target="_blank"
                                        rel="noopener noreferrer"
                                        class="mono"
                                      >
                                        {cp.artifactR2Key}
                                      </a>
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
                    <section class="ticket-card">
                      <h2>Approval Gate History ({d().detail.approvalGates.length})</h2>

                      <Show when={d().pendingGates.length > 0}>
                        <div class="ticket-subsection-stack">
                          <h3>Pending Approval Gates ({d().pendingGates.length})</h3>
                          <For each={d().pendingGates}>
                            {(gate) => (
                              <div class="finding-item">
                                <div class="inbox-meta">
                                  <span
                                    class="pill pill-status"
                                    data-status="awaiting_human_approval"
                                  >
                                    Pending
                                  </span>
                                  <span class="pill pill-boundary">{gate.gateType}</span>
                                  <span class="pill pill-neutral mono">
                                    Requested by {gate.requestedBy}
                                  </span>
                                  <span class="field-hint">
                                    <Timestamp iso={gate.createdAt} />
                                  </span>
                                </div>
                                <p>{gate.reason}</p>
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
                                <div class="inbox-actions">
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
                                    Approve Gate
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
                              </div>
                            )}
                          </For>
                        </div>
                      </Show>

                      <Show when={d().decidedGates.length > 0}>
                        <div class="ticket-subsection">
                          <h3>Decided Gates ({d().decidedGates.length})</h3>
                          <ul class="gate-history-list">
                            <For each={d().decidedGates}>
                              {(gate) => (
                                <li class="finding-item">
                                  <div class="inbox-meta">
                                    <span
                                      class="pill pill-status"
                                      data-status={GATE_STATUS_STYLE[gate.status]}
                                    >
                                      {gate.status}
                                    </span>
                                    <span class="pill pill-boundary">{gate.gateType}</span>
                                    <span class="pill pill-neutral mono">
                                      Requested by {gate.requestedBy}
                                    </span>
                                    <Show when={gate.decidedBy}>
                                      {(decidedBy) => (
                                        <span class="pill pill-neutral mono">
                                          Decided by {decidedBy()}
                                        </span>
                                      )}
                                    </Show>
                                  </div>
                                  <div>{gate.reason}</div>
                                  <Show when={gate.decisionNote}>
                                    {(note) => <div class="field-hint">Note: {note()}</div>}
                                  </Show>
                                  <div class="inbox-meta field-hint">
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
                              )}
                            </For>
                          </ul>
                        </div>
                      </Show>
                    </section>
                  </Show>

                  <section class="ticket-card">
                    <h2>Activity &amp; Role Messages</h2>

                    <div class="ticket-subsection">
                      <h3>Project Events ({d().detail.events.length})</h3>
                      <Show
                        when={d().detail.events.length > 0}
                        fallback={
                          <p class="field-hint">No project events recorded for this ticket.</p>
                        }
                      >
                        <ul class="activity-list">
                          <For each={d().detail.events}>
                            {(ev) => (
                              <li class="activity-item">
                                <div class="inbox-meta">
                                  <span class="pill pill-neutral mono">#{ev.seq}</span>
                                  <span class="pill pill-neutral">{ev.source}</span>
                                  <span class="pill pill-lane mono">{ev.eventType}</span>
                                  <span class="field-hint">
                                    <Timestamp iso={ev.createdAt} />
                                  </span>
                                </div>
                                <div>{ev.eventLine}</div>
                              </li>
                            )}
                          </For>
                        </ul>
                      </Show>
                    </div>

                    <div class="ticket-subsection">
                      <h3>Linked Role Messages ({d().detail.roleMessages.length})</h3>
                      <Show
                        when={d().detail.roleMessages.length > 0}
                        fallback={<p class="field-hint">No linked role messages.</p>}
                      >
                        <ul class="activity-list">
                          <For each={d().detail.roleMessages}>
                            {(msg) => (
                              <li class="activity-item">
                                <div class="inbox-meta">
                                  <span class="pill pill-neutral mono">
                                    {msg.fromRole} → {msg.toRole}
                                  </span>
                                  <span class="pill pill-neutral">{msg.status}</span>
                                  <span class="field-hint">
                                    <Timestamp iso={msg.createdAt} />
                                  </span>
                                </div>
                                <strong>{msg.subject}</strong>
                                <div>{msg.body}</div>
                              </li>
                            )}
                          </For>
                        </ul>
                      </Show>
                    </div>
                  </section>
                </div>

                <aside class="ticket-sidebar" aria-label="Ticket details and triage controls">
                  <Show when={item().status === "quarantined"}>
                    <section class="ticket-card">
                      <h2>Operational Actions</h2>
                      <div class="ticket-triage-stack">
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
                    </section>
                  </Show>

                  <section class="ticket-card">
                    <h2>Triage Controls</h2>
                    <div class="ticket-triage-stack">
                      <Field>
                        <FieldLabel for={statusSelectId}>Status</FieldLabel>
                        <Select
                          id={statusSelectId}
                          value={item().status}
                          disabled={d().statusSelectDisabled}
                          options={d().statusOptions}
                          onValueChange={(next) => {
                            if (isWorkItemStatus(next) && next !== item().status) {
                              send({ type: "SAVE_METADATA", patch: { status: next } });
                            }
                          }}
                        />
                        <Show
                          when={d().hasActiveLease}
                          fallback={
                            <Show when={d().otherAllowedTargets.length === 0}>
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
                          disabled={actionBusy()}
                          options={PRIORITY_OPTIONS}
                          onValueChange={(next) => {
                            const parsed = Number.parseInt(next, 10);
                            if (Number.isInteger(parsed) && parsed !== item().priority) {
                              send({ type: "SAVE_METADATA", patch: { priority: parsed } });
                            }
                          }}
                        />
                      </Field>

                      <CheckboxRow
                        name="isBrief"
                        checked={item().isBrief}
                        disabled={actionBusy()}
                        onCheckedChange={(checked) => {
                          if (checked !== item().isBrief) {
                            send({ type: "SAVE_METADATA", patch: { isBrief: checked } });
                          }
                        }}
                      >
                        Brief
                      </CheckboxRow>

                      <Field>
                        <FieldLabel for={laneInputId}>Lane</FieldLabel>
                        <div class="ticket-inline-apply">
                          <TextInput
                            id={laneInputId}
                            type="text"
                            value={laneDraft()}
                            disabled={actionBusy()}
                            placeholder="e.g. backend, platform"
                            onValueChange={setLaneDraft}
                          />
                          <Button
                            type="button"
                            size="sm"
                            disabled={actionBusy()}
                            onClick={handleApplyLane}
                          >
                            Apply <span class="visually-hidden">lane</span>
                          </Button>
                        </div>
                      </Field>

                      <Field>
                        <FieldLabel for={labelsInputId}>Labels</FieldLabel>
                        <Show
                          when={item().labels.length > 0}
                          fallback={<p class="field-hint">No labels</p>}
                        >
                          <ul class="inline-list">
                            <For each={item().labels}>
                              {(label) => (
                                <li>
                                  <span class="pill pill-neutral">{label}</span>
                                </li>
                              )}
                            </For>
                          </ul>
                        </Show>
                        <div class="ticket-inline-apply">
                          <TextInput
                            id={labelsInputId}
                            type="text"
                            value={labelsDraft()}
                            disabled={actionBusy()}
                            placeholder="comma-separated labels"
                            onValueChange={setLabelsDraft}
                          />
                          <Button
                            type="button"
                            size="sm"
                            disabled={actionBusy()}
                            onClick={handleApplyLabels}
                          >
                            Apply <span class="visually-hidden">labels</span>
                          </Button>
                        </div>
                      </Field>
                    </div>
                  </section>

                  <section class="ticket-card">
                    <h2>Details &amp; Hierarchy</h2>
                    <dl class="ticket-meta-list">
                      <div class="ticket-meta-item">
                        <dt>Permanent Link</dt>
                        <dd class="ticket-inline-apply">
                          <a
                            href={buildTicketPath(item().itemKey)}
                            onClick={(e) => handleTicketLinkClick(e, item().itemKey)}
                            class="ticket-link-pill mono"
                          >
                            {buildTicketPath(item().itemKey)}
                          </a>
                          <Button
                            type="button"
                            size="sm"
                            onClick={() => void handleCopyPermalink(d().detail)}
                          >
                            Copy <span class="visually-hidden">permanent link</span>
                          </Button>
                        </dd>
                      </div>

                      <Show when={d().detail.targetRepo}>
                        {(repo) => (
                          <div class="ticket-meta-item">
                            <dt>Target Repo</dt>
                            <dd class="inbox-meta">
                              <span class="pill pill-provider" data-provider={repo().provider}>
                                {formatProviderDisplayName(repo().provider)}
                              </span>
                              <span class="mono">
                                {repo().owner}/{repo().repo}
                              </span>
                              <span class="pill pill-neutral mono">{repo().defaultBranch}</span>
                            </dd>
                          </div>
                        )}
                      </Show>

                      <Show when={parentItem()}>
                        {(parent) => (
                          <div class="ticket-meta-item">
                            <dt>Parent Ticket</dt>
                            <dd>
                              <a
                                href={buildTicketPath(parent().itemKey)}
                                onClick={(e) => handleTicketLinkClick(e, parent().itemKey)}
                                class="ticket-link-pill"
                              >
                                <span class="mono">{parent().itemKey}</span>
                                <span>{parent().title}</span>
                                <StatusBadge status={parent().status} />
                              </a>
                            </dd>
                          </div>
                        )}
                      </Show>

                      <div class="ticket-meta-item">
                        <dt>Sub-items ({d().detail.children.length})</dt>
                        <dd>
                          <Show
                            when={d().detail.children.length > 0}
                            fallback={<span class="field-hint">No sub-items</span>}
                          >
                            <ul class="ticket-rel-list">
                              <For each={d().detail.children}>
                                {(child) => (
                                  <li>
                                    <a
                                      href={buildTicketPath(child.itemKey)}
                                      onClick={(e) => handleTicketLinkClick(e, child.itemKey)}
                                      class="ticket-link-pill"
                                    >
                                      <span class="mono">{child.itemKey}</span>
                                      <span>{child.title}</span>
                                      <StatusBadge status={child.status} />
                                    </a>
                                  </li>
                                )}
                              </For>
                            </ul>
                          </Show>
                        </dd>
                      </div>

                      <div class="ticket-meta-item">
                        <dt>Creator</dt>
                        <dd class="mono">{item().createdBy}</dd>
                      </div>

                      <div class="ticket-meta-item">
                        <dt>Created</dt>
                        <dd>
                          <Timestamp iso={item().createdAt} />
                        </dd>
                      </div>

                      <div class="ticket-meta-item">
                        <dt>Updated</dt>
                        <dd>
                          <Timestamp iso={item().updatedAt} />
                        </dd>
                      </div>

                      <div class="ticket-meta-item">
                        <dt>Internal ID</dt>
                        <dd class="mono">{item().id}</dd>
                      </div>
                    </dl>
                  </section>

                  <section class="ticket-card">
                    <h2>Budget Utilization</h2>
                    <div class="ticket-triage-stack">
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

                  <section class="ticket-card">
                    <h2>Dependencies</h2>
                    <div class="ticket-triage-stack">
                      <div>
                        <div class="field-hint">Blocked By</div>
                        <Show
                          when={d().detail.blockers.length > 0}
                          fallback={<p class="field-hint">No blockers</p>}
                        >
                          <ul class="ticket-rel-list">
                            <For each={d().detail.blockers}>
                              {(blocker) => (
                                <li>
                                  <a
                                    href={buildTicketPath(blocker.itemKey)}
                                    onClick={(e) => handleTicketLinkClick(e, blocker.itemKey)}
                                    class="ticket-link-pill"
                                  >
                                    <span class="mono">{blocker.itemKey}</span>
                                    <span>{blocker.title}</span>
                                    <StatusBadge status={blocker.status} />
                                  </a>
                                </li>
                              )}
                            </For>
                          </ul>
                        </Show>
                      </div>

                      <div>
                        <div class="field-hint">Unlocks</div>
                        <Show
                          when={d().detail.blockedItems.length > 0}
                          fallback={<p class="field-hint">No downstream items</p>}
                        >
                          <ul class="ticket-rel-list">
                            <For each={d().detail.blockedItems}>
                              {(dep) => (
                                <li>
                                  <a
                                    href={buildTicketPath(dep.itemKey)}
                                    onClick={(e) => handleTicketLinkClick(e, dep.itemKey)}
                                    class="ticket-link-pill"
                                  >
                                    <span class="mono">{dep.itemKey}</span>
                                    <span>{dep.title}</span>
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

                  <div class="ticket-card">
                    <StatechartInspector detail={d().detail} />
                  </div>
                </aside>
              </div>
            </div>
          );
        }}
      </Match>
    </Switch>
  );
}
