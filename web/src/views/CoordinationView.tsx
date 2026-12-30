import {
  createEffect,
  createSignal,
  createUniqueId,
  For,
  onSettled,
  Show,
  untrack,
} from "solid-js";
import type { ProjectEventRecord, RoleMessageRecord } from "../../../src/domain/schemas";
import {
  ackRoleMessage,
  type BootReport,
  fetchBootReport,
  fetchLaneEvents,
  fetchRoleMessages,
} from "../api";
import { PILL_LANE, StatusBadge } from "../components/StatusBadge";
import { Timestamp } from "../components/ticket/Timestamp";
import { Button } from "../components/ui/Button";
import { Field, FieldLabel, TextInput } from "../components/ui/Field";
import { RefreshCw } from "../components/ui/icons";
import { isSafeLinkUrl } from "../router";
import {
  bucketListNote,
  COORDINATION_EVENT_CAP,
  COORDINATION_EVENT_WINDOW,
  COORDINATION_POLL_MS,
  COORDINATION_SEEN_LIMIT,
  COORDINATION_UNREAD_LIMIT,
  coordinationCountCards,
  readCoordinationPrefs,
  writeCoordinationPrefs,
} from "./coordinationModel";

export interface CoordinationViewProps {
  projectId: string;
  canWriteTasks: boolean;
  refreshNonce: number;
  onSelectWorkItem: (id: string) => void;
}

interface CoordinationPayload {
  report: BootReport;
  unread: RoleMessageRecord[];
  seen: RoleMessageRecord[];
  events: ProjectEventRecord[];
}

interface LoadRequest {
  projectId: string;
  roleId: string;
  lane: string;
}

function eventScopeKey(projectId: string, lane: string): string {
  return `${projectId}\0${lane}`;
}

type BootWorkItem = BootReport["readyItems"][number];

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === "AbortError";
}

function mergeEvents(
  existing: readonly ProjectEventRecord[],
  incoming: readonly ProjectEventRecord[]
): ProjectEventRecord[] {
  const bySeq = new Map<number, ProjectEventRecord>();
  for (const event of existing) {
    bySeq.set(event.seq, event);
  }
  for (const event of incoming) {
    bySeq.set(event.seq, event);
  }
  return [...bySeq.values()]
    .sort((left, right) => left.seq - right.seq)
    .slice(-COORDINATION_EVENT_CAP);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : "Failed to load coordination";
}

