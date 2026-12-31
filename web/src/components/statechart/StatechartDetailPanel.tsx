import { createMemo, For, Match, Show, Switch } from "solid-js";
import {
  type StatechartEdge,
  type StatechartEdgeResolution,
  type StatechartGraph,
  type StatechartNode,
  STATECHART_EVENT_FAMILY_META,
} from "../../../../src/domain/statechart-graph";
import { PILL_BASE, PILL_LANE, PILL_NEUTRAL, StatusBadge } from "../StatusBadge";
import { Button } from "../ui/Button";
import { cx } from "../ui/classes";
import { X } from "../ui/icons";
import type { StatechartEdgeBundle } from "./layout";

export interface StatechartDetailPanelProps {
  graph: StatechartGraph;
  visibleEdges: readonly StatechartEdge[];
  selectedNodeId: string | null;
  selectedBundle: StatechartEdgeBundle | null;
  onSelectNode: (nodeId: string) => void;
  onSelectEdgeBundle: (sourceId: string, targetId: string) => void;
  onClearSelection: () => void;
}

const RESOLUTION_LABELS: Record<StatechartEdgeResolution, string> = {
  static: "Static",
  meta: "Metadata",
  dynamic_annotation: "Dynamic annotation",
};

const RESOLUTION_CLASSES: Record<StatechartEdgeResolution, string> = {
  static: "bg-status-done-bg text-status-done-fg",
  meta: "bg-status-ready-bg text-status-ready-fg",
  dynamic_annotation: "bg-status-approval-bg text-status-approval-fg",
};

