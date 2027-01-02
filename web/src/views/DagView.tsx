import { createEffect, createMemo, createSignal, createStore, createUniqueId, For, Show } from "solid-js";
import {
  type DagNode,
  type ProjectDag,
  sendWorkItemCommand,
  type WorkItemStatus,
} from "../api";
import {
  BANNER_TONE_CLASSES,
  formatStatusLabel,
  PILL_NEUTRAL,
  StatusBadge,
} from "../components/StatusBadge";
import { Button } from "../components/ui/Button";
import { cx } from "../components/ui/classes";
import { Field, FieldLabel } from "../components/ui/Field";
import { AlertCircle, Plus, Trash2 } from "../components/ui/icons";
import { PaginationBar } from "../components/ui/PaginationBar";
import { SegmentedControl, type SegmentedOption } from "../components/ui/SegmentedControl";
import { Select } from "../components/ui/Select";
import { toast } from "../components/ui/Toast";
import {
  DEFAULT_TABLE_PAGE_SIZE,
  formatPaginationRange,
  type PageSize,
  paginateItems,
} from "../lib/pagination";

interface DagViewProps {
  dag: ProjectDag;
  canWriteTasks?: boolean;
  onSelectWorkItem: (id: string) => void;
  onMutated: (message: string) => Promise<void> | void;
}

interface PositionedNode {
  node: DagNode;
  layer: number;
  x: number;
  y: number;
  unlocks: number;
  isCritical: boolean;
}

const NODE_WIDTH = 210;
const NODE_HEIGHT = 82;
const LAYER_GAP_X = 270;
const ROW_GAP_Y = 112;
const PAD_X = 28;
const PAD_Y = 28;

function getSvgStatusPalette(status: WorkItemStatus): {
  fill: string;
  stroke: string;
  badgeFill: string;
  badgeText: string;
} {
  switch (status) {
    case "done":
      return {
        fill: "var(--status-done-bg)",
        stroke: "var(--status-done-fg)",
        badgeFill: "var(--status-done-fg)",
        badgeText: "var(--accent-contrast)",
      };
    case "ready":
      return {
        fill: "var(--status-ready-bg)",
        stroke: "var(--status-ready-fg)",
        badgeFill: "var(--status-ready-fg)",
        badgeText: "var(--accent-contrast)",
      };
    case "leased":
    case "in_progress":
      return {
        fill: "var(--status-active-bg)",
        stroke: "var(--status-active-fg)",
        badgeFill: "var(--status-active-fg)",
        badgeText: "var(--accent-contrast)",
      };
    case "in_review":
    case "awaiting_external":
      return {
        fill: "var(--status-review-bg)",
        stroke: "var(--status-review-fg)",
        badgeFill: "var(--status-review-fg)",
        badgeText: "var(--accent-contrast)",
      };
    case "awaiting_human_approval":
    case "awaiting_spec_approval":
    case "changes_requested":
      return {
        fill: "var(--status-approval-bg)",
        stroke: "var(--status-approval-fg)",
        badgeFill: "var(--status-approval-fg)",
        badgeText: "var(--accent-contrast)",
      };
    case "quarantined":
      return {
        fill: "var(--status-quarantine-bg)",
        stroke: "var(--status-quarantine-fg)",
        badgeFill: "var(--status-quarantine-fg)",
        badgeText: "var(--accent-contrast)",
      };
    case "blocked":
    case "backlog":
    case "specifying":
    case "canceled":
      return {
        fill: "var(--status-muted-bg)",
        stroke: "var(--border-strong)",
        badgeFill: "var(--status-muted-fg)",
        badgeText: "var(--accent-contrast)",
      };
  }
}

function truncateText(text: string, maxLen: number): string {
  if (text.length <= maxLen) {
    return text;
  }
  return `${text.slice(0, maxLen - 1)}…`;
}

interface EdgeFormState {
  blockerId: string;
  blockedId: string;
  busy: boolean;
  error: string | null;
}

type DagFitMode = "fit" | "actual";

const DAG_ZOOM_OPTIONS: readonly SegmentedOption<DagFitMode>[] = [
  { value: "fit", label: "Fit" },
  { value: "actual", label: "100%" },
];

