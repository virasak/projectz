import { createEffect, createMemo, createSignal, createUniqueId, For, Show } from "solid-js";
import {
  fetchProjectWorkerLogs,
  type WorkerClientRecord,
  type WorkerLogEntry,
  type WorkerLogLevel,
  type WorkerLogsQueryParams,
  type WorkerLogsResponse,
} from "../api";
import { PILL_BASE } from "./StatusBadge";
import { Button } from "./ui/Button";
import { cx } from "./ui/classes";
import { Label, TextInput } from "./ui/Field";
import { AlertCircle, ArrowDown, Pause, Play, RefreshCw, Search, Terminal } from "./ui/icons";
import { Select, type SelectOption } from "./ui/Select";

export interface WorkerLogsPanelProps {
  projectId: string;
  workers: readonly WorkerClientRecord[];
  selectedClientId: string | null;
  onSelectClientId: (clientId: string | null) => void;
  latestWorkerLogBatch?: { seq: number; entries: readonly WorkerLogEntry[] } | null;
  socketConnected?: boolean;
  onSelectWorkItem: (workItemId: string) => void;
  /** Drawer layout: drop the outer card, heading, and 420px log cap. */
  embedded?: boolean;
}

type LogCategory = "all" | "events" | "output" | "daemon";
type LogLevelFilter = "all" | "error" | "warn_error" | "info";

const INITIAL_LOG_LIMIT = 100;
const MAX_BUFFERED_LOGS = 500;
const FOLLOW_BOTTOM_THRESHOLD_PX = 40;
const ALL_WORKERS_VALUE = "";

const CATEGORY_OPTIONS: readonly SelectOption[] = [
  { value: "all", label: "All activity" },
  { value: "events", label: "Important Events" },
  { value: "output", label: "Agent Output" },
  { value: "daemon", label: "Daemon Logs" },
];

const LEVEL_OPTIONS: readonly SelectOption[] = [
  { value: "all", label: "All levels" },
  { value: "error", label: "Errors only" },
  { value: "warn_error", label: "Warnings & Errors" },
  { value: "info", label: "Info only" },
];

const LEVEL_PILL_CLASSES: Record<WorkerLogLevel, string> = {
  info: "bg-status-ready-bg text-status-ready-fg",
  warn: "bg-status-active-bg text-status-active-fg",
  error: "bg-status-quarantine-bg text-status-quarantine-fg",
};

function getSourceBadge(entry: WorkerLogEntry): { label: string; className: string } {
  if (entry.kind === "event") {
    return {
      label: "EVENT",
      className: "bg-status-review-bg text-status-review-fg",
    };
  }
  if (entry.stream === "stdout") {
    return {
      label: "STDOUT",
      className: "bg-status-done-bg text-status-done-fg",
    };
  }
  if (entry.stream === "stderr") {
    return {
      label: "STDERR",
      className: "bg-status-quarantine-bg text-status-quarantine-fg",
    };
  }
  return {
    label: "DAEMON",
    className: "bg-status-muted-bg text-status-muted-fg",
  };
}

function isLogCategory(value: string): value is LogCategory {
  return value === "all" || value === "events" || value === "output" || value === "daemon";
}

function isLogLevelFilter(value: string): value is LogLevelFilter {
  return value === "all" || value === "error" || value === "warn_error" || value === "info";
}

function isAbortError(err: unknown): boolean {
  return (
    (err instanceof DOMException && err.name === "AbortError") ||
    (err instanceof Error && err.name === "AbortError")
  );
}

function isNearBottom(el: HTMLElement): boolean {
  return el.scrollHeight - el.scrollTop - el.clientHeight <= FOLLOW_BOTTOM_THRESHOLD_PX;
}

function buildServerQuery(
  clientId: string | null,
  category: LogCategory,
  levelFilter: LogLevelFilter,
  extra?: Partial<Pick<WorkerLogsQueryParams, "beforeId" | "limit" | "level">>
): WorkerLogsQueryParams {
  const query: WorkerLogsQueryParams = {
    limit: extra?.limit ?? INITIAL_LOG_LIMIT,
  };
  if (clientId !== null) {
    query.clientId = clientId;
  }
  if (category === "events") {
    query.kind = "event";
  } else if (category === "output") {
    query.kind = "log";
  } else if (category === "daemon") {
    query.kind = "log";
    query.stream = "daemon";
  }
  if (extra?.level !== undefined) {
    query.level = extra.level;
  } else if (levelFilter === "error") {
    query.level = "error";
  } else if (levelFilter === "info") {
    query.level = "info";
  }
  if (extra?.beforeId !== undefined) {
    query.beforeId = extra.beforeId;
  }
  return query;
}