export function CoordinationView(props: CoordinationViewProps) {
  const headingId = createUniqueId();
  const roleInputId = createUniqueId();
  const laneInputId = createUniqueId();
  const initialProjectId = untrack(() => props.projectId);
  const initialPrefs = readCoordinationPrefs(initialProjectId);
  const [roleInput, setRoleInput] = createSignal(initialPrefs.roleId);
  const [laneInput, setLaneInput] = createSignal(initialPrefs.lane);
  const [query, setQuery] = createSignal(initialPrefs);
  const [payload, setPayload] = createSignal<CoordinationPayload | null>(null);
  const [error, setError] = createSignal<string | null>(null);
  const [loading, setLoading] = createSignal(true);
  const [ackingId, setAckingId] = createSignal<string | null>(null);

  let controller: AbortController | null = null;
  let generation = 0;
  let commitTimer = 0;
  let publishedEventKey = "";
  let seenProjectId = initialProjectId;
  let shownEvents: ProjectEventRecord[] = [];
  let hasPayload = false;

  function publish(next: CoordinationPayload | null): void {
    shownEvents = next?.events ?? [];
    hasPayload = next !== null;
    setPayload(next);
  }

  onSettled(() => {
    const id = window.setInterval(() => {
      if (document.visibilityState !== "visible") {
        return;
      }
      const q = query();
      void runLoad({
        projectId: props.projectId,
        roleId: q.roleId,
        lane: q.lane,
      });
    }, COORDINATION_POLL_MS);
    return () => {
      window.clearTimeout(commitTimer);
      window.clearInterval(id);
      controller?.abort();
    };
  });

  async function runLoad(request: LoadRequest): Promise<void> {
    controller?.abort();
    const ac = new AbortController();
    controller = ac;
    const gen = ++generation;
    const requestEventKey = eventScopeKey(request.projectId, request.lane);
    // A lane or project change keeps this reset until that scope publishes.
    // Aborting or failing the load must not merge the previous tail later.
    const resetEvents = requestEventKey !== publishedEventKey;
    const previousEvents = resetEvents ? [] : shownEvents.slice();
    if (!hasPayload) {
      setLoading(true);
    }
    const lane = request.lane.trim();
    const laneQuery = lane.length > 0 ? lane : undefined;
    try {
      const report = await fetchBootReport(request.projectId, {
        roleId: request.roleId,
        lane: laneQuery,
        signal: ac.signal,
      });
      const [unread, seen] = await Promise.all([
        fetchRoleMessages(request.projectId, {
          toRole: request.roleId,
          status: "unread",
          lane: laneQuery,
          limit: COORDINATION_UNREAD_LIMIT,
          signal: ac.signal,
        }),
        fetchRoleMessages(request.projectId, {
          toRole: request.roleId,
          status: "seen",
          lane: laneQuery,
          limit: COORDINATION_SEEN_LIMIT,
          signal: ac.signal,
        }),
      ]);
      const highestSeq = previousEvents.reduce((max, event) => Math.max(max, event.seq), 0);
      const afterSeq =
        resetEvents || previousEvents.length === 0
          ? Math.max(0, report.latestEventSeq - COORDINATION_EVENT_WINDOW)
          : highestSeq;
      const page = await fetchLaneEvents(request.projectId, {
        roleId: request.roleId,
        lane: laneQuery,
        afterSeq,
        limit: COORDINATION_EVENT_WINDOW,
        signal: ac.signal,
      });
      if (gen !== generation || ac.signal.aborted) {
        return;
      }
      const events =
        resetEvents || previousEvents.length === 0
          ? [...page.events]
              .sort((left, right) => left.seq - right.seq)
              .slice(-COORDINATION_EVENT_CAP)
          : mergeEvents(previousEvents, page.events);
      publish({ report, unread, seen, events });
      publishedEventKey = requestEventKey;
      setError(null);
      setLoading(false);
    } catch (caught) {
      if (gen !== generation || isAbortError(caught)) {
        return;
      }
      setLoading(false);
      setError(errorMessage(caught));
    }
  }

  createEffect(
    () => ({
      projectId: props.projectId,
      roleId: query().roleId,
      lane: query().lane,
      nonce: props.refreshNonce,
    }),
    (request) => {
      if (request.projectId !== seenProjectId) {
        window.clearTimeout(commitTimer);
        commitTimer = 0;
        controller?.abort();
        generation += 1;
        seenProjectId = request.projectId;
        const prefs = readCoordinationPrefs(request.projectId);
        setRoleInput(prefs.roleId);
        setLaneInput(prefs.lane);
        setQuery(prefs);
        publish(null);
        setError(null);
        setLoading(true);
        return;
      }
      void runLoad({
        projectId: request.projectId,
        roleId: request.roleId,
        lane: request.lane,
      });
    }
  );

  function commitInputs(roleValue: string, laneValue: string) {
    window.clearTimeout(commitTimer);
    const projectId = props.projectId;
    commitTimer = window.setTimeout(() => {
      commitTimer = 0;
      const role = roleValue.trim();
      const lane = laneValue.trim();
      const stillHere = projectId === props.projectId;
      const current = stillHere ? query() : readCoordinationPrefs(projectId);
      const nextRole = role.length >= 1 && role.length <= 100 ? role : current.roleId;
      const nextLane = lane.length <= 100 ? lane : current.lane;
      if (nextRole === current.roleId && nextLane === current.lane) {
        return;
      }
      const next = { roleId: nextRole, lane: nextLane };
      writeCoordinationPrefs(projectId, next);
      if (!stillHere) {
        return;
      }
      setQuery(next);
    }, 250);
  }

  function refresh() {
    const q = query();
    void runLoad({
      projectId: props.projectId,
      roleId: q.roleId,
      lane: q.lane,
    });
  }

  async function acknowledge(messageId: string, status: "seen" | "archived") {
    if (!props.canWriteTasks || ackingId() !== null) {
      return;
    }
    setAckingId(messageId);
    try {
      await ackRoleMessage(messageId, status);
    } catch (caught) {
      if (!isAbortError(caught)) {
        setError(errorMessage(caught));
      }
      return;
    } finally {
      setAckingId(null);
    }
    const q = query();
    await runLoad({
      projectId: props.projectId,
      roleId: q.roleId,
      lane: q.lane,
    });
  }

  const cards = () => {
    const data = payload();
    if (!data) {
      return null;
    }
    return coordinationCountCards({
      countsByStatus: data.report.countsByStatus,
      pendingGateCount: data.report.pendingGates.length,
      unreadCount: data.unread.length,
    });
  };

  return (
    <section aria-labelledby={headingId} class="flex flex-col gap-4">
      <div class="flex flex-wrap items-end justify-between gap-3">
        <div class="min-w-0">
          <h1 id={headingId} class="m-0 text-xl font-semibold tracking-tight text-text-primary">
            Coordination
          </h1>
          <p class="mt-0.5 mb-0 text-xs text-text-secondary">
            Boot snapshot, role inbox, and event tail. Refreshing this tab does not mark mail seen
            or advance a role cursor.
          </p>
        </div>
        <div class="flex flex-wrap items-end gap-2">
          <Field class="w-44">
            <FieldLabel for={roleInputId}>Role</FieldLabel>
            <TextInput
              id={roleInputId}
              value={roleInput()}
              maxlength={100}
              autocomplete="off"
              spellcheck={false}
              onValueChange={(value) => {
                setRoleInput(value);
                commitInputs(value, laneInput());
              }}
            />
          </Field>
          <Field class="w-44">
            <FieldLabel for={laneInputId}>Lane</FieldLabel>
            <TextInput
              id={laneInputId}
              value={laneInput()}
              maxlength={100}
              placeholder="All lanes"
              autocomplete="off"
              spellcheck={false}
              onValueChange={(value) => {
                setLaneInput(value);
                commitInputs(roleInput(), value);
              }}
            />
          </Field>
          <Button size="sm" onClick={refresh}>
            <RefreshCw class="size-3.5 shrink-0" aria-hidden="true" />
            <span>Refresh</span>
          </Button>
        </div>
      </div>

      <Show when={loading() && !payload()}>
        <p class="m-0 text-sm text-text-secondary">Loading coordination…</p>
      </Show>

      <Show when={!payload() && error()}>
        <div
          role="alert"
          class="flex flex-wrap items-center gap-3 rounded-lg border border-status-quarantine-border bg-status-quarantine-bg/40 px-3.5 py-2.5 text-sm text-status-quarantine-fg"
        >
          <span>{error()}</span>
          <Button size="sm" onClick={refresh}>
            Retry
          </Button>
        </div>
      </Show>

      <Show when={payload()}>
        {(data) => (
          <>
            <Show when={error()}>
              <p role="alert" class="m-0 text-sm text-status-quarantine-fg">
                {error()}
              </p>
            </Show>
            <CountGrid
              cards={cards()}
              roleId={query().roleId}
              unreadCapped={data().unread.length >= COORDINATION_UNREAD_LIMIT}
            />
            <RoleInbox
              roleId={query().roleId}
              unread={data().unread}
              seen={data().seen}
              canWriteTasks={props.canWriteTasks}
              ackingId={ackingId()}
              onAck={(id, status) => {
                void acknowledge(id, status);
              }}
              onSelectWorkItem={props.onSelectWorkItem}
            />
            <EventTail events={data().events} onSelectWorkItem={props.onSelectWorkItem} />
            <div class="grid grid-cols-1 gap-3 xl:grid-cols-2">
              <WorkItemBucket
                title="Ready"
                items={data().report.readyItems}
                onSelectWorkItem={props.onSelectWorkItem}
              />
              <WorkItemBucket
                title="Active"
                items={data().report.activeItems}
                onSelectWorkItem={props.onSelectWorkItem}
              />
              <WorkItemBucket
                title="Awaiting external"
                items={data().report.awaitingExternalItems}
                onSelectWorkItem={props.onSelectWorkItem}
              />
              <GateList
                gates={data().report.pendingGates}
                onSelectWorkItem={props.onSelectWorkItem}
              />
              <WorkItemBucket
                title="Spec approvals"
                items={data().report.awaitingSpecApprovalItems}
                onSelectWorkItem={props.onSelectWorkItem}
                rowNote="Approve or request changes from the Approval Inbox."
              />
              <WorkItemBucket
                title="Quarantine"
                items={data().report.quarantinedItems}
                onSelectWorkItem={props.onSelectWorkItem}
                rowNote="Reset quarantine from the Approval Inbox."
              />
              <PullRequestList
                pullRequests={data().report.openPullRequests}
                onSelectWorkItem={props.onSelectWorkItem}
              />
            </div>
          </>
        )}
      </Show>
    </section>
  );
}