export function DagView(props: DagViewProps) {
  const canWriteTasks = () => props.canWriteTasks !== false;
  const tableCaptionId = createUniqueId();
  const graphTitleId = createUniqueId();
  const graphDescId = createUniqueId();
  const arrowMarkerId = `dag-arrow-${createUniqueId()}`;
  const criticalArrowMarkerId = `dag-arrow-critical-${createUniqueId()}`;
  const [fitMode, setFitMode] = createSignal<DagFitMode>(
    typeof window !== "undefined" && window.innerWidth < 640 ? "fit" : "actual"
  );

  const [edgeForm, setEdgeForm] = createStore<EdgeFormState>({
    blockerId: "",
    blockedId: "",
    busy: false,
    error: null,
  });
  const [tablePage, setTablePage] = createSignal(1);
  const [tablePageSize, setTablePageSize] = createSignal<PageSize>(DEFAULT_TABLE_PAGE_SIZE);

  const criticalSet = createMemo(() => new Set(props.dag.metrics.criticalPathIds));

  const criticalEdgeSet = createMemo(() => {
    const set = new Set<string>();
    const ids = props.dag.metrics.criticalPathIds;
    for (let i = 0; i < ids.length - 1; i += 1) {
      const from = ids[i];
      const to = ids[i + 1];
      if (from && to) {
        set.add(`${from}->${to}`);
      }
    }
    return set;
  });

  const layout = createMemo(() => {
    const byLayer = new Map<number, DagNode[]>();
    let maxLayer = 0;

    for (const node of props.dag.nodes) {
      const layer = props.dag.metrics.layers[node.id] ?? 0;
      maxLayer = Math.max(maxLayer, layer);
      const list = byLayer.get(layer);
      if (list) {
        list.push(node);
      } else {
        byLayer.set(layer, [node]);
      }
    }

    const positioned: PositionedNode[] = [];
    const posMap = new Map<string, PositionedNode>();
    let maxRows = 1;

    for (let layer = 0; layer <= maxLayer; layer += 1) {
      const nodesInLayer = [...(byLayer.get(layer) ?? [])].sort((a, b) =>
        a.itemKey.localeCompare(b.itemKey)
      );
      maxRows = Math.max(maxRows, nodesInLayer.length);

      nodesInLayer.forEach((node, rowIdx) => {
        const entry: PositionedNode = {
          node,
          layer,
          x: PAD_X + layer * LAYER_GAP_X,
          y: PAD_Y + rowIdx * ROW_GAP_Y,
          unlocks: props.dag.metrics.unlockImpact[node.id] ?? 0,
          isCritical: criticalSet().has(node.id),
        };
        positioned.push(entry);
        posMap.set(node.id, entry);
      });
    }

    const width = Math.max(
      640,
      PAD_X * 2 + (maxLayer + 1) * LAYER_GAP_X - (LAYER_GAP_X - NODE_WIDTH)
    );
    const height = Math.max(240, PAD_Y * 2 + maxRows * ROW_GAP_Y - (ROW_GAP_Y - NODE_HEIGHT));

    return { positioned, posMap, width, height, maxLayer };
  });

  const nodeById = createMemo(() => new Map(props.dag.nodes.map((node) => [node.id, node])));

  const blockersByNode = createMemo(() => {
    const map = new Map<string, DagNode[]>();
    for (const edge of props.dag.edges) {
      const blocker = nodeById().get(edge.blockerId);
      if (!blocker) {
        continue;
      }
      const list = map.get(edge.blockedId);
      if (list) {
        list.push(blocker);
      } else {
        map.set(edge.blockedId, [blocker]);
      }
    }
    return map;
  });

  const sortedNodes = createMemo(() =>
    [...props.dag.nodes].sort((a, b) => {
      const layerDiff =
        (props.dag.metrics.layers[a.id] ?? 0) - (props.dag.metrics.layers[b.id] ?? 0);
      if (layerDiff !== 0) {
        return layerDiff;
      }
      return a.itemKey.localeCompare(b.itemKey);
    })
  );

  const tableSlice = createMemo(() => paginateItems(sortedNodes(), tablePage(), tablePageSize()));

  createEffect(
    () => {
      const totalPages = tableSlice().totalPages;
      return tablePage() > totalPages ? totalPages : null;
    },
    (clampedPage) => {
      if (clampedPage !== null) {
        setTablePage(clampedPage);
      }
    }
  );

  createEffect(
    () => props.dag.projectId,
    () => {
      setTablePage(1);
    }
  );

  const nodeOptions = createMemo(() =>
    sortedNodes().map((node) => ({
      value: node.id,
      label: `${node.itemKey} — ${truncateText(node.title, 40)}`,
    }))
  );

  const handleNodeKeyDown = (event: KeyboardEvent, nodeId: string) => {
    if (event.key === "Enter") {
      event.preventDefault();
      props.onSelectWorkItem(nodeId);
    } else if (event.key === " ") {
      event.preventDefault();
    }
  };

  const handleNodeKeyUp = (event: KeyboardEvent, nodeId: string) => {
    if (event.key === " ") {
      event.preventDefault();
      props.onSelectWorkItem(nodeId);
    }
  };

  const handleAddEdge = async (event: SubmitEvent) => {
    event.preventDefault();
    if (!canWriteTasks()) {
      return;
    }
    const curBlocker = edgeForm.blockerId;
    const curBlocked = edgeForm.blockedId;
    if (!curBlocker || !curBlocked) {
      const message = "Select both a blocker item and a blocked item.";
      setEdgeForm((draft) => {
        draft.error = message;
      });
      toast.error("Cannot add dependency", { description: message });
      return;
    }
    setEdgeForm((draft) => {
      draft.busy = true;
      draft.error = null;
    });
    try {
      await sendWorkItemCommand(curBlocked, {
        type: "add_dependency",
        blockerId: curBlocker,
      });
      const blockerKey = nodeById().get(curBlocker)?.itemKey ?? curBlocker;
      const blockedKey = nodeById().get(curBlocked)?.itemKey ?? curBlocked;
      setEdgeForm((draft) => {
        draft.blockerId = "";
        draft.blockedId = "";
      });
      await props.onMutated(`Added dependency ${blockerKey} -> ${blockedKey}`);
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : "Failed to add dependency";
      setEdgeForm((draft) => {
        draft.error = message;
      });
      toast.error("Failed to add dependency", { description: message });
    } finally {
      setEdgeForm((draft) => {
        draft.busy = false;
      });
    }
  };

  const handleRemoveEdge = async (targetBlockedId: string, targetBlockerId: string) => {
    if (!canWriteTasks()) {
      return;
    }
    setEdgeForm((draft) => {
      draft.busy = true;
      draft.error = null;
    });
    try {
      await sendWorkItemCommand(targetBlockedId, {
        type: "remove_dependency",
        blockerId: targetBlockerId,
      });
      const blockerKey = nodeById().get(targetBlockerId)?.itemKey ?? targetBlockerId;
      const blockedKey = nodeById().get(targetBlockedId)?.itemKey ?? targetBlockedId;
      await props.onMutated(`Removed dependency ${blockerKey} -> ${blockedKey}`);
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : "Failed to remove dependency";
      setEdgeForm((draft) => {
        draft.error = message;
      });
      toast.error("Failed to remove dependency", { description: message });
    } finally {
      setEdgeForm((draft) => {
        draft.busy = false;
      });
    }
  };

  const criticalKeys = createMemo(() =>
    props.dag.metrics.criticalPathIds
      .map((id) => nodeById().get(id)?.itemKey)
      .filter((key): key is string => key !== undefined)
  );

  return (
    <section aria-labelledby="dag-heading" class="flex flex-col gap-4">
      <div class="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 id="dag-heading" class="m-0 text-xl font-semibold tracking-tight text-text-primary">
            Dependency DAG
          </h1>
          <p class="mt-0.5 mb-0 text-xs text-text-secondary">
            <span class="tabular-nums">{props.dag.nodes.length}</span> items ·{" "}
            <span class="tabular-nums">{props.dag.edges.length}</span> edges · Critical path:{" "}
            <span class="font-mono text-text-primary">
              {criticalKeys().length > 0 ? criticalKeys().join(" -> ") : "None"}
            </span>
          </p>
        </div>
        <SegmentedControl
          ariaLabel="DAG zoom"
          value={fitMode()}
          onValueChange={setFitMode}
          options={DAG_ZOOM_OPTIONS}
        />
      </div>

      <section
        tabindex={0}
        aria-label="Project dependency graph"
        class="overflow-x-auto rounded-xl border border-border-subtle bg-surface p-3 shadow-2xs"
      >
        {/* biome-ignore lint/a11y/useSemanticElements: SVG graph requires role="group" to expose interactive node buttons */}
        <svg
          class={cx(
            "block font-sans",
            fitMode() === "fit" ? "h-auto w-full max-w-full" : "max-w-none"
          )}
          role="group"
          aria-labelledby={graphTitleId}
          aria-describedby={graphDescId}
          width={layout().width}
          height={layout().height}
          viewBox={`0 0 ${layout().width} ${layout().height}`}
        >
          <title id={graphTitleId}>Project dependency graph</title>
          <desc id={graphDescId}>
            Layered topological directed acyclic graph showing {props.dag.nodes.length} work items,
            {props.dag.edges.length} blocking edges, status colors, unlock impact, and critical path{" "}
            {criticalKeys().join(" to ")}.
          </desc>

          <defs>
            <marker
              id={arrowMarkerId}
              viewBox="0 0 10 10"
              refX="9"
              refY="5"
              markerWidth="7"
              markerHeight="7"
              orient="auto-start-reverse"
            >
              <path d="M 0 1 L 10 5 L 0 9 z" fill="var(--border-strong)" />
            </marker>
            <marker
              id={criticalArrowMarkerId}
              viewBox="0 0 10 10"
              refX="9"
              refY="5"
              markerWidth="8"
              markerHeight="8"
              orient="auto-start-reverse"
            >
              <path d="M 0 1 L 10 5 L 0 9 z" fill="var(--accent)" />
            </marker>
          </defs>

          <For each={props.dag.edges}>
            {(edge) => {
              const coords = createMemo(() => {
                const from = layout().posMap.get(edge.blockerId);
                const to = layout().posMap.get(edge.blockedId);
                if (!from || !to) return null;
                const x1 = from.x + NODE_WIDTH;
                const y1 = from.y + NODE_HEIGHT / 2;
                const x2 = to.x - 4;
                const y2 = to.y + NODE_HEIGHT / 2;
                const cx1 = x1 + (x2 - x1) * 0.45;
                const cx2 = x2 - (x2 - x1) * 0.45;
                const isCriticalEdge = criticalEdgeSet().has(
                  `${edge.blockerId}->${edge.blockedId}`
                );
                return { x1, y1, x2, y2, cx1, cx2, isCriticalEdge };
              });
              return (
                <Show when={coords()}>
                  {(c) => (
                    <path
                      d={`M ${c().x1} ${c().y1} C ${c().cx1} ${c().y1}, ${c().cx2} ${c().y2}, ${c().x2} ${c().y2}`}
                      fill="none"
                      stroke={c().isCriticalEdge ? "var(--accent)" : "var(--border-strong)"}
                      stroke-width={c().isCriticalEdge ? 2.75 : 1.75}
                      marker-end={
                        c().isCriticalEdge
                          ? `url(#${criticalArrowMarkerId})`
                          : `url(#${arrowMarkerId})`
                      }
                    />
                  )}
                </Show>
              );
            }}
          </For>

          <For each={layout().positioned}>
            {(entry) => {
              const palette = getSvgStatusPalette(entry.node.status);
              const statusText = formatStatusLabel(entry.node.status);
              return (
                /* biome-ignore lint/a11y/useSemanticElements: SVG node group requires role="button" */
                <g
                  class="dag-node cursor-pointer focus:outline-none [&:hover_.dag-node-box]:stroke-accent [&:focus-visible_.dag-node-focus-halo]:opacity-100 [&:focus-visible_.dag-node-focus-ring]:opacity-100"
                  role="button"
                  tabindex={0}
                  aria-label={`${entry.node.itemKey}: ${entry.node.title}, ${statusText}, unlocks ${entry.unlocks} items`}
                  onClick={() => props.onSelectWorkItem(entry.node.id)}
                  onKeyDown={(e) => handleNodeKeyDown(e, entry.node.id)}
                  onKeyUp={(e) => handleNodeKeyUp(e, entry.node.id)}
                >
                  {/* biome-ignore lint/a11y/noAriaHiddenOnFocusable: decorative non-interactive SVG focus halo */}
                  <rect
                    class="dag-node-focus-halo pointer-events-none opacity-0"
                    x={entry.x - 5}
                    y={entry.y - 5}
                    width={NODE_WIDTH + 10}
                    height={NODE_HEIGHT + 10}
                    rx={12}
                    fill="none"
                    stroke="var(--bg-surface)"
                    stroke-width={6}
                    aria-hidden="true"
                  />
                  {/* biome-ignore lint/a11y/noAriaHiddenOnFocusable: decorative non-interactive SVG focus ring */}
                  <rect
                    class="dag-node-focus-ring pointer-events-none opacity-0 forced-colors:stroke-[Highlight]"
                    x={entry.x - 5}
                    y={entry.y - 5}
                    width={NODE_WIDTH + 10}
                    height={NODE_HEIGHT + 10}
                    rx={12}
                    fill="none"
                    stroke="var(--text-primary)"
                    stroke-width={2.5}
                    aria-hidden="true"
                  />
                  <rect
                    class="dag-node-box"
                    x={entry.x}
                    y={entry.y}
                    width={NODE_WIDTH}
                    height={NODE_HEIGHT}
                    rx={8}
                    fill="var(--bg-surface)"
                    stroke={entry.isCritical ? "var(--accent)" : palette.stroke}
                    stroke-width={entry.isCritical ? 2.5 : 1.5}
                  />
                  <rect
                    x={entry.x}
                    y={entry.y}
                    width={6}
                    height={NODE_HEIGHT}
                    rx={3}
                    fill={palette.stroke}
                  />
                  <text
                    x={entry.x + 14}
                    y={entry.y + 21}
                    font-size="12"
                    font-weight="700"
                    font-family="var(--font-mono)"
                    fill="var(--text-primary)"
                  >
                    {entry.node.itemKey}
                  </text>
                  <rect
                    x={entry.x + NODE_WIDTH - 82}
                    y={entry.y + 8}
                    width={72}
                    height={18}
                    rx={4}
                    fill={palette.fill}
                  />
                  <text
                    x={entry.x + NODE_WIDTH - 46}
                    y={entry.y + 20}
                    font-size="10"
                    font-weight="700"
                    text-anchor="middle"
                    fill={palette.badgeFill}
                  >
                    Unlocks {entry.unlocks}
                  </text>
                  <text
                    x={entry.x + 14}
                    y={entry.y + 44}
                    font-size="12"
                    font-weight="600"
                    fill="var(--text-primary)"
                  >
                    {truncateText(entry.node.title, 25)}
                  </text>
                  <text
                    x={entry.x + 14}
                    y={entry.y + 66}
                    font-size="11"
                    font-weight="600"
                    fill={palette.badgeFill}
                  >
                    {statusText}
                    {entry.isCritical ? " · Critical Path" : ""}
                  </text>
                </g>
              );
            }}
          </For>
        </svg>
      </section>

      <div class="flex flex-col gap-3 rounded-xl border border-border-subtle bg-surface p-4">
        <h2 class="m-0 text-sm font-semibold text-text-primary">Manage Dependencies</h2>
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
              Read-only mode: your actor lacks <code class="font-mono">tasks:write</code> scope.
              Dependency edges cannot be modified.
            </span>
          </div>
        </Show>
        <Show when={edgeForm.error}>
          {(err) => (
            <div
              class={cx(
                "flex items-center gap-2 rounded-lg border px-3 py-2 text-sm font-medium",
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
        <form
          class="grid grid-cols-1 items-end gap-3 sm:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_auto]"
          onSubmit={handleAddEdge}
        >
          <Field>
            <FieldLabel>Blocker (must finish first)</FieldLabel>
            <Select
              value={edgeForm.blockerId || null}
              disabled={!canWriteTasks()}
              onValueChange={(val) =>
                setEdgeForm((draft) => {
                  draft.blockerId = val;
                })
              }
              options={nodeOptions()}
              placeholder="Select blocker…"
            />
          </Field>
          <Field>
            <FieldLabel>Blocked Item</FieldLabel>
            <Select
              value={edgeForm.blockedId || null}
              disabled={!canWriteTasks()}
              onValueChange={(val) =>
                setEdgeForm((draft) => {
                  draft.blockedId = val;
                })
              }
              options={nodeOptions()}
              placeholder="Select blocked item…"
            />
          </Field>
          <Button type="submit" variant="primary" disabled={!canWriteTasks() || edgeForm.busy}>
            <Plus class="size-4 shrink-0" aria-hidden="true" />
            <span>Add Dependency</span>
          </Button>
        </form>
      </div>

      <section
        tabindex={0}
        aria-labelledby={tableCaptionId}
        class="responsive-table-wrap overflow-x-auto rounded-xl border border-border-subtle bg-surface"
      >
        <table data-responsive-table="true" class="w-full border-collapse text-left text-sm">
          <caption
            id={tableCaptionId}
            class="border-b border-border-subtle bg-surface-muted/40 px-4 py-2.5 text-left text-xs font-semibold text-text-secondary"
          >
            Topological dependency table (
            {sortedNodes().length === 0 ? "0 items" : `${formatPaginationRange(tableSlice())} items`}
            )
          </caption>
          <thead>
            <tr class="border-b border-border-subtle bg-surface-muted/60 text-xs font-semibold text-text-secondary">
              <th scope="col" class="px-3.5 py-2.5">
                Item
              </th>
              <th scope="col" class="px-3.5 py-2.5">
                Layer
              </th>
              <th scope="col" class="px-3.5 py-2.5">
                Status
              </th>
              <th scope="col" class="px-3.5 py-2.5">
                Critical Path
              </th>
              <th scope="col" class="px-3.5 py-2.5">
                Unlocks
              </th>
              <th scope="col" class="px-3.5 py-2.5">
                Blockers
              </th>
            </tr>
          </thead>
          <tbody class="divide-y divide-border-subtle">
            <For each={tableSlice().items}>
              {(node) => {
                const blockers = () => blockersByNode().get(node.id) ?? [];
                const layer = () => props.dag.metrics.layers[node.id] ?? 0;
                const unlocks = () => props.dag.metrics.unlockImpact[node.id] ?? 0;
                const isCritical = () => criticalSet().has(node.id);
                return (
                  <tr class="transition-colors hover:bg-surface-muted/40">
                    <th scope="row" class="px-3.5 py-2.5 font-normal">
                      <button
                        type="button"
                        class="cursor-pointer border-0 bg-transparent p-0 text-left text-sm font-medium text-text-primary hover:text-accent hover:underline"
                        onClick={() => props.onSelectWorkItem(node.id)}
                      >
                        <span class="font-mono text-xs text-text-secondary">{node.itemKey}</span> —{" "}
                        {node.title}
                      </button>
                    </th>
                    <td data-label="Layer" class="px-3.5 py-2.5 font-mono text-xs tabular-nums text-text-secondary">
                      L{layer()}
                    </td>
                    <td data-label="Status" class="px-3.5 py-2.5 whitespace-nowrap">
                      <StatusBadge status={node.status} />
                    </td>
                    <td data-label="Critical Path" class="px-3.5 py-2.5 text-xs">
                      <Show when={isCritical()} fallback={<span class="text-text-muted">No</span>}>
                        <span class="font-semibold text-accent">Yes</span>
                      </Show>
                    </td>
                    <td data-label="Unlocks" class="px-3.5 py-2.5 font-mono text-xs tabular-nums text-text-primary">
                      {unlocks()}
                    </td>
                    <td data-label="Blockers" data-stack="true" class="px-3.5 py-2.5">
                      <Show
                        when={blockers().length > 0}
                        fallback={<span class="text-xs text-text-muted">None</span>}
                      >
                        <ul class="m-0 flex list-none flex-wrap gap-1.5 p-0">
                          <For each={blockers()}>
                            {(blocker) => (
                              <li class="flex items-center gap-1.5">
                                <span class={cx(PILL_NEUTRAL, "font-mono")}>{blocker.itemKey}</span>
                                <Show when={canWriteTasks()}>
                                  <Button
                                    size="sm"
                                    variant="ghost"
                                    disabled={edgeForm.busy}
                                    aria-label={`Remove blocker ${blocker.itemKey} from ${node.itemKey}`}
                                    onClick={() => handleRemoveEdge(node.id, blocker.id)}
                                  >
                                    <Trash2 class="size-3" aria-hidden="true" />
                                    <span>Remove</span>
                                  </Button>
                                </Show>
                              </li>
                            )}
                          </For>
                        </ul>
                      </Show>
                    </td>
                  </tr>
                );
              }}
            </For>
          </tbody>
        </table>
      </section>
      <PaginationBar
        ariaLabel="Dependency table pagination"
        page={tableSlice().page}
        pageSize={tablePageSize()}
        totalItems={sortedNodes().length}
        defaultPageSize={DEFAULT_TABLE_PAGE_SIZE}
        showPageSizeSelect={true}
        onPageChange={(next) => setTablePage(next)}
        onPageSizeChange={(next) => {
          setTablePageSize(next);
          setTablePage(1);
        }}
      />
    </section>
  );
}
