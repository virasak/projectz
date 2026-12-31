import {
  createEffect,
  createMemo,
  createSignal,
  createUniqueId,
  For,
  Show,
  untrack,
} from "solid-js";
import {
  ALL_STATECHART_EVENT_FAMILIES,
  buildWorkItemStatechartGraph,
  getWorkItemStatusNodeId,
  STATECHART_EVENT_FAMILY_META,
  type StatechartEdge,
  type StatechartEventFamily,
  type StatechartGraph,
  type StatechartNode,
} from "../../../src/domain/statechart-graph";
import type { WorkItemStateTone } from "../../../src/domain/state-machine";
import type { WorkItemStatus } from "../../../src/domain/types";
import { PILL_BASE, PILL_LANE, PILL_NEUTRAL, StatusBadge } from "../components/StatusBadge";
import {
  buildEdgePath,
  bundleStatechartEdges,
  computeStatechartLayout,
  type StatechartEdgeBundle,
  type StatechartRect,
} from "../components/statechart/layout";
import { StatechartDetailPanel } from "../components/statechart/StatechartDetailPanel";
import { cx } from "../components/ui/classes";
import { ArrowLeft } from "../components/ui/icons";
import { SegmentedControl, type SegmentedOption } from "../components/ui/SegmentedControl";
import { isPlainLeftClick } from "../router";

export interface StatechartViewProps {
  initialStatus?: WorkItemStatus | null;
  backHref?: string;
  backLabel?: string;
  onNavigateBack?: () => void;
  onStatusSelect?: (status: WorkItemStatus | null) => void;
}

type ZoomMode = "fit" | "actual";
type DirectoryTab = "states" | "transitions";

const ZOOM_OPTIONS: readonly SegmentedOption<ZoomMode>[] = [
  { value: "fit", label: "Fit" },
  { value: "actual", label: "100%" },
];

const DIRECTORY_OPTIONS: readonly SegmentedOption<DirectoryTab>[] = [
  { value: "states", label: "States" },
  { value: "transitions", label: "Transitions" },
];

interface FamilyStyle {
  stroke: string;
  dash: string | undefined;
  strokeWidth: number;
  markerKey: string;
}

const FAMILY_STYLES: Record<StatechartEventFamily, FamilyStyle> = {
  primary: {
    stroke: "var(--accent)",
    dash: undefined,
    strokeWidth: 1.8,
    markerKey: "primary",
  },
  substate: {
    stroke: "var(--status-active-fg)",
    dash: "6 4",
    strokeWidth: 1.6,
    markerKey: "substate",
  },
  budget_self: {
    stroke: "var(--status-approval-fg)",
    dash: "2.5 3.5",
    strokeWidth: 1.6,
    markerKey: "budget_self",
  },
  admin_status: {
    stroke: "var(--text-muted)",
    dash: "4 4",
    strokeWidth: 1.2,
    markerKey: "admin_status",
  },
  webhook: {
    stroke: "var(--status-review-fg)",
    dash: "8 3 2 3",
    strokeWidth: 1.2,
    markerKey: "webhook",
  },
};

function getToneColors(tone: WorkItemStateTone): {
  bg: string;
  fg: string;
  border: string;
} {
  switch (tone) {
    case "done":
      return {
        bg: "var(--status-done-bg)",
        fg: "var(--status-done-fg)",
        border: "var(--status-done-fg)",
      };
    case "ready":
      return {
        bg: "var(--status-ready-bg)",
        fg: "var(--status-ready-fg)",
        border: "var(--status-ready-fg)",
      };
    case "active":
      return {
        bg: "var(--status-active-bg)",
        fg: "var(--status-active-fg)",
        border: "var(--status-active-fg)",
      };
    case "review":
      return {
        bg: "var(--status-review-bg)",
        fg: "var(--status-review-fg)",
        border: "var(--status-review-fg)",
      };
    case "approval":
      return {
        bg: "var(--status-approval-bg)",
        fg: "var(--status-approval-fg)",
        border: "var(--status-approval-fg)",
      };
    case "danger":
      return {
        bg: "var(--status-quarantine-bg)",
        fg: "var(--status-quarantine-fg)",
        border: "var(--status-quarantine-fg)",
      };
    case "neutral":
      return {
        bg: "var(--status-muted-bg)",
        fg: "var(--status-muted-fg)",
        border: "var(--border-strong)",
      };
  }
}

function createInitialFamilyVisibility(): Record<StatechartEventFamily, boolean> {
  return {
    primary: STATECHART_EVENT_FAMILY_META.primary.defaultVisible,
    substate: STATECHART_EVENT_FAMILY_META.substate.defaultVisible,
    budget_self: STATECHART_EVENT_FAMILY_META.budget_self.defaultVisible,
    admin_status: STATECHART_EVENT_FAMILY_META.admin_status.defaultVisible,
    webhook: STATECHART_EVENT_FAMILY_META.webhook.defaultVisible,
  };
}