function CountGrid(props: {
  cards: ReturnType<typeof coordinationCountCards> | null;
  roleId: string;
  unreadCapped: boolean;
}) {
  const cards = () => props.cards;
  return (
    <Show when={cards()}>
      {(resolved) => (
        <div class="grid grid-cols-2 gap-3 sm:grid-cols-3 xl:grid-cols-6">
          <CountCard
            id="ready"
            label="Ready"
            value={resolved().ready}
            subtitle="ready + changes_requested"
          />
          <CountCard
            id="active"
            label="Active"
            value={resolved().active}
            subtitle="leased + in_progress + in_review + awaiting_human_approval"
          />
          <CountCard
            id="awaiting-external"
            label="Awaiting external"
            value={resolved().awaitingExternal}
            subtitle="awaiting_external"
          />
          <CountCard id="gates" label="Gates" value={resolved().gates} subtitle="Project-wide" />
          <CountCard
            id="quarantine"
            label="Quarantine"
            value={resolved().quarantine}
            subtitle="Project-wide"
          />
          <CountCard
            id="unread"
            label="Unread"
            value={resolved().unread}
            subtitle={
              props.unreadCapped
                ? `${props.roleId} · Showing the 100 most recent unread messages.`
                : props.roleId
            }
          />
        </div>
      )}
    </Show>
  );
}