export function StatechartDetailPanel(props: StatechartDetailPanelProps) {
  const selectedNode = createMemo<StatechartNode | null>(() => {
    const id = props.selectedNodeId;
    if (!id) {
      return null;
    }
    return props.graph.nodesById[id] ?? null;
  });

  const incomingEdges = createMemo<StatechartEdge[]>(() => {
    const node = selectedNode();
    if (!node) {
      return [];
    }
    return props.visibleEdges.filter((edge) => edge.targetId === node.id);
  });

  const outgoingEdges = createMemo<StatechartEdge[]>(() => {
    const node = selectedNode();
    if (!node) {
      return [];
    }
    return props.visibleEdges.filter((edge) => edge.sourceId === node.id);
  });

  const statusNodes = createMemo<StatechartNode[]>(() =>
    props.graph.nodes.filter((node) => node.domainStatus !== null)
  );

  const nodeLabel = (nodeId: string) => props.graph.nodesById[nodeId]?.label ?? nodeId;

  return (
    <aside
      aria-label="Statechart inspector panel"
      class="flex min-w-0 flex-col gap-3 rounded-xl border border-border-subtle bg-surface p-4 xl:sticky xl:top-20 xl:max-h-[calc(100dvh-6rem)] xl:overflow-y-auto"
    >
      <Switch
        fallback={
          <div class="flex flex-col gap-4">
            <div class="flex flex-col gap-1">
              <h2 class="m-0 text-sm font-semibold text-text-primary">Graph Overview</h2>
              <p class="m-0 text-xs leading-relaxed text-text-secondary">
                Select any state node or transition arrow in the diagram or directory below to
                inspect its metadata, tags, and connected edges.
              </p>
            </div>

            <dl class="m-0 grid grid-cols-2 gap-2 rounded-lg border border-border-subtle bg-canvas p-3 text-xs">
              <div class="flex flex-col gap-0.5">
                <dt class="text-text-muted">Nodes</dt>
                <dd class="m-0 font-mono text-sm font-semibold tabular-nums text-text-primary">
                  {props.graph.summary.nodeCount}
                </dd>
              </div>
              <div class="flex flex-col gap-0.5">
                <dt class="text-text-muted">Domain statuses</dt>
                <dd class="m-0 font-mono text-sm font-semibold tabular-nums text-text-primary">
                  {props.graph.summary.domainStatusCount}
                </dd>
              </div>
              <div class="flex flex-col gap-0.5">
                <dt class="text-text-muted">Visible edges</dt>
                <dd class="m-0 font-mono text-sm font-semibold tabular-nums text-text-primary">
                  {props.visibleEdges.length} / {props.graph.summary.edgeCount}
                </dd>
              </div>
              <div class="flex flex-col gap-0.5">
                <dt class="text-text-muted">Unresolved</dt>
                <dd class="m-0 font-mono text-sm font-semibold tabular-nums text-status-done-fg">
                  {props.graph.summary.unresolvedDiagnostics.length}
                </dd>
              </div>
            </dl>

            <div class="flex flex-wrap gap-1.5 text-[11px]">
              <span class={cx(PILL_BASE, RESOLUTION_CLASSES.static)}>
                Static: {props.graph.summary.staticEdgeCount}
              </span>
              <span class={cx(PILL_BASE, RESOLUTION_CLASSES.meta)}>
                Metadata: {props.graph.summary.metaEdgeCount}
              </span>
              <span class={cx(PILL_BASE, RESOLUTION_CLASSES.dynamic_annotation)}>
                Annotated: {props.graph.summary.annotatedEdgeCount}
              </span>
            </div>

            <div class="flex flex-col gap-2">
              <h3 class="m-0 text-xs font-semibold uppercase tracking-wider text-text-muted">
                Jump to lifecycle status
              </h3>
              <div class="flex flex-wrap gap-1.5">
                <For each={statusNodes()}>
                  {(node) => (
                    <button
                      type="button"
                      class="cursor-pointer rounded-md border border-border-subtle bg-canvas px-2 py-1 text-xs font-medium text-text-primary transition-colors hover:border-accent hover:bg-accent-soft hover:text-accent focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring"
                      onClick={() => props.onSelectNode(node.id)}
                    >
                      {node.label}
                    </button>
                  )}
                </For>
              </div>
            </div>
          </div>
        }
      >
        <Match when={selectedNode()}>
          {(node) => (
            <div class="flex flex-col gap-3.5" data-panel-kind="node" data-node-id={node().id}>
              <div class="flex items-start justify-between gap-2">
                <div class="flex min-w-0 flex-col gap-1.5">
                  <div class="flex flex-wrap items-center gap-1.5">
                    <h2 class="m-0 text-sm font-semibold text-text-primary">{node().label}</h2>
                    <Show when={node().domainStatus}>
                      {(status) => <StatusBadge status={status()} />}
                    </Show>
                  </div>
                  <div class="flex flex-wrap items-center gap-1.5">
                    <span class={PILL_NEUTRAL}>{node().type}</span>
                    <span class={PILL_NEUTRAL}>{node().region}</span>
                    <Show when={node().isInitial}>
                      <span class={cx(PILL_BASE, "bg-accent-soft text-accent")}>initial</span>
                    </Show>
                    <Show when={node().isPseudo}>
                      <span class={cx(PILL_BASE, "bg-status-muted-bg text-status-muted-fg")}>
                        pseudo
                      </span>
                    </Show>
                  </div>
                </div>
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  aria-label="Clear selection"
                  onClick={props.onClearSelection}
                >
                  <X class="size-3.5" aria-hidden="true" />
                </Button>
              </div>

              <div class="flex flex-col gap-1 rounded-md border border-border-subtle bg-canvas p-2.5">
                <span class="text-[11px] font-medium text-text-muted">Full state path</span>
                <code class="overflow-x-auto whitespace-nowrap font-mono text-[11px] leading-snug text-text-primary">
                  {node().id}
                </code>
              </div>

              <Show when={node().description}>
                <p class="m-0 text-xs leading-relaxed text-text-secondary">{node().description}</p>
              </Show>

              <div class="flex flex-col gap-1.5">
                <span class="text-xs font-medium text-text-muted">Tags ({node().tags.length})</span>
                <Show
                  when={node().tags.length > 0}
                  fallback={<p class="m-0 text-xs text-text-muted">No tags on this state.</p>}
                >
                  <div class="flex flex-wrap gap-1.5">
                    <For each={node().tags}>
                      {(tag) => <span class={cx(PILL_LANE, "font-mono")}>{tag}</span>}
                    </For>
                  </div>
                </Show>
              </div>

              <div class="flex flex-col gap-1.5">
                <span class="text-xs font-medium text-text-muted">
                  Incoming transitions ({incomingEdges().length})
                </span>
                <Show
                  when={incomingEdges().length > 0}
                  fallback={
                    <p class="m-0 text-xs text-text-muted">No visible incoming transitions.</p>
                  }
                >
                  <ul class="m-0 flex list-none flex-col gap-1.5 p-0">
                    <For each={incomingEdges()}>
                      {(edge) => (
                        <li class="flex flex-col gap-1 rounded-md border border-border-subtle bg-canvas p-2 text-xs">
                          <div class="flex flex-wrap items-center justify-between gap-1.5">
                            <button
                              type="button"
                              class="cursor-pointer border-0 bg-transparent p-0 text-left font-semibold text-text-primary hover:text-accent hover:underline"
                              onClick={() => props.onSelectEdgeBundle(edge.sourceId, edge.targetId)}
                            >
                              {edge.isEventless ? "always" : edge.eventLabel}
                            </button>
                            <span class={cx(PILL_BASE, RESOLUTION_CLASSES[edge.resolution])}>
                              {RESOLUTION_LABELS[edge.resolution]}
                            </span>
                          </div>
                          <div class="flex flex-wrap items-center gap-1 text-[11px] text-text-muted">
                            <span>from</span>
                            <button
                              type="button"
                              class="cursor-pointer border-0 bg-transparent p-0 font-medium text-accent hover:underline"
                              onClick={() => props.onSelectNode(edge.sourceId)}
                            >
                              {nodeLabel(edge.sourceId)}
                            </button>
                          </div>
                        </li>
                      )}
                    </For>
                  </ul>
                </Show>
              </div>

              <div class="flex flex-col gap-1.5">
                <span class="text-xs font-medium text-text-muted">
                  Outgoing transitions ({outgoingEdges().length})
                </span>
                <Show
                  when={outgoingEdges().length > 0}
                  fallback={
                    <p class="m-0 text-xs text-text-muted">No visible outgoing transitions.</p>
                  }
                >
                  <ul class="m-0 flex list-none flex-col gap-1.5 p-0">
                    <For each={outgoingEdges()}>
                      {(edge) => (
                        <li class="flex flex-col gap-1 rounded-md border border-border-subtle bg-canvas p-2 text-xs">
                          <div class="flex flex-wrap items-center justify-between gap-1.5">
                            <button
                              type="button"
                              class="cursor-pointer border-0 bg-transparent p-0 text-left font-semibold text-text-primary hover:text-accent hover:underline"
                              onClick={() => props.onSelectEdgeBundle(edge.sourceId, edge.targetId)}
                            >
                              {edge.isEventless ? "always" : edge.eventLabel}
                            </button>
                            <span class={cx(PILL_BASE, RESOLUTION_CLASSES[edge.resolution])}>
                              {RESOLUTION_LABELS[edge.resolution]}
                            </span>
                          </div>
                          <div class="flex flex-wrap items-center gap-1 text-[11px] text-text-muted">
                            <span>to</span>
                            <button
                              type="button"
                              class="cursor-pointer border-0 bg-transparent p-0 font-medium text-accent hover:underline"
                              onClick={() => props.onSelectNode(edge.targetId)}
                            >
                              {nodeLabel(edge.targetId)}
                            </button>
                          </div>
                        </li>
                      )}
                    </For>
                  </ul>
                </Show>
              </div>
            </div>
          )}
        </Match>

        <Match when={props.selectedBundle}>
          {(bundle) => (
            <div class="flex flex-col gap-3.5" data-panel-kind="edge" data-bundle-key={bundle().key}>
              <div class="flex items-start justify-between gap-2">
                <div class="flex min-w-0 flex-col gap-1">
                  <h2 class="m-0 text-sm font-semibold text-text-primary">
                    Transition Bundle ({bundle().edges.length})
                  </h2>
                  <div class="flex flex-wrap items-center gap-1.5 text-xs text-text-secondary">
                    <button
                      type="button"
                      class="cursor-pointer rounded border border-border-subtle bg-canvas px-1.5 py-0.5 font-medium text-accent hover:border-accent"
                      onClick={() => props.onSelectNode(bundle().sourceId)}
                    >
                      {nodeLabel(bundle().sourceId)}
                    </button>
                    <span aria-hidden="true">→</span>
                    <button
                      type="button"
                      class="cursor-pointer rounded border border-border-subtle bg-canvas px-1.5 py-0.5 font-medium text-accent hover:border-accent"
                      onClick={() => props.onSelectNode(bundle().targetId)}
                    >
                      {nodeLabel(bundle().targetId)}
                    </button>
                  </div>
                </div>
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  aria-label="Clear selection"
                  onClick={props.onClearSelection}
                >
                  <X class="size-3.5" aria-hidden="true" />
                </Button>
              </div>

              <ul class="m-0 flex list-none flex-col gap-2 p-0">
                <For each={bundle().edges}>
                  {(edge) => (
                    <li
                      class="flex flex-col gap-1.5 rounded-md border border-border-subtle bg-canvas p-2.5 text-xs"
                      data-resolution={edge.resolution}
                    >
                      <div class="flex flex-wrap items-center justify-between gap-1.5">
                        <strong class="font-semibold text-text-primary">
                          {edge.isEventless ? "always (eventless)" : edge.eventLabel}
                        </strong>
                        <span class={cx(PILL_BASE, RESOLUTION_CLASSES[edge.resolution])}>
                          {RESOLUTION_LABELS[edge.resolution]}
                        </span>
                      </div>
                      <div class="flex flex-wrap items-center gap-1.5">
                        <code class={cx(PILL_NEUTRAL, "font-mono text-[11px]")}>
                          {edge.isEventless ? "(always)" : edge.eventType}
                        </code>
                        <span class={PILL_NEUTRAL}>
                          {STATECHART_EVENT_FAMILY_META[edge.family].label}
                        </span>
                      </div>
                      <Show when={edge.conditionNote}>
                        {(note) => (
                          <p class="m-0 text-xs leading-relaxed text-text-secondary">
                            Condition: <code class="font-mono">{note()}</code>
                          </p>
                        )}
                      </Show>
                    </li>
                  )}
                </For>
              </ul>
            </div>
          )}
        </Match>
      </Switch>
    </aside>
  );
}