async function fetchWorkerLogsForFilter(
  projectId: string,
  clientId: string | null,
  category: LogCategory,
  levelFilter: LogLevelFilter,
  extra?: Partial<Pick<WorkerLogsQueryParams, "beforeId" | "limit">>,
  options?: { signal?: AbortSignal }
): Promise<WorkerLogsResponse> {
  if (levelFilter === "warn_error") {
    const warnParams = buildServerQuery(clientId, category, levelFilter, {
      ...extra,
      level: "warn",
    });
    const errorParams = buildServerQuery(clientId, category, levelFilter, {
      ...extra,
      level: "error",
    });
    const [warnRes, errorRes] = await Promise.all([
      fetchProjectWorkerLogs(projectId, warnParams, options),
      fetchProjectWorkerLogs(projectId, errorParams, options),
    ]);
    const unclippedMerged = mergeEntries(warnRes.entries, errorRes.entries, null);
    const maxCount = extra?.beforeId === undefined ? (extra?.limit ?? INITIAL_LOG_LIMIT) : null;
    const entries =
      maxCount !== null && unclippedMerged.length > maxCount
        ? unclippedMerged.slice(unclippedMerged.length - maxCount)
        : unclippedMerged;
    return {
      projectId: warnRes.projectId,
      entries,
      latestId: Math.max(warnRes.latestId, errorRes.latestId),
      hasMore:
        warnRes.hasMore ||
        errorRes.hasMore ||
        (maxCount !== null && unclippedMerged.length > maxCount),
    };
  }
  const params = buildServerQuery(clientId, category, levelFilter, extra);
  return fetchProjectWorkerLogs(projectId, params, options);
}

function matchesActiveFilters(
  entry: WorkerLogEntry,
  clientId: string | null,
  category: LogCategory,
  levelFilter: LogLevelFilter
): boolean {
  if (clientId !== null && entry.clientId !== clientId) {
    return false;
  }
  if (category === "events" && entry.kind !== "event") {
    return false;
  }
  if (
    category === "output" &&
    !(entry.kind === "log" && (entry.stream === "stdout" || entry.stream === "stderr"))
  ) {
    return false;
  }
  if (category === "daemon" && !(entry.kind === "log" && entry.stream === "daemon")) {
    return false;
  }
  if (levelFilter === "error" && entry.level !== "error") {
    return false;
  }
  if (levelFilter === "warn_error" && entry.level !== "warn" && entry.level !== "error") {
    return false;
  }
  if (levelFilter === "info" && entry.level !== "info") {
    return false;
  }
  return true;
}

function matchesSearch(entry: WorkerLogEntry, query: string): boolean {
  if (query.length === 0) {
    return true;
  }
  return (
    entry.message.toLowerCase().includes(query) ||
    entry.event.toLowerCase().includes(query) ||
    (entry.itemKey ?? "").toLowerCase().includes(query) ||
    entry.clientName.toLowerCase().includes(query) ||
    (entry.runId ?? "").toLowerCase().includes(query)
  );
}

function mergeEntries(
  existing: readonly WorkerLogEntry[],
  incoming: readonly WorkerLogEntry[],
  maxCount: number | null
): WorkerLogEntry[] {
  const byId = new Map<number, WorkerLogEntry>();
  for (const item of existing) {
    byId.set(item.id, item);
  }
  for (const item of incoming) {
    byId.set(item.id, item);
  }
  const merged = Array.from(byId.values()).sort((a, b) => a.id - b.id);
  if (maxCount !== null && merged.length > maxCount) {
    return merged.slice(merged.length - maxCount);
  }
  return merged;
}

function formatLogTimestamp(iso: string): string {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) {
    return iso;
  }
  return new Intl.DateTimeFormat(undefined, {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  }).format(ms);
}

function hasDetailKeys(
  details: Record<string, unknown> | null
): details is Record<string, unknown> {
  return details !== null && Object.keys(details).length > 0;
}