function CountCard(props: { id: string; label: string; value: number; subtitle: string }) {
  return (
    <article class="rounded-xl border border-border-subtle bg-surface p-3">
      <h2 class="m-0 text-xs font-medium text-text-secondary">{props.label}</h2>
      <p
        class="m-0 mt-1 text-2xl font-semibold tabular-nums text-text-primary"
        data-count={props.id}
      >
        {props.value}
      </p>
      <p class="m-0 mt-1 text-xs leading-snug text-text-muted">{props.subtitle}</p>
    </article>
  );
}

function RoleInbox(props: {
  roleId: string;
  unread: RoleMessageRecord[];
  seen: RoleMessageRecord[];
  canWriteTasks: boolean;
  ackingId: string | null;
  onAck: (id: string, status: "seen" | "archived") => void;
  onSelectWorkItem: (id: string) => void;
}) {
  return (
    <section class="flex flex-col gap-3 rounded-xl border border-border-subtle bg-surface p-4">
      <h2 class="m-0 text-sm font-semibold text-text-primary">Role inbox</h2>
      <p class="m-0 text-xs text-text-muted">
        Mail for {props.roleId}. Archived messages stay out of this view.
      </p>
      <MessageGroup
        title="Unread"
        emptyText="No unread role messages for this role."
        cappedText={
          props.unread.length >= COORDINATION_UNREAD_LIMIT
            ? "Showing the 100 most recent unread messages."
            : null
        }
        messages={props.unread}
        canWriteTasks={props.canWriteTasks}
        ackingId={props.ackingId}
        allowMarkSeen={true}
        onAck={props.onAck}
        onSelectWorkItem={props.onSelectWorkItem}
      />
      <MessageGroup
        title="Seen"
        emptyText="No seen role messages."
        cappedText={
          props.seen.length >= COORDINATION_SEEN_LIMIT
            ? "Showing the 50 most recent seen messages."
            : null
        }
        messages={props.seen}
        canWriteTasks={props.canWriteTasks}
        ackingId={props.ackingId}
        allowMarkSeen={false}
        onAck={props.onAck}
        onSelectWorkItem={props.onSelectWorkItem}
      />
    </section>
  );
}