let cachedGraph: StatechartGraph | null = null;
function getStatechartGraph(): StatechartGraph {
  if (!cachedGraph) {
    cachedGraph = buildWorkItemStatechartGraph();
  }
  return cachedGraph;
}

function truncateLabel(text: string, maxLen: number): string {
  return text.length <= maxLen ? text : `${text.slice(0, maxLen - 1)}…`;
}

function getInitialMarkerCoords(
  node: StatechartNode,
  rect: StatechartRect
): { cx: number; cy: number; x2: number; y2: number } {
  if (node.id === "workItem.running") {
    return {
      cx: rect.x + 20,
      cy: rect.y - 12,
      x2: rect.x + 20,
      y2: rect.y - 1,
    };
  }
  if (node.id === "workItem.running.budgetHealth.within_budget") {
    return {
      cx: rect.x + rect.width / 2,
      cy: rect.y - 16,
      x2: rect.x + rect.width / 2,
      y2: rect.y - 2,
    };
  }
  return {
    cx: rect.x - 16,
    cy: rect.y + rect.height / 2,
    x2: rect.x - 2,
    y2: rect.y + rect.height / 2,
  };
}

export function StatechartView(props: StatechartViewProps) {
  const graph = getStatechartGraph();
  const layout = computeStatechartLayout(graph);

  const svgTitleId = createUniqueId();
  const svgDescId = createUniqueId();
  const markerPrefix = `sc-arrow-${createUniqueId()}`;

  const initialNodeId = untrack(() =>
    props.initialStatus ? getWorkItemStatusNodeId(graph, props.initialStatus) : null
  );

  const [zoomMode, setZoomMode] = createSignal<ZoomMode>("fit");
  const [directoryTab, setDirectoryTab] = createSignal<DirectoryTab>("states");
  const [familyVisibility, setFamilyVisibility] = createSignal<
    Record<StatechartEventFamily, boolean>
  >(createInitialFamilyVisibility());
  const [selectedNodeId, setSelectedNodeId] = createSignal<string | null>(initialNodeId);
  const [selectedBundleKey, setSelectedBundleKey] = createSignal<string | null>(null);

  createEffect(
    () => props.initialStatus,
    (status) => {
      if (!status) {
        return;
      }
      const nodeId = getWorkItemStatusNodeId(graph, status);
      if (nodeId) {
        setSelectedBundleKey(null);
        setSelectedNodeId(nodeId);
      }
    }
  );

  const edgeCountsByFamily = createMemo(() => {
    const counts: Record<StatechartEventFamily, number> = {
      primary: 0,
      substate: 0,
      budget_self: 0,
      admin_status: 0,
      webhook: 0,
    };
    for (const edge of graph.edges) {
      counts[edge.family] += 1;
    }
    return counts;
  });

  const visibleEdges = createMemo<StatechartEdge[]>(() => {
    const vis = familyVisibility();
    return graph.edges.filter((edge) => vis[edge.family]);
  });

  const edgeBundles = createMemo<StatechartEdgeBundle[]>(() =>
    bundleStatechartEdges(visibleEdges())
  );

  const bundleKeySet = createMemo(() => new Set(edgeBundles().map((b) => b.key)));

  const positionedBundles = createMemo(() => {
    const bundles = edgeBundles();
    const keySet = bundleKeySet();
    const selfLoopCount = bundles.filter((b) => b.isSelfLoop).length;
    let selfLoopSeen = 0;

    return bundles.map((bundle) => {
      const sourceRect = layout.nodeRects[bundle.sourceId];
      const targetRect = layout.nodeRects[bundle.targetId];
      if (!sourceRect || !targetRect) {
        return { bundle, path: { d: "", labelX: 0, labelY: 0 } };
      }
      const hasReverse =
        !bundle.isSelfLoop && keySet.has(`${bundle.targetId}->${bundle.sourceId}`);
      const pairIndex = bundle.isSelfLoop ? selfLoopSeen++ : 0;
      const pairCount = bundle.isSelfLoop ? Math.max(1, selfLoopCount) : 1;
      return {
        bundle,
        path: buildEdgePath(
          sourceRect,
          targetRect,
          bundle.sourceId,
          bundle.targetId,
          pairIndex,
          pairCount,
          hasReverse
        ),
      };
    });
  });

  const selectedBundle = createMemo<StatechartEdgeBundle | null>(() => {
    const key = selectedBundleKey();
    if (!key) {
      return null;
    }
    return edgeBundles().find((b) => b.key === key) ?? null;
  });

  const containerNodes = createMemo(() =>
    graph.nodes
      .filter((node) => node.type === "compound" || node.type === "parallel")
      .sort((a, b) => a.depth - b.depth)
  );

  const leafNodes = createMemo(() =>
    graph.nodes.filter((node) => node.type === "atomic" || node.type === "final")
  );

  const hasSelection = createMemo(() => selectedNodeId() !== null || selectedBundle() !== null);

  const isBundleConnected = (bundle: StatechartEdgeBundle): boolean => {
    const activeNode = selectedNodeId();
    const activeBundle = selectedBundle();
    if (activeBundle) {
      return bundle.key === activeBundle.key;
    }
    if (activeNode) {
      return bundle.sourceId === activeNode || bundle.targetId === activeNode;
    }
    return false;
  };

  const relatedNodeIds = createMemo<Set<string>>(() => {
    const set = new Set<string>();
    const activeNode = selectedNodeId();
    const activeBundle = selectedBundle();
    if (activeBundle) {
      set.add(activeBundle.sourceId);
      set.add(activeBundle.targetId);
      return set;
    }
    if (activeNode) {
      set.add(activeNode);
      for (const edge of visibleEdges()) {
        if (edge.sourceId === activeNode || edge.targetId === activeNode) {
          set.add(edge.sourceId);
          set.add(edge.targetId);
        }
      }
    }
    return set;
  });

  const selectNode = (nodeId: string) => {
    setSelectedBundleKey(null);
    setSelectedNodeId(nodeId);
    const node = graph.nodesById[nodeId];
    if (node) {
      props.onStatusSelect?.(node.domainStatus);
    }
  };

  const selectEdgeBundle = (sourceId: string, targetId: string) => {
    const key = `${sourceId}->${targetId}`;
    setSelectedNodeId(null);
    setSelectedBundleKey(key);
    props.onStatusSelect?.(null);
  };

  const clearSelection = () => {
    setSelectedNodeId(null);
    setSelectedBundleKey(null);
    props.onStatusSelect?.(null);
  };

  const toggleFamily = (family: StatechartEventFamily) => {
    setFamilyVisibility((prev) => {
      const next = { ...prev, [family]: !prev[family] };
      return next;
    });
  };

  const handleSvgActivateKeyDown = (event: KeyboardEvent, onActivate: () => void) => {
    if (event.key === "Enter") {
      event.preventDefault();
      onActivate();
    } else if (event.key === " ") {
      event.preventDefault();
    }
  };

  const handleSvgActivateKeyUp = (event: KeyboardEvent, onActivate: () => void) => {
    if (event.key === " ") {
      event.preventDefault();
      onActivate();
    }
  };

  const renderNodeSvg = (node: StatechartNode) => {
    const rect = layout.nodeRects[node.id];
    if (!rect) {
      return null;
    }
    const isContainer = node.type === "compound" || node.type === "parallel";
    const isFinal = node.type === "final";
    const palette = getToneColors(node.tone);
    const isSelected = () => selectedNodeId() === node.id;
    const isRelated = () => !hasSelection() || relatedNodeIds().has(node.id);
    const headerFill =
      node.id === "workItem"
        ? "var(--bg-canvas)"
        : node.type === "parallel"
          ? "color-mix(in srgb, var(--bg-surface-muted) 55%, var(--bg-surface))"
          : node.region === "budgetHealth"
            ? "color-mix(in srgb, var(--bg-surface-muted) 40%, var(--bg-surface))"
            : "var(--bg-surface)";
    const visibleTags = node.tags.slice(0, isContainer ? 2 : 1);
    const ariaLabel = `${node.label} (${node.type}${node.isPseudo ? ", pseudo" : ""}${node.isInitial ? ", initial" : ""}) — ${node.id}`;

    return (
      /* biome-ignore lint/a11y/useSemanticElements: SVG node group requires role="button" */
      <g
        class="sc-node cursor-pointer focus:outline-none [&:focus-visible_.sc-focus-ring]:opacity-100 [&:hover_.sc-box]:stroke-accent"
        role="button"
        tabindex={0}
        data-node-id={node.id}
        data-selected={isSelected() ? "true" : "false"}
        aria-pressed={isSelected() ? "true" : "false"}
        aria-label={ariaLabel}
        opacity={!isContainer && !isRelated() ? 0.45 : 1}
        onClick={(event) => {
          event.stopPropagation();
          selectNode(node.id);
        }}
        onKeyDown={(e) => handleSvgActivateKeyDown(e, () => selectNode(node.id))}
        onKeyUp={(e) => handleSvgActivateKeyUp(e, () => selectNode(node.id))}
      >
        {/* biome-ignore lint/a11y/noAriaHiddenOnFocusable: decorative SVG focus ring */}
        <rect
          class="sc-focus-ring pointer-events-none opacity-0 forced-colors:stroke-[Highlight]"
          x={rect.x - 4}
          y={rect.y - 4}
          width={rect.width + 8}
          height={rect.height + 8}
          rx={isContainer ? 14 : node.isPseudo ? 25 : 12}
          fill="none"
          stroke="var(--focus-ring)"
          stroke-width={2.5}
          aria-hidden="true"
        />

        <Show when={isSelected()}>
          <rect
            class="pointer-events-none"
            x={rect.x - 3}
            y={rect.y - 3}
            width={rect.width + 6}
            height={rect.height + 6}
            rx={isContainer ? 13 : node.isPseudo ? 24 : 11}
            fill="none"
            stroke="var(--accent)"
            stroke-width={2.5}
          />
        </Show>

        <rect
          class="sc-box"
          x={rect.x}
          y={rect.y}
          width={rect.width}
          height={rect.height}
          rx={isContainer ? 11 : node.isPseudo ? 21 : 8}
          fill={node.isPseudo ? "var(--text-primary)" : isContainer ? headerFill : palette.bg}
          stroke={
            isSelected()
              ? "var(--accent)"
              : node.isPseudo
                ? "var(--text-primary)"
                : isContainer
                  ? "var(--border-strong)"
                  : palette.border
          }
          stroke-width={isSelected() ? 2.2 : isFinal ? 2 : isContainer ? 1.4 : 1.5}
          stroke-dasharray={node.type === "parallel" ? "7 4" : undefined}
        />

        <Show when={isFinal}>
          <rect
            class="pointer-events-none"
            x={rect.x + 5}
            y={rect.y + 5}
            width={rect.width - 10}
            height={rect.height - 10}
            rx={5}
            fill="none"
            stroke={palette.border}
            stroke-width={1.25}
          />
        </Show>

        <Show when={isContainer}>
          <line
            x1={rect.x}
            y1={rect.y + 34}
            x2={rect.x + rect.width}
            y2={rect.y + 34}
            stroke="var(--border-subtle)"
            stroke-width={1}
          />
          <text
            x={rect.x + 12}
            y={rect.y + 22}
            font-size="12.5"
            font-weight="700"
            fill="var(--text-primary)"
          >
            {node.label}
          </text>
          <text
            x={rect.x + rect.width - 12}
            y={rect.y + 21}
            font-size="10"
            font-weight="600"
            font-family="var(--font-mono)"
            text-anchor="end"
            fill="var(--text-muted)"
          >
            {node.type}
            {visibleTags.length > 0 ? ` · ${visibleTags.join(", ")}` : ""}
          </text>
        </Show>

        <Show when={!isContainer && node.isPseudo}>
          <text
            x={rect.x + rect.width / 2}
            y={rect.y + rect.height / 2 + 4}
            font-size="12"
            font-weight="700"
            text-anchor="middle"
            fill="var(--bg-surface)"
          >
            {node.label}
          </text>
        </Show>

        <Show when={!isContainer && !node.isPseudo}>
          <text
            x={rect.x + rect.width / 2}
            y={rect.y + (visibleTags.length > 0 ? rect.height / 2 - 4 : rect.height / 2 + 4)}
            font-size="12"
            font-weight="700"
            text-anchor="middle"
            fill={palette.fg}
          >
            {truncateLabel(node.label, Math.max(12, Math.floor(rect.width / 8.2)))}
          </text>
          <Show when={visibleTags.length > 0}>
            <text
              x={rect.x + rect.width / 2}
              y={rect.y + rect.height / 2 + 14}
              font-size="9.5"
              font-family="var(--font-mono)"
              text-anchor="middle"
              fill="var(--text-secondary)"
            >
              {truncateLabel(
                isFinal ? `final · ${visibleTags[0]}` : (visibleTags[0] ?? ""),
                Math.max(12, Math.floor(rect.width / 6.5))
              )}
            </text>
          </Show>
        </Show>

        <Show when={node.isInitial}>
          {(() => {
            const m = getInitialMarkerCoords(node, rect);
            return (
              <g class="pointer-events-none">
                <circle cx={m.cx} cy={m.cy} r={4.5} fill="var(--text-primary)" />
                <line
                  x1={m.cx}
                  y1={m.cy}
                  x2={m.x2}
                  y2={m.y2}
                  stroke="var(--text-primary)"
                  stroke-width={1.5}
                />
              </g>
            );
          })()}
        </Show>
      </g>
    );
  };

  return (
    <section aria-labelledby="statechart-heading" class="flex min-w-0 flex-col gap-4">
      <header class="flex flex-wrap items-start justify-between gap-3">
        <div class="flex min-w-0 flex-col gap-1.5">
          <Show when={props.backHref}>
            {(href) => (
              <div>
                <a
                  href={href()}
                  data-touch-target="true"
                  class="inline-flex items-center gap-1.5 rounded-md border border-border-subtle bg-surface px-2.5 py-1 text-xs font-medium text-text-secondary no-underline transition-colors hover:bg-surface-muted hover:text-text-primary focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring"
                  onClick={(event) => {
                    if (!isPlainLeftClick(event) || !props.onNavigateBack) {
                      return;
                    }
                    event.preventDefault();
                    props.onNavigateBack();
                  }}
                >
                  <ArrowLeft class="size-3.5 shrink-0" aria-hidden="true" />
                  <span>{props.backLabel ?? "Back to Workspace"}</span>
                </a>
              </div>
            )}
          </Show>
          <h1
            id="statechart-heading"
            class="m-0 text-xl font-semibold tracking-tight text-text-primary"
          >
            Full Statechart
          </h1>
          <p class="m-0 text-xs text-text-secondary" data-statechart-summary="true">
            <span class="tabular-nums">{graph.summary.nodeCount}</span> nodes ·{" "}
            <span class="tabular-nums">{graph.summary.domainStatusCount}</span> statuses ·{" "}
            <span class="tabular-nums">
              {visibleEdges().length}/{graph.summary.edgeCount}
            </span>{" "}
            edges visible ·{" "}
            <span class="tabular-nums">{graph.summary.unresolvedDiagnostics.length}</span>{" "}
            unresolved
          </p>
        </div>

        <SegmentedControl
          ariaLabel="Statechart zoom"
          value={zoomMode()}
          onValueChange={setZoomMode}
          options={ZOOM_OPTIONS}
        />
      </header>

      <div class="flex flex-col gap-2.5 rounded-xl border border-border-subtle bg-surface p-3">
        <fieldset class="m-0 flex flex-wrap items-center gap-2 border-0 p-0">
          <legend class="sr-only">Event family filters</legend>
          <For each={ALL_STATECHART_EVENT_FAMILIES}>
            {(family) => {
              const meta = STATECHART_EVENT_FAMILY_META[family];
              const pressed = () => familyVisibility()[family];
              return (
                <button
                  type="button"
                  aria-pressed={pressed() ? "true" : "false"}
                  data-family={family}
                  title={meta.description}
                  class={cx(
                    "inline-flex cursor-pointer items-center gap-1.5 rounded-md border px-2.5 py-1 text-xs font-medium transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring",
                    pressed()
                      ? "border-accent bg-accent-soft text-accent"
                      : "border-border-subtle bg-canvas text-text-secondary hover:border-border-strong hover:text-text-primary"
                  )}
                  onClick={() => toggleFamily(family)}
                >
                  <span>{meta.label}</span>
                  <span class="rounded bg-surface px-1 py-0.25 font-mono text-[11px] tabular-nums text-text-muted">
                    {edgeCountsByFamily()[family]}
                  </span>
                </button>
              );
            }}
          </For>
        </fieldset>

        <div class="flex flex-wrap items-center gap-x-4 gap-y-1.5 border-t border-border-subtle pt-2 text-[11px] text-text-muted">
          <span class="inline-flex items-center gap-1.5">
            <span class="inline-block size-2 rounded-full bg-text-primary" aria-hidden="true" />
            Initial marker
          </span>
          <span class="inline-flex items-center gap-1.5">
            <span
              class="inline-block h-2.5 w-4 rounded-xs border border-dashed border-border-strong"
              aria-hidden="true"
            />
            Parallel region
          </span>
          <span class="inline-flex items-center gap-1.5">
            <span
              class="inline-block h-2.5 w-4 rounded-full bg-text-primary"
              aria-hidden="true"
            />
            Pseudo-state
          </span>
          <span class="inline-flex items-center gap-1.5">
            <span
              class="inline-block h-2.5 w-4 rounded-xs border-2 border-double border-status-done-fg"
              aria-hidden="true"
            />
            Final state
          </span>
          <span class="inline-flex items-center gap-1.5">
            <span class="inline-block h-0.5 w-5 bg-accent" aria-hidden="true" />
            Primary
          </span>
          <span class="inline-flex items-center gap-1.5">
            <span
              class="inline-block h-0 w-5 border-t-2 border-dashed border-status-active-fg"
              aria-hidden="true"
            />
            Substate
          </span>
          <span class="inline-flex items-center gap-1.5">
            <span
              class="inline-block h-0 w-5 border-t-2 border-dotted border-status-approval-fg"
              aria-hidden="true"
            />
            Budget / self
          </span>
          <Show when={familyVisibility().admin_status}>
            <span class="inline-flex items-center gap-1.5">
              <span
                class="inline-block h-0 w-5 border-t-2 border-dashed border-text-muted"
                aria-hidden="true"
              />
              Admin
            </span>
          </Show>
          <Show when={familyVisibility().webhook}>
            <span class="inline-flex items-center gap-1.5">
              <span
                class="inline-block h-0 w-5 border-t-2 border-dashed border-status-review-fg"
                aria-hidden="true"
              />
              Webhook
            </span>
          </Show>
        </div>
      </div>

      <div class="grid min-w-0 grid-cols-1 items-start gap-4 xl:grid-cols-[minmax(0,1fr)_380px]">
        <section
          tabindex={0}
          aria-label="Work item statechart diagram"
          class="min-w-0 overflow-x-auto rounded-xl border border-border-subtle bg-surface p-3 shadow-2xs"
        >
          {/* biome-ignore lint/a11y/useSemanticElements: SVG statechart exposes interactive state and transition buttons */}
          <svg
            class={cx(
              "block font-sans",
              zoomMode() === "fit" ? "h-auto w-full max-w-full" : "max-w-none"
            )}
            role="group"
            aria-labelledby={svgTitleId}
            aria-describedby={svgDescId}
            width={layout.width}
            height={layout.height}
            viewBox={`0 0 ${layout.width} ${layout.height}`}
            onClick={(event) => {
              if (event.target === event.currentTarget) {
                clearSelection();
              }
            }}
            onKeyDown={(event) => {
              if (event.key === "Escape") {
                clearSelection();
              }
            }}
          >
            <title id={svgTitleId}>Work item statechart diagram</title>
            <desc id={svgDescId}>
              Hierarchical XState diagram of workItemMachine showing {graph.summary.nodeCount}{" "}
              nodes, orthogonal lifecycle and budgetHealth regions, terminal done and canceled
              states, and {visibleEdges().length} visible transitions out of{" "}
              {graph.summary.edgeCount}.
            </desc>

            <defs>
              <For each={ALL_STATECHART_EVENT_FAMILIES}>
                {(family) => {
                  const style = FAMILY_STYLES[family];
                  return (
                    <marker
                      id={`${markerPrefix}-${style.markerKey}`}
                      viewBox="0 0 10 10"
                      refX="8.5"
                      refY="5"
                      markerWidth="6.5"
                      markerHeight="6.5"
                      orient="auto-start-reverse"
                    >
                      <path d="M 0 1 L 10 5 L 0 9 z" fill={style.stroke} />
                    </marker>
                  );
                }}
              </For>
            </defs>

            <g class="sc-containers">
              <For each={containerNodes()}>{(node) => renderNodeSvg(node)}</For>
              <line
                x1={layout.dividerX}
                y1={layout.dividerY1}
                x2={layout.dividerX}
                y2={layout.dividerY2}
                stroke="var(--border-strong)"
                stroke-width={1.5}
                stroke-dasharray="6 5"
                class="pointer-events-none"
              />
            </g>

            <g class="sc-edges">
              <For each={positionedBundles()}>
                {({ bundle, path }) => {
                  const style = FAMILY_STYLES[bundle.primaryFamily];
                  const connected = () => isBundleConnected(bundle);
                  const opacity = () =>
                    !hasSelection()
                      ? bundle.primaryFamily === "admin_status" ||
                        bundle.primaryFamily === "webhook"
                        ? 0.45
                        : 0.8
                      : connected()
                        ? 1
                        : 0.14;
                  const sourceLabel = graph.nodesById[bundle.sourceId]?.label ?? bundle.sourceId;
                  const targetLabel = graph.nodesById[bundle.targetId]?.label ?? bundle.targetId;
                  return (
                    /* biome-ignore lint/a11y/useSemanticElements: SVG transition bundle hit target */
                    <g
                      role="button"
                      tabindex={0}
                      data-bundle-key={bundle.key}
                      aria-label={`Transition ${sourceLabel} to ${targetLabel}: ${bundle.label}`}
                      aria-pressed={selectedBundleKey() === bundle.key ? "true" : "false"}
                      opacity={opacity()}
                      class="cursor-pointer focus:outline-none [&:focus-visible_.sc-edge-line]:stroke-focus-ring [&:focus-visible_.sc-edge-line]:stroke-[3px] [&:hover_.sc-edge-line]:stroke-[2.8px]"
                      onClick={(event) => {
                        event.stopPropagation();
                        selectEdgeBundle(bundle.sourceId, bundle.targetId);
                      }}
                      onKeyDown={(e) =>
                        handleSvgActivateKeyDown(e, () =>
                          selectEdgeBundle(bundle.sourceId, bundle.targetId)
                        )
                      }
                      onKeyUp={(e) =>
                        handleSvgActivateKeyUp(e, () =>
                          selectEdgeBundle(bundle.sourceId, bundle.targetId)
                        )
                      }
                    >
                      <title>
                        {sourceLabel} → {targetLabel}: {bundle.label}
                      </title>
                      <path d={path.d} fill="none" stroke="transparent" stroke-width={12} />
                      <path
                        class="sc-edge-line"
                        d={path.d}
                        fill="none"
                        stroke={style.stroke}
                        stroke-width={connected() ? style.strokeWidth + 0.9 : style.strokeWidth}
                        stroke-dasharray={style.dash}
                        marker-end={`url(#${markerPrefix}-${style.markerKey})`}
                      />
                    </g>
                  );
                }}
              </For>
            </g>

            <g class="sc-leaf-nodes">
              <For each={leafNodes()}>{(node) => renderNodeSvg(node)}</For>
            </g>

            <Show when={hasSelection()}>
              <g class="sc-edge-labels pointer-events-none">
                <For
                  each={(() => {
                    const placed: Array<{
                      bundle: StatechartEdgeBundle;
                      text: string;
                      x: number;
                      y: number;
                      width: number;
                    }> = [];
                    const pillHeight = 18;
                    const candidates = positionedBundles()
                      .filter(({ bundle }) => isBundleConnected(bundle))
                      .map(({ bundle, path }) => {
                        const text = truncateLabel(bundle.label, 24);
                        const width = Math.max(58, text.length * 6.2 + 12);
                        return { bundle, text, x: path.labelX, y: path.labelY, width };
                      })
                      .sort((a, b) => a.y - b.y || a.x - b.x);
                    for (const item of candidates) {
                      let y = item.y;
                      for (let attempt = 0; attempt < 12; attempt += 1) {
                        const collides = placed.some(
                          (other) =>
                            Math.abs(other.x - item.x) < (other.width + item.width) / 2 + 6 &&
                            Math.abs(other.y - y) < pillHeight + 4
                        );
                        if (!collides) {
                          break;
                        }
                        const direction = attempt % 2 === 0 ? 1 : -1;
                        const step = Math.floor(attempt / 2) + 1;
                        y = Math.max(
                          pillHeight / 2 + 4,
                          Math.min(
                            layout.height - pillHeight / 2 - 4,
                            item.y + direction * step * (pillHeight + 5)
                          )
                        );
                      }
                      placed.push({ ...item, y });
                    }
                    return placed;
                  })()}
                >
                  {(item) => (
                    <g>
                      <rect
                        x={item.x - item.width / 2}
                        y={item.y - 9}
                        width={item.width}
                        height={18}
                        rx={5}
                        fill="var(--bg-surface)"
                        stroke={FAMILY_STYLES[item.bundle.primaryFamily].stroke}
                        stroke-width={1.1}
                      />
                      <text
                        x={item.x}
                        y={item.y + 3.5}
                        font-size="10"
                        font-weight="600"
                        text-anchor="middle"
                        fill="var(--text-primary)"
                      >
                        {item.text}
                      </text>
                    </g>
                  )}
                </For>
              </g>
            </Show>
          </svg>
        </section>

        <StatechartDetailPanel
          graph={graph}
          visibleEdges={visibleEdges()}
          selectedNodeId={selectedNodeId()}
          selectedBundle={selectedBundle()}
          onSelectNode={selectNode}
          onSelectEdgeBundle={selectEdgeBundle}
          onClearSelection={clearSelection}
        />
      </div>

      <section
        aria-labelledby="statechart-directory-heading"
        class="flex min-w-0 flex-col gap-3 rounded-xl border border-border-subtle bg-surface p-4"
      >
        <div class="flex flex-wrap items-center justify-between gap-2">
          <h2 id="statechart-directory-heading" class="m-0 text-sm font-semibold text-text-primary">
            States &amp; Transitions ({graph.nodes.length} states · {visibleEdges().length}{" "}
            transitions)
          </h2>
          <SegmentedControl
            ariaLabel="Directory view"
            value={directoryTab()}
            onValueChange={setDirectoryTab}
            options={DIRECTORY_OPTIONS}
          />
        </div>

        <Show when={directoryTab() === "states"}>
          <div class="responsive-table-wrap overflow-x-auto rounded-lg border border-border-subtle">
            <table data-responsive-table="true" class="w-full border-collapse text-left text-xs">
              <thead>
                <tr class="border-b border-border-subtle bg-surface-muted/60 font-semibold text-text-secondary">
                  <th scope="col" class="px-3 py-2">
                    State
                  </th>
                  <th scope="col" class="px-3 py-2">
                    Type
                  </th>
                  <th scope="col" class="px-3 py-2">
                    Region
                  </th>
                  <th scope="col" class="px-3 py-2">
                    Path
                  </th>
                  <th scope="col" class="px-3 py-2">
                    Tags
                  </th>
                </tr>
              </thead>
              <tbody class="divide-y divide-border-subtle">
                <For each={graph.nodes}>
                  {(node) => (
                    <tr
                      class={cx(
                        "transition-colors hover:bg-surface-muted/40",
                        selectedNodeId() === node.id && "bg-accent-soft/50"
                      )}
                    >
                      <th scope="row" class="px-3 py-2 font-normal">
                        <button
                          type="button"
                          class="inline-flex cursor-pointer items-center gap-1.5 border-0 bg-transparent p-0 text-left font-medium text-text-primary hover:text-accent hover:underline"
                          onClick={() => selectNode(node.id)}
                        >
                          <span>{node.label}</span>
                          <Show when={node.domainStatus}>
                            {(status) => <StatusBadge status={status()} />}
                          </Show>
                        </button>
                      </th>
                      <td data-label="Type" class="px-3 py-2">
                        <span class={PILL_NEUTRAL}>{node.type}</span>
                      </td>
                      <td data-label="Region" class="px-3 py-2 font-mono text-text-secondary">
                        {node.region}
                      </td>
                      <td data-label="Path" class="px-3 py-2 font-mono text-text-secondary">
                        {node.id}
                      </td>
                      <td data-label="Tags" class="px-3 py-2">
                        <Show
                          when={node.tags.length > 0}
                          fallback={<span class="text-text-muted">—</span>}
                        >
                          <div class="flex flex-wrap gap-1">
                            <For each={node.tags}>
                              {(tag) => <span class={cx(PILL_LANE, "font-mono")}>{tag}</span>}
                            </For>
                          </div>
                        </Show>
                      </td>
                    </tr>
                  )}
                </For>
              </tbody>
            </table>
          </div>
        </Show>

        <Show when={directoryTab() === "transitions"}>
          <div class="responsive-table-wrap overflow-x-auto rounded-lg border border-border-subtle">
            <table data-responsive-table="true" class="w-full border-collapse text-left text-xs">
              <thead>
                <tr class="border-b border-border-subtle bg-surface-muted/60 font-semibold text-text-secondary">
                  <th scope="col" class="px-3 py-2">
                    Event
                  </th>
                  <th scope="col" class="px-3 py-2">
                    Source
                  </th>
                  <th scope="col" class="px-3 py-2">
                    Target
                  </th>
                  <th scope="col" class="px-3 py-2">
                    Family
                  </th>
                  <th scope="col" class="px-3 py-2">
                    Resolution
                  </th>
                </tr>
              </thead>
              <tbody class="divide-y divide-border-subtle">
                <For each={visibleEdges()}>
                  {(edge) => (
                    <tr
                      class={cx(
                        "transition-colors hover:bg-surface-muted/40",
                        selectedBundleKey() === `${edge.sourceId}->${edge.targetId}` &&
                          "bg-accent-soft/50"
                      )}
                    >
                      <th scope="row" class="px-3 py-2 font-normal">
                        <button
                          type="button"
                          class="cursor-pointer border-0 bg-transparent p-0 text-left font-medium text-text-primary hover:text-accent hover:underline"
                          onClick={() => selectEdgeBundle(edge.sourceId, edge.targetId)}
                        >
                          {edge.isEventless ? "always" : edge.eventLabel}
                          <Show when={!edge.isEventless}>
                            <span class="ml-1.5 font-mono text-[11px] text-text-muted">
                              {edge.eventType}
                            </span>
                          </Show>
                        </button>
                      </th>
                      <td data-label="Source" class="px-3 py-2 text-text-secondary">
                        {graph.nodesById[edge.sourceId]?.label ?? edge.sourceId}
                      </td>
                      <td data-label="Target" class="px-3 py-2 text-text-secondary">
                        {graph.nodesById[edge.targetId]?.label ?? edge.targetId}
                      </td>
                      <td data-label="Family" class="px-3 py-2">
                        <span class={PILL_NEUTRAL}>
                          {STATECHART_EVENT_FAMILY_META[edge.family].label}
                        </span>
                      </td>
                      <td data-label="Resolution" class="px-3 py-2">
                        <span class={cx(PILL_BASE, PILL_NEUTRAL, "font-mono")}>
                          {edge.resolution}
                        </span>
                      </td>
                    </tr>
                  )}
                </For>
              </tbody>
            </table>
          </div>
        </Show>
      </section>
    </section>
  );
}