export function WorkerLogsPanel(props: WorkerLogsPanelProps) {
  const headingId = createUniqueId();
  const embedded = () => props.embedded === true;
  const workerSelectId = createUniqueId();
  const workerLabelId = createUniqueId();
  const categorySelectId = createUniqueId();
  const categoryLabelId = createUniqueId();
  const levelSelectId = createUniqueId();
  const levelLabelId = createUniqueId();
  const searchInputId = createUniqueId();

  const [category, setCategory] = createSignal<LogCategory>("all");
  const [levelFilter, setLevelFilter] = createSignal<LogLevelFilter>("all");
  const [search, setSearch] = createSignal("");
  const [entries, setEntries] = createSignal<WorkerLogEntry[]>([]);
  const [hasMore, setHasMore] = createSignal(false);
  const [loading, setLoading] = createSignal(false);
  const [loadingEarlier, setLoadingEarlier] = createSignal(false);
  const [error, setError] = createSignal<string | null>(null);
  const [following, setFollowing] = createSignal(true);
  const [refreshNonce, setRefreshNonce] = createSignal(0);

  let logScrollRef: HTMLElement | undefined;
  let requestGeneration = 0;
  let lastBatchSeq = -1;
  let earlierController: AbortController | null = null;
  let isFollowing = true;
  let lastProgrammaticScrollTop: number | null = null;

  const setFollowingState = (next: boolean) => {
    isFollowing = next;
    setFollowing(next);
  };

  const scrollToBottomNow = () => {
    if (!logScrollRef) return;
    logScrollRef.scrollTop = logScrollRef.scrollHeight;
    lastProgrammaticScrollTop = logScrollRef.scrollTop;
  };

  const scheduleScrollToBottom = () => {
    queueMicrotask(() => {
      if (isFollowing) {
        scrollToBottomNow();
      }
    });
  };

  const workerOptions = createMemo<readonly SelectOption[]>(() => {
    const options: SelectOption[] = [{ value: ALL_WORKERS_VALUE, label: "All workers" }];
    const seen = new Set<string>();
    for (const worker of props.workers) {
      if (seen.has(worker.clientId)) continue;
      seen.add(worker.clientId);
      options.push({ value: worker.clientId, label: worker.clientName });
    }
    const selected = props.selectedClientId;
    if (selected !== null && !seen.has(selected)) {
      options.push({ value: selected, label: selected });
    }
    return options;
  });

  const normalizedSearch = createMemo(() => search().trim().toLowerCase());

  const visibleEntries = createMemo(() => {
    const query = normalizedSearch();
    if (query.length === 0) {
      return entries();
    }
    return entries().filter((entry) => matchesSearch(entry, query));
  });

  const hasActiveFilters = createMemo(
    () =>
      props.selectedClientId !== null ||
      category() !== "all" ||
      levelFilter() !== "all" ||
      normalizedSearch().length > 0
  );

  const loadKey = createMemo(() => ({
    projectId: props.projectId,
    clientId: props.selectedClientId,
    category: category(),
    levelFilter: levelFilter(),
    nonce: refreshNonce(),
  }));

  createEffect(loadKey, (key) => {
    requestGeneration += 1;
    const gen = requestGeneration;
    if (earlierController) {
      earlierController.abort();
      earlierController = null;
    }
    const controller = new AbortController();
    setLoading(true);
    setLoadingEarlier(false);
    setError(null);
    setEntries([]);
    setHasMore(false);

    void fetchWorkerLogsForFilter(
      key.projectId,
      key.clientId,
      key.category,
      key.levelFilter,
      { limit: INITIAL_LOG_LIMIT },
      { signal: controller.signal }
    )
      .then((res) => {
        if (gen !== requestGeneration || controller.signal.aborted) return;
        const filtered = res.entries.filter((entry) =>
          matchesActiveFilters(entry, key.clientId, key.category, key.levelFilter)
        );
        setEntries((prev) => mergeEntries(prev, filtered, MAX_BUFFERED_LOGS));
        setHasMore(res.hasMore);
        if (isFollowing) {
          scheduleScrollToBottom();
        }
      })
      .catch((err: unknown) => {
        if (gen !== requestGeneration || controller.signal.aborted || isAbortError(err)) return;
        setError(err instanceof Error ? err.message : "Failed to load worker logs");
      })
      .finally(() => {
        if (gen !== requestGeneration || controller.signal.aborted) return;
        setLoading(false);
      });

    return () => {
      controller.abort();
      if (earlierController) {
        earlierController.abort();
        earlierController = null;
      }
    };
  });

  createEffect(
    () => ({
      batch: props.latestWorkerLogBatch ?? null,
      projectId: props.projectId,
      clientId: props.selectedClientId,
      category: category(),
      levelFilter: levelFilter(),
    }),
    ({ batch, projectId, clientId, category: activeCategory, levelFilter: activeLevel }) => {
      if (!batch || batch.seq === lastBatchSeq) {
        return;
      }
      lastBatchSeq = batch.seq;
      const matching = batch.entries.filter(
        (entry) =>
          entry.projectId === projectId &&
          matchesActiveFilters(entry, clientId, activeCategory, activeLevel)
      );
      if (matching.length === 0) {
        return;
      }
      const shouldScroll =
        isFollowing &&
        (!logScrollRef ||
          logScrollRef.scrollHeight <= logScrollRef.clientHeight ||
          isNearBottom(logScrollRef));
      setEntries((prev) => mergeEntries(prev, matching, MAX_BUFFERED_LOGS));
      if (shouldScroll) {
        scheduleScrollToBottom();
      }
    }
  );

  const handleLoadEarlier = () => {
    const oldest = entries()[0];
    if (!oldest || loadingEarlier()) {
      return;
    }
    const gen = requestGeneration;
    const clientId = props.selectedClientId;
    const activeCategory = category();
    const activeLevel = levelFilter();
    if (earlierController) {
      earlierController.abort();
    }
    const controller = new AbortController();
    earlierController = controller;
    setLoadingEarlier(true);
    setError(null);

    void fetchWorkerLogsForFilter(
      props.projectId,
      clientId,
      activeCategory,
      activeLevel,
      { beforeId: oldest.id, limit: INITIAL_LOG_LIMIT },
      { signal: controller.signal }
    )
      .then((res) => {
        if (gen !== requestGeneration || controller.signal.aborted) return;
        const filtered = res.entries.filter((entry) =>
          matchesActiveFilters(entry, clientId, activeCategory, activeLevel)
        );
        setEntries((prev) => mergeEntries(prev, filtered, null));
        setHasMore(res.hasMore);
      })
      .catch((err: unknown) => {
        if (gen !== requestGeneration || controller.signal.aborted || isAbortError(err)) return;
        setError(err instanceof Error ? err.message : "Failed to load earlier worker logs");
      })
      .finally(() => {
        if (earlierController === controller) {
          earlierController = null;
        }
        if (gen !== requestGeneration || controller.signal.aborted) return;
        setLoadingEarlier(false);
      });
  };

  const handleLogScroll = (event: Event & { currentTarget: HTMLElement }) => {
    const el = event.currentTarget;
    if (el.scrollHeight <= el.clientHeight) {
      return;
    }
    if (isNearBottom(el)) {
      lastProgrammaticScrollTop = null;
      return;
    }
    if (lastProgrammaticScrollTop !== null && el.scrollTop === lastProgrammaticScrollTop) {
      return;
    }
    if (isFollowing) {
      setFollowingState(false);
    }
  };

  const jumpToLatest = () => {
    setFollowingState(true);
    scrollToBottomNow();
  };

  const handleRefresh = () => {
    setRefreshNonce((n) => n + 1);
  };

  const toggleFollow = () => {
    const next = !isFollowing;
    setFollowingState(next);
    if (next) {
      scrollToBottomNow();
    }
  };

  return (
    <section
      aria-labelledby={embedded() ? undefined : headingId}
      aria-label={embedded() ? "Worker Activity & Logs" : undefined}
      class={
        embedded()
          ? "flex min-h-0 flex-1 flex-col gap-3"
          : "flex flex-col gap-3 rounded-xl border border-border-subtle bg-surface p-4"
      }
    >
      <div
        class={cx(
          "flex flex-wrap items-center gap-2",
          embedded() ? "justify-end" : "justify-between"
        )}
      >
        <Show when={!embedded()}>
          <div class="flex flex-wrap items-center gap-2">
            <h2
              id={headingId}
              class="m-0 flex items-center gap-2 text-sm font-semibold text-text-primary"
            >
              <Terminal class="size-4 text-accent" aria-hidden="true" />
              <span>Worker Activity &amp; Logs</span>
            </h2>
            <span
              class={cx(
                PILL_BASE,
                props.socketConnected
                  ? "bg-status-done-bg text-status-done-fg"
                  : "bg-status-muted-bg text-status-muted-fg"
              )}
              data-stream-state={props.socketConnected ? "live" : "offline"}
            >
              <span
                class={cx(
                  "size-1.5 rounded-full",
                  props.socketConnected ? "bg-status-done-fg" : "bg-status-muted-fg"
                )}
                aria-hidden="true"
              />
              {props.socketConnected ? "Live" : "Offline"}
            </span>
          </div>
        </Show>

        <div class="flex flex-wrap items-center gap-2">
          <Show when={!following() && visibleEntries().length > 0}>
            <Button size="sm" onClick={jumpToLatest}>
              <ArrowDown class="size-3.5 shrink-0" aria-hidden="true" />
              <span>Jump to latest</span>
            </Button>
          </Show>
          <Button
            size="sm"
            variant={following() ? "primary" : "default"}
            aria-pressed={following() ? "true" : "false"}
            onClick={toggleFollow}
          >
            <Show
              when={following()}
              fallback={<Play class="size-3.5 shrink-0" aria-hidden="true" />}
            >
              <Pause class="size-3.5 shrink-0" aria-hidden="true" />
            </Show>
            <span>{following() ? "Follow" : "Paused"}</span>
          </Button>
          <Button size="sm" disabled={loading()} onClick={handleRefresh}>
            <RefreshCw class="size-3.5 shrink-0" aria-hidden="true" />
            <span>Refresh</span>
          </Button>
        </div>
      </div>

      <div
        class={
          embedded()
            ? "grid grid-cols-1 gap-2.5 sm:grid-cols-2"
            : "grid grid-cols-1 gap-2.5 sm:grid-cols-2 lg:grid-cols-4"
        }
      >
        <div class="flex min-w-0 flex-col gap-1">
          <Label id={workerLabelId} for={workerSelectId}>
            Worker
          </Label>
          <Select
            id={workerSelectId}
            ariaLabelledBy={workerLabelId}
            value={props.selectedClientId ?? ALL_WORKERS_VALUE}
            onValueChange={(next) => props.onSelectClientId(next.length > 0 ? next : null)}
            options={workerOptions()}
          />
        </div>

        <div class="flex min-w-0 flex-col gap-1">
          <Label id={categoryLabelId} for={categorySelectId}>
            Category
          </Label>
          <Select
            id={categorySelectId}
            ariaLabelledBy={categoryLabelId}
            value={category()}
            onValueChange={(next) => {
              if (isLogCategory(next)) {
                setCategory(next);
              }
            }}
            options={CATEGORY_OPTIONS}
          />
        </div>

        <div class="flex min-w-0 flex-col gap-1">
          <Label id={levelLabelId} for={levelSelectId}>
            Level
          </Label>
          <Select
            id={levelSelectId}
            ariaLabelledBy={levelLabelId}
            value={levelFilter()}
            onValueChange={(next) => {
              if (isLogLevelFilter(next)) {
                setLevelFilter(next);
              }
            }}
            options={LEVEL_OPTIONS}
          />
        </div>

        <div class="flex min-w-0 flex-col gap-1">
          <Label for={searchInputId}>Search</Label>
          <div class="relative flex items-center">
            <Search
              class="pointer-events-none absolute left-2.5 size-3.5 text-text-muted"
              aria-hidden="true"
            />
            <TextInput
              id={searchInputId}
              type="search"
              value={search()}
              onInput={(event) => setSearch(event.currentTarget.value)}
              placeholder="Filter message, event, ticket, run…"
              class="pl-8"
            />
          </div>
        </div>
      </div>

      <Show when={error()}>
        {(message) => (
          <div
            role="alert"
            class="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-status-quarantine-fg/35 bg-status-quarantine-bg px-3 py-2 text-xs font-medium text-status-quarantine-fg"
          >
            <div class="flex items-center gap-2">
              <AlertCircle class="size-4 shrink-0" aria-hidden="true" />
              <span>{message()}</span>
            </div>
            <Button size="sm" onClick={handleRefresh}>
              Retry
            </Button>
          </div>
        )}
      </Show>

      <section
        ref={(el) => {
          logScrollRef = el;
        }}
        onScroll={handleLogScroll}
        tabindex={0}
        aria-label="Worker logs and events output"
        class={
          embedded()
            ? "min-h-[240px] flex-1 overflow-y-auto rounded-lg border border-border-subtle bg-canvas focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring"
            : "max-h-[420px] overflow-y-auto rounded-lg border border-border-subtle bg-canvas focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring"
        }
      >
        <Show
          when={visibleEntries().length > 0}
          fallback={
            <div class="flex min-h-28 items-center justify-center p-6 text-center text-xs text-text-muted">
              <Show when={!loading()} fallback={<span>Loading worker activity and logs…</span>}>
                <span>
                  {hasActiveFilters()
                    ? "No worker logs or events match the active filters."
                    : "No worker logs or lifecycle events have been recorded yet."}
                </span>
              </Show>
            </div>
          }
        >
          <ol
            aria-label="Worker logs and events"
            aria-live="off"
            class="m-0 flex list-none flex-col divide-y divide-border-subtle p-0"
          >
            <For each={visibleEntries()}>
              {(entry) => {
                const source = getSourceBadge(entry);
                return (
                  <li class="flex flex-col gap-1 px-3 py-2 text-xs transition-colors hover:bg-surface-muted/50">
                    <div class="flex flex-wrap items-center gap-1.5">
                      <time
                        datetime={entry.timestamp}
                        title={entry.timestamp}
                        class="shrink-0 font-mono text-[11px] tabular-nums text-text-muted"
                      >
                        {formatLogTimestamp(entry.timestamp)}
                      </time>
                      <span
                        class={cx(
                          PILL_BASE,
                          "px-1.5 py-0 font-mono text-[10px] uppercase",
                          LEVEL_PILL_CLASSES[entry.level]
                        )}
                      >
                        {entry.level}
                      </span>
                      <span
                        class={cx(
                          PILL_BASE,
                          "px-1.5 py-0 font-mono text-[10px] uppercase",
                          source.className
                        )}
                      >
                        {source.label}
                      </span>
                      <button
                        type="button"
                        class="cursor-pointer border-0 bg-transparent p-0 font-mono text-[11px] font-medium text-text-secondary hover:text-accent hover:underline"
                        onClick={() => props.onSelectClientId(entry.clientId)}
                      >
                        {entry.clientName}
                      </button>
                      <span class="font-mono text-[11px] font-semibold text-text-primary">
                        {entry.event}
                      </span>
                      <Show when={entry.itemKey}>
                        {(itemKey) => (
                          <Show
                            when={entry.workItemId}
                            fallback={
                              <span class="rounded border border-border-subtle bg-surface-muted px-1.5 py-0 font-mono text-[10px] text-text-secondary">
                                {itemKey()}
                              </span>
                            }
                          >
                            {(workItemId) => (
                              <button
                                type="button"
                                class="cursor-pointer rounded border border-accent/40 bg-accent-soft px-1.5 py-0 font-mono text-[10px] font-medium text-accent transition-colors hover:border-accent"
                                onClick={() => props.onSelectWorkItem(workItemId())}
                              >
                                {itemKey()}
                              </button>
                            )}
                          </Show>
                        )}
                      </Show>
                      <Show when={entry.runId}>
                        {(runId) => (
                          <span class="font-mono text-[10px] text-text-muted" title={runId()}>
                            run:{runId()}
                          </span>
                        )}
                      </Show>
                    </div>
                    <div class="min-w-0 font-mono text-xs break-words whitespace-pre-wrap text-text-primary">
                      {entry.message}
                    </div>
                    <Show when={hasDetailKeys(entry.details) ? entry.details : null}>
                      {(details) => (
                        <details class="mt-0.5">
                          <summary class="cursor-pointer text-[11px] font-medium text-text-secondary hover:text-text-primary">
                            Details
                          </summary>
                          <pre class="mt-1 mb-0 overflow-x-auto rounded border border-border-subtle bg-surface p-2 font-mono text-[11px] text-text-secondary">
                            {JSON.stringify(details(), null, 2)}
                          </pre>
                        </details>
                      )}
                    </Show>
                  </li>
                );
              }}
            </For>
          </ol>
        </Show>
      </section>

      <div class="flex flex-wrap items-center justify-between gap-2 text-xs text-text-muted">
        <span class="tabular-nums">
          {visibleEntries().length} {visibleEntries().length === 1 ? "entry" : "entries"} shown
          <Show
            when={normalizedSearch().length > 0 && visibleEntries().length !== entries().length}
          >
            <span> ({entries().length} loaded)</span>
          </Show>
        </span>
        <Show when={hasMore() && entries().length > 0}>
          <Button size="sm" disabled={loadingEarlier()} onClick={handleLoadEarlier}>
            {loadingEarlier() ? "Loading…" : "Load earlier"}
          </Button>
        </Show>
      </div>
    </section>
  );
}