function MessageGroup(props: {
  title: string;
  emptyText: string;
  cappedText: string | null;
  messages: RoleMessageRecord[];
  canWriteTasks: boolean;
  ackingId: string | null;
  allowMarkSeen: boolean;
  onAck: (id: string, status: "seen" | "archived") => void;
  onSelectWorkItem: (id: string) => void;
}) {
  return (
    <div class="flex flex-col gap-2">
      <h3 class="m-0 text-xs font-semibold tracking-wide text-text-secondary uppercase">
        {props.title}
      </h3>
      <Show when={props.cappedText}>
        <p class="m-0 text-xs text-text-muted">{props.cappedText}</p>
      </Show>
      <Show
        when={props.messages.length > 0}
        fallback={<p class="m-0 text-sm text-text-secondary">{props.emptyText}</p>}
      >
        <ul class="m-0 flex list-none flex-col gap-2 p-0">
          <For each={props.messages}>
            {(message) => (
              <li class="rounded-lg border border-border-subtle px-3 py-2.5">
                <div class="flex flex-wrap items-center gap-2 text-xs text-text-secondary">
                  <span class="font-medium text-text-primary">
                    {message.fromRole} → {message.toRole}
                  </span>
                  <span>{message.status}</span>
                  <Show when={message.lane}>
                    {(lane) => <span class={PILL_LANE}>{lane()}</span>}
                  </Show>
                  <Timestamp iso={message.createdAt} />
                </div>
                <p class="mt-1 mb-0 text-sm font-medium text-text-primary">{message.subject}</p>
                <p class="mt-1 mb-0 text-sm whitespace-pre-wrap text-text-secondary">
                  {message.body}
                </p>
                <div class="mt-2 flex flex-wrap items-center gap-2">
                  <Show when={message.workItemId}>
                    {(workItemId) => (
                      <Button
                        size="sm"
                        variant="ghost"
                        onClick={() => props.onSelectWorkItem(workItemId())}
                      >
                        Open work item
                      </Button>
                    )}
                  </Show>
                  <Show when={props.allowMarkSeen}>
                    <Button
                      size="sm"
                      disabled={!props.canWriteTasks || props.ackingId === message.id}
                      aria-label={props.canWriteTasks ? undefined : "Requires tasks:write"}
                      onClick={() => props.onAck(message.id, "seen")}
                    >
                      Mark seen
                    </Button>
                  </Show>
                  <Button
                    size="sm"
                    disabled={!props.canWriteTasks || props.ackingId === message.id}
                    aria-label={props.canWriteTasks ? undefined : "Requires tasks:write"}
                    onClick={() => props.onAck(message.id, "archived")}
                  >
                    Archive
                  </Button>
                </div>
              </li>
            )}
          </For>
        </ul>
      </Show>
    </div>
  );
}

function EventTail(props: {
  events: ProjectEventRecord[];
  onSelectWorkItem: (id: string) => void;
}) {
  return (
    <section class="flex flex-col gap-2 rounded-xl border border-border-subtle bg-surface p-4">
      <h2 class="m-0 text-sm font-semibold text-text-primary">Event tail</h2>
      <Show
        when={props.events.length > 0}
        fallback={<p class="m-0 text-sm text-text-secondary">No project events in this range.</p>}
      >
        <ol class="m-0 flex list-none flex-col gap-2 p-0">
          <For each={props.events}>
            {(event) => (
              <li class="rounded-lg border border-border-subtle px-3 py-2.5">
                <div class="flex flex-wrap items-center gap-2 text-xs text-text-secondary">
                  <span class="font-mono tabular-nums text-text-primary">{event.seq}</span>
                  <span>{event.source}</span>
                  <span>{event.eventType}</span>
                  <Show when={event.lane}>{(lane) => <span class={PILL_LANE}>{lane()}</span>}</Show>
                  <Timestamp iso={event.createdAt} />
                  <Show when={event.workItemId}>
                    {(workItemId) => (
                      <Button
                        size="sm"
                        variant="ghost"
                        onClick={() => props.onSelectWorkItem(workItemId())}
                      >
                        Open work item
                      </Button>
                    )}
                  </Show>
                </div>
                <p class="mt-1 mb-0 text-sm whitespace-pre-wrap text-text-secondary">
                  {event.eventLine}
                </p>
              </li>
            )}
          </For>
        </ol>
      </Show>
    </section>
  );
}

