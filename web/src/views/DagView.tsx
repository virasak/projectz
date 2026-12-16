import { createMemo, createSignal, createUniqueId, For, Show } from "solid-js";
import {
  addDependency,
  type DagNode,
  type ProjectDag,
  removeDependency,
  type WorkItemStatus,
} from "../api";
import { formatStatusLabel, StatusBadge } from "../components/StatusBadge";
import { Button } from "../components/ui/Button";
import { Field, FieldLabel } from "../components/ui/Field";
import { Select } from "../components/ui/Select";
import { toast } from "../components/ui/Toast";

interface DagViewProps {
  dag: ProjectDag;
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

export function DagView(props: DagViewProps) {
  const tableCaptionId = createUniqueId();

  const [blockerId, setBlockerId] = createSignal("");
  const [blockedId, setBlockedId] = createSignal("");
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal<string | null>(null);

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
    const curBlocker = blockerId();
    const curBlocked = blockedId();
    if (!curBlocker || !curBlocked) {
      const message = "Select both a blocker item and a blocked item.";
      setError(message);
      toast.error("Cannot add dependency", { description: message });
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await addDependency(curBlocked, curBlocker);
      const blockerKey = nodeById().get(curBlocker)?.itemKey ?? curBlocker;
      const blockedKey = nodeById().get(curBlocked)?.itemKey ?? curBlocked;
      setBlockerId("");
      setBlockedId("");
      await props.onMutated(`Added dependency ${blockerKey} -> ${blockedKey}`);
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : "Failed to add dependency";
      setError(message);
      toast.error("Failed to add dependency", { description: message });
    } finally {
      setBusy(false);
    }
  };

  const handleRemoveEdge = async (targetBlockedId: string, targetBlockerId: string) => {
    setBusy(true);
    setError(null);
    try {
      await removeDependency(targetBlockedId, targetBlockerId);
      const blockerKey = nodeById().get(targetBlockerId)?.itemKey ?? targetBlockerId;
      const blockedKey = nodeById().get(targetBlockedId)?.itemKey ?? targetBlockedId;
      await props.onMutated(`Removed dependency ${blockerKey} -> ${blockedKey}`);
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : "Failed to remove dependency";
      setError(message);
      toast.error("Failed to remove dependency", { description: message });
    } finally {
      setBusy(false);
    }
  };

  const criticalKeys = createMemo(() =>
    props.dag.metrics.criticalPathIds
      .map((id) => nodeById().get(id)?.itemKey)
      .filter((key): key is string => key !== undefined)
  );

  return (
    <section aria-labelledby="dag-heading">
      <div class="page-header">
        <div>
          <h1 id="dag-heading">Dependency DAG</h1>
          <p class="page-subtitle">
            {props.dag.nodes.length} items · {props.dag.edges.length} edges · Critical path:{" "}
            <span class="mono">
              {criticalKeys().length > 0 ? criticalKeys().join(" -> ") : "None"}
            </span>
          </p>
        </div>
      </div>

      <div class="dag-svg-wrap">
        <svg
          class="dag-svg"
          role="img"
          width={layout().width}
          height={layout().height}
          viewBox={`0 0 ${layout().width} ${layout().height}`}
        >
          <title>Project dependency graph</title>
          <desc>
            Layered topological directed acyclic graph showing {props.dag.nodes.length} work items,
            {props.dag.edges.length} blocking edges, status colors, unlock impact, and critical path{" "}
            {criticalKeys().join(" to ")}.
          </desc>

          <defs>
            <marker
              id="dag-arrow"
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
              id="dag-arrow-critical"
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
                        c().isCriticalEdge ? "url(#dag-arrow-critical)" : "url(#dag-arrow)"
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
                  class="dag-node"
                  role="button"
                  tabindex={0}
                  aria-label={`${entry.node.itemKey}: ${entry.node.title}, ${statusText}, unlocks ${entry.unlocks} items`}
                  onClick={() => props.onSelectWorkItem(entry.node.id)}
                  onKeyDown={(e) => handleNodeKeyDown(e, entry.node.id)}
                  onKeyUp={(e) => handleNodeKeyUp(e, entry.node.id)}
                >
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
                    fill={palette.stroke}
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
                    fill={palette.stroke}
                  >
                    {statusText}
                    {entry.isCritical ? " · Critical Path" : ""}
                  </text>
                </g>
              );
            }}
          </For>
        </svg>
      </div>

      <div class="section-card">
        <h2>Manage Dependencies</h2>
        <Show when={error()}>
          {(err) => (
            <div class="status-banner" data-tone="error" role="alert">
              <span>{err()}</span>
            </div>
          )}
        </Show>
        <form class="dag-edge-controls" onSubmit={handleAddEdge}>
          <Field class="field-stack">
            <FieldLabel>Blocker (must finish first)</FieldLabel>
            <Select
              value={blockerId() || null}
              onValueChange={setBlockerId}
              options={nodeOptions()}
              placeholder="Select blocker…"
            />
          </Field>
          <Field class="field-stack">
            <FieldLabel>Blocked Item</FieldLabel>
            <Select
              value={blockedId() || null}
              onValueChange={setBlockedId}
              options={nodeOptions()}
              placeholder="Select blocked item…"
            />
          </Field>
          <Button type="submit" variant="primary" disabled={busy()}>
            Add Dependency
          </Button>
        </form>
      </div>

      <section tabindex={0} aria-labelledby={tableCaptionId} class="table-wrapper">
        <table class="dag-table">
          <caption id={tableCaptionId}>
            Topological dependency table ({sortedNodes().length} items)
          </caption>
          <thead>
            <tr>
              <th scope="col">Item</th>
              <th scope="col">Layer</th>
              <th scope="col">Status</th>
              <th scope="col">Critical Path</th>
              <th scope="col">Unlocks</th>
              <th scope="col">Blockers</th>
            </tr>
          </thead>
          <tbody>
            <For each={sortedNodes()}>
              {(node) => {
                const blockers = () => blockersByNode().get(node.id) ?? [];
                const layer = () => props.dag.metrics.layers[node.id] ?? 0;
                const unlocks = () => props.dag.metrics.unlockImpact[node.id] ?? 0;
                const isCritical = () => criticalSet().has(node.id);
                return (
                  <tr>
                    <th scope="row">
                      <button
                        type="button"
                        class="card-trigger"
                        onClick={() => props.onSelectWorkItem(node.id)}
                      >
                        <span class="mono">{node.itemKey}</span> — {node.title}
                      </button>
                    </th>
                    <td class="mono tabular">L{layer()}</td>
                    <td>
                      <StatusBadge status={node.status} />
                    </td>
                    <td>{isCritical() ? "Yes" : "No"}</td>
                    <td class="mono tabular">{unlocks()}</td>
                    <td>
                      <Show
                        when={blockers().length > 0}
                        fallback={<span class="field-hint">None</span>}
                      >
                        <ul class="inline-list">
                          <For each={blockers()}>
                            {(blocker) => (
                              <li class="inbox-meta">
                                <span class="pill pill-neutral mono">{blocker.itemKey}</span>
                                <Button
                                  size="sm"
                                  disabled={busy()}
                                  aria-label={`Remove blocker ${blocker.itemKey} from ${node.itemKey}`}
                                  onClick={() => handleRemoveEdge(node.id, blocker.id)}
                                >
                                  Remove
                                </Button>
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
    </section>
  );
}