function WorkItemBucket(props: {
  title: string;
  items: BootWorkItem[];
  onSelectWorkItem: (id: string) => void;
  rowNote?: string;
}) {
  const note = () => bucketListNote(props.items.length);
  return (
    <section class="flex flex-col gap-2 rounded-xl border border-border-subtle bg-surface p-4">
      <h2 class="m-0 text-sm font-semibold text-text-primary">{props.title}</h2>
      <Show when={note()}>
        <p class="m-0 text-xs text-text-muted">{note()}</p>
      </Show>
      <ul class="m-0 flex list-none flex-col gap-2 p-0">
        <For each={props.items}>
          {(item) => (
            <li class="flex flex-col gap-1.5 rounded-lg border border-border-subtle px-3 py-2.5">
              <div class="flex flex-wrap items-center gap-2">
                <Button size="sm" variant="ghost" onClick={() => props.onSelectWorkItem(item.id)}>
                  <span class="font-mono">{item.itemKey}</span>
                  <span class="truncate">{item.title}</span>
                </Button>
                <StatusBadge status={item.status} />
                <Show when={item.lane}>{(lane) => <span class={PILL_LANE}>{lane()}</span>}</Show>
              </div>
              <Show when={props.rowNote}>
                <p class="m-0 text-xs text-text-muted">{props.rowNote}</p>
              </Show>
            </li>
          )}
        </For>
      </ul>
    </section>
  );
}

function GateList(props: {
  gates: BootReport["pendingGates"];
  onSelectWorkItem: (id: string) => void;
}) {
  const note = () => bucketListNote(props.gates.length);
  return (
    <section class="flex flex-col gap-2 rounded-xl border border-border-subtle bg-surface p-4">
      <h2 class="m-0 text-sm font-semibold text-text-primary">Pending gates</h2>
      <Show when={note()}>
        <p class="m-0 text-xs text-text-muted">{note()}</p>
      </Show>
      <ul class="m-0 flex list-none flex-col gap-2 p-0">
        <For each={props.gates}>
          {(gate) => (
            <li class="flex flex-col gap-1.5 rounded-lg border border-border-subtle px-3 py-2.5">
              <div class="flex flex-wrap items-center gap-2">
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() => props.onSelectWorkItem(gate.workItemId)}
                >
                  <span class="font-mono">{gate.itemKey}</span>
                  <span class="truncate">{gate.workItemTitle}</span>
                </Button>
                <span class={PILL_LANE}>{gate.gateType}</span>
              </div>
              <p class="m-0 text-sm whitespace-pre-wrap text-text-secondary">{gate.reason}</p>
              <p class="m-0 text-xs text-text-muted">Decide gates in Approval Inbox.</p>
            </li>
          )}
        </For>
      </ul>
    </section>
  );
}

function PullRequestList(props: {
  pullRequests: BootReport["openPullRequests"];
  onSelectWorkItem: (id: string) => void;
}) {
  return (
    <section class="flex flex-col gap-2 rounded-xl border border-border-subtle bg-surface p-4">
      <h2 class="m-0 text-sm font-semibold text-text-primary">Open pull requests</h2>
      <Show
        when={props.pullRequests.length > 0}
        fallback={<p class="m-0 text-sm text-text-secondary">No open pull requests.</p>}
      >
        <ul class="m-0 flex list-none flex-col gap-2 p-0">
          <For each={props.pullRequests}>
            {(pr) => (
              <li class="flex flex-wrap items-center gap-2 rounded-lg border border-border-subtle px-3 py-2.5 text-sm">
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() => props.onSelectWorkItem(pr.workItemId)}
                >
                  Open work item
                </Button>
                <Show
                  when={isSafeLinkUrl(pr.prUrl) ? pr.prUrl : null}
                  fallback={<span class="text-text-secondary">{pr.branchName}</span>}
                >
                  {(href) => (
                    <a
                      href={href()}
                      target="_blank"
                      rel="noopener"
                      class="font-medium text-accent underline-offset-2 hover:underline"
                    >
                      PR #{pr.prNumber}
                    </a>
                  )}
                </Show>
                <span class="text-text-secondary">{pr.branchName}</span>
              </li>
            )}
          </For>
        </ul>
      </Show>
    </section>
  );
}
