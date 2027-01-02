import {
  toDirectedGraph,
  type DirectedGraphDiagnostic,
  type DirectedGraphNode,
} from "xstate/graph";
import {
  ALL_WORK_ITEM_STATUSES,
  WORK_ITEM_STATUS_META,
  getWorkItemEventLabel,
  workItemMachine,
  type WorkItemStateTone,
  type WorkItemTransitionMeta,
} from "./state-machine";
import type { WorkItemStatus } from "./types";

export type StatechartNodeType = "atomic" | "compound" | "parallel" | "final";
export type StatechartRegion = "root" | "lifecycle" | "budgetHealth";
export type StatechartEventFamily =
  | "primary"
  | "admin_status"
  | "webhook"
  | "substate"
  | "budget_self";
export type StatechartEdgeResolution = "static" | "meta" | "dynamic_annotation";

export interface StatechartNode {
  id: string;
  key: string;
  parentId: string | null;
  childIds: string[];
  depth: number;
  type: StatechartNodeType;
  initialChildKey: string | null;
  isInitial: boolean;
  isPseudo: boolean;
  domainStatus: WorkItemStatus | null;
  region: StatechartRegion;
  label: string;
  description: string;
  tone: WorkItemStateTone;
  tags: string[];
}

export interface StatechartEdge {
  id: string;
  sourceId: string;
  targetId: string;
  eventType: string;
  eventLabel: string;
  family: StatechartEventFamily;
  resolution: StatechartEdgeResolution;
  isEventless: boolean;
  isSelfLoop: boolean;
  conditionNote?: string;
}

export interface StatechartGraphSummary {
  nodeCount: number;
  edgeCount: number;
  domainStatusCount: number;
  staticEdgeCount: number;
  metaEdgeCount: number;
  annotatedEdgeCount: number;
  totalDiagnostics: number;
  unresolvedDiagnostics: DirectedGraphDiagnostic[];
}

export interface StatechartGraph {
  machineId: string;
  rootId: string;
  nodes: StatechartNode[];
  nodesById: Record<string, StatechartNode>;
  edges: StatechartEdge[];
  summary: StatechartGraphSummary;
}

export const ALL_STATECHART_EVENT_FAMILIES: readonly StatechartEventFamily[] = [
  "primary",
  "substate",
  "budget_self",
  "admin_status",
  "webhook",
];

export const STATECHART_EVENT_FAMILY_META: Record<
  StatechartEventFamily,
  { label: string; description: string; defaultVisible: boolean }
> = {
  primary: {
    label: "Primary lifecycle",
    description: "Core workflow transitions between work item lifecycle states.",
    defaultVisible: true,
  },
  substate: {
    label: "Lease & review substates",
    description: "Transitions that claim, renew, release, expire, or force-stop leases.",
    defaultVisible: true,
  },
  budget_self: {
    label: "Budget & self-loops",
    description: "Budget health evaluations, usage accounting, and advisory self-loops.",
    defaultVisible: true,
  },
  admin_status: {
    label: "Admin / status updates",
    description: "Direct UPDATE_STATUS transitions across lifecycle states.",
    defaultVisible: false,
  },
  webhook: {
    label: "Webhook transitions",
    description: "External WEBHOOK_TRANSITION synchronization edges.",
    defaultVisible: false,
  },
};

interface NodeMetaEntry {
  label: string;
  description: string;
  tone: WorkItemStateTone;
}

const NODE_ID_META: Record<string, NodeMetaEntry> = {
  "workItem.running.lifecycle.specifying.unclaimed": {
    label: "Unclaimed",
    description: "Specifying state with no active specifying lease.",
    tone: "neutral",
  },
  "workItem.running.lifecycle.specifying.claimed": {
    label: "Claimed",
    description: "Specifying state with an active specifying lease.",
    tone: "active",
  },
  "workItem.running.lifecycle.review.in_review.unclaimed": {
    label: "Unclaimed",
    description: "In review with no active review lease.",
    tone: "review",
  },
  "workItem.running.lifecycle.review.in_review.claimed": {
    label: "Claimed",
    description: "In review with one or more active review leases.",
    tone: "active",
  },
};

const STRUCTURAL_NODE_META: Record<string, NodeMetaEntry> = {
  workItem: {
    label: "Work Item",
    description: "Root statechart governing work item lifecycle and budget health.",
    tone: "neutral",
  },
  running: {
    label: "Running",
    description: "Parallel region combining lifecycle execution and budget health.",
    tone: "active",
  },
  lifecycle: {
    label: "Lifecycle",
    description: "Orthogonal region tracking work item workflow status.",
    tone: "neutral",
  },
  boot: {
    label: "Boot",
    description: "Initial routing pseudo-state dispatching to context.initialStatus.",
    tone: "neutral",
  },
  active: {
    label: "Active",
    description: "Compound region for states holding an active builder lease.",
    tone: "active",
  },
  review: {
    label: "Review",
    description: "Compound region covering review verification and human approval.",
    tone: "review",
  },
  budgetHealth: {
    label: "Budget Health",
    description: "Orthogonal region monitoring attempts, fix rounds, turns, and cost caps.",
    tone: "neutral",
  },
  within_budget: {
    label: "Within Budget",
    description: "All usage counters are below 80% of configured caps.",
    tone: "done",
  },
  warning: {
    label: "Warning",
    description: "At least one usage counter is at or above 80% of its configured cap.",
    tone: "approval",
  },
  breached: {
    label: "Breached",
    description: "At least one usage counter has exceeded its configured cap.",
    tone: "danger",
  },
  unclaimed: {
    label: "Unclaimed",
    description: "No active lease is currently held.",
    tone: "neutral",
  },
  claimed: {
    label: "Claimed",
    description: "An active lease is currently held.",
    tone: "active",
  },
};

interface DynamicTransitionAnnotation {
  targetId: string;
  conditionNote: string;
}

const DYNAMIC_TRANSITION_ANNOTATIONS: Record<string, readonly DynamicTransitionAnnotation[]> = {
  "workItem.running.lifecycle.boot|": [
    {
      targetId: "workItem.running.lifecycle.backlog",
      conditionNote: 'initialStatus === "backlog"',
    },
    {
      targetId: "workItem.running.lifecycle.specifying",
      conditionNote: 'initialStatus === "specifying"',
    },
    {
      targetId: "workItem.running.lifecycle.blocked",
      conditionNote: 'initialStatus === "blocked"',
    },
    {
      targetId: "workItem.running.lifecycle.ready",
      conditionNote: 'default (initialStatus === "ready")',
    },
  ],
  "workItem.running.lifecycle.active|": [
    {
      targetId: "workItem.running.lifecycle.quarantined",
      conditionNote: "turnsUsed > maxAgentTurns or costUsdUsed > maxCostUsd",
    },
  ],
  "workItem.running.lifecycle.active|RENEW_LEASE": [
    {
      targetId: "workItem.running.lifecycle.active",
      conditionNote: "active lease holder extends leaseExpiresAt",
    },
  ],
  "workItem.running|RECORD_USAGE": [
    {
      targetId: "workItem.running",
      conditionNote: "within turn/cost caps or already quarantined",
    },
    {
      targetId: "workItem.running.lifecycle.quarantined",
      conditionNote: "turn/cost cap breached while not quarantined",
    },
  ],
  "workItem.running|RECORD_REVIEW_FINDING": [
    {
      targetId: "workItem.running",
      conditionNote: 'verdict === "comment" from human or non-builder',
    },
  ],
  "workItem.running|SUBMIT_REVIEW_VERDICT": [
    {
      targetId: "workItem.running",
      conditionNote: 'isAdvisory or verdict === "error" from human or non-builder',
    },
  ],
  "workItem.running.budgetHealth.within_budget|": [
    {
      targetId: "workItem.running.budgetHealth.warning",
      conditionNote: "any counter >= 80% of positive cap",
    },
    {
      targetId: "workItem.running.budgetHealth.breached",
      conditionNote: "any budget cap breached",
    },
  ],
  "workItem.running.budgetHealth.warning|": [
    {
      targetId: "workItem.running.budgetHealth.breached",
      conditionNote: "any budget cap breached",
    },
    {
      targetId: "workItem.running.budgetHealth.within_budget",
      conditionNote: "all counters < 80% of configured caps",
    },
  ],
  "workItem.running.budgetHealth.breached|": [
    {
      targetId: "workItem.running.budgetHealth.warning",
      conditionNote: "no breach, any counter >= 80% of cap",
    },
    {
      targetId: "workItem.running.budgetHealth.within_budget",
      conditionNote: "no breach, all counters < 80% of cap",
    },
  ],
};

export const KNOWN_UNANNOTATED_DYNAMIC_TRANSITIONS: readonly string[] = Object.keys(
  DYNAMIC_TRANSITION_ANNOTATIONS
);

const EVENT_FAMILY_OVERRIDES: Partial<Record<string, StatechartEventFamily>> = {
  UPDATE_STATUS: "admin_status",
  WEBHOOK_TRANSITION: "webhook",
  CLAIM_SPECIFYING: "substate",
  RENEW_SPECIFYING_LEASE: "substate",
  CLAIM_REVIEW: "substate",
  RENEW_REVIEW: "substate",
  RELEASE_REVIEW: "substate",
  REVIEW_LEASE_EXPIRED: "substate",
  RENEW_LEASE: "substate",
  RELEASE_LEASE: "substate",
  FORCE_STOP_LEASE: "substate",
  RECORD_USAGE: "budget_self",
  RECORD_REVIEW_FINDING: "budget_self",
};

const RESOLUTION_PRIORITY: Record<StatechartEdgeResolution, number> = {
  static: 3,
  meta: 2,
  dynamic_annotation: 1,
};

const WORK_ITEM_STATUS_SET: ReadonlySet<string> = new Set<string>(ALL_WORK_ITEM_STATUSES);

const LIFECYCLE_ROOT_ID = "workItem.running.lifecycle";
const BUDGET_HEALTH_ROOT_ID = "workItem.running.budgetHealth";
const BOOT_NODE_ID = "workItem.running.lifecycle.boot";
const ACTIVE_NODE_ID = "workItem.running.lifecycle.active";

function isWorkItemStatus(value: string): value is WorkItemStatus {
  return WORK_ITEM_STATUS_SET.has(value);
}

function getRegionForNodeId(nodeId: string): StatechartRegion {
  if (nodeId === BUDGET_HEALTH_ROOT_ID || nodeId.startsWith(`${BUDGET_HEALTH_ROOT_ID}.`)) {
    return "budgetHealth";
  }
  if (nodeId === LIFECYCLE_ROOT_ID || nodeId.startsWith(`${LIFECYCLE_ROOT_ID}.`)) {
    return "lifecycle";
  }
  return "root";
}

function toStatechartNodeType(nodeType: DirectedGraphNode["stateNode"]["type"]): StatechartNodeType {
  if (nodeType === "compound" || nodeType === "parallel" || nodeType === "final") {
    return nodeType;
  }
  if (nodeType === "atomic") {
    return "atomic";
  }
  throw new Error(`Unsupported statechart node type: ${nodeType}`);
}

function getNodeMeta(
  nodeId: string,
  nodeKey: string,
  domainStatus: WorkItemStatus | null
): NodeMetaEntry {
  if (domainStatus !== null) {
    return WORK_ITEM_STATUS_META[domainStatus];
  }
  const byId = NODE_ID_META[nodeId];
  if (byId) {
    return byId;
  }
  const byKey = STRUCTURAL_NODE_META[nodeKey];
  if (byKey) {
    return byKey;
  }
  return {
    label: nodeKey,
    description: "",
    tone: "neutral",
  };
}

function classifyEventFamily(
  eventType: string,
  sourceId: string,
  targetId: string,
  sourceRegion: StatechartRegion
): StatechartEventFamily {
  const override = EVENT_FAMILY_OVERRIDES[eventType];
  if (override) {
    return override;
  }
  if (eventType === "" && (sourceRegion === "budgetHealth" || sourceId === ACTIVE_NODE_ID)) {
    return "budget_self";
  }
  if (sourceId === targetId) {
    return "budget_self";
  }
  return "primary";
}

function hasTargetStatuses(
  meta: unknown
): meta is Required<Pick<WorkItemTransitionMeta, "targetStatuses">> {
  return (
    typeof meta === "object" &&
    meta !== null &&
    "targetStatuses" in meta &&
    Array.isArray(meta.targetStatuses)
  );
}

function getMetaTargetStatuses(meta: unknown): WorkItemStatus[] {
  if (!hasTargetStatuses(meta)) {
    return [];
  }
  const statuses: WorkItemStatus[] = [];
  for (const item of meta.targetStatuses) {
    if (typeof item === "string" && isWorkItemStatus(item)) {
      statuses.push(item);
    }
  }
  return statuses;
}

/** Validates a raw status string against known work item statuses. */
export function resolveInitialStatechartStatus(
  raw: string | null | undefined
): WorkItemStatus | null {
  if (raw === null || raw === undefined) {
    return null;
  }
  const trimmed = raw.trim();
  return isWorkItemStatus(trimmed) ? trimmed : null;
}

/** Returns the statechart node ID mapped to a domain work item status. */
export function getWorkItemStatusNodeId(
  graph: StatechartGraph,
  status: WorkItemStatus
): string | null {
  for (const node of graph.nodes) {
    if (node.domainStatus === status) {
      return node.id;
    }
  }
  return null;
}

/** Builds the complete statechart graph from XState's directed graph analysis of workItemMachine. */
export function buildWorkItemStatechartGraph(): StatechartGraph {
  const root = toDirectedGraph(workItemMachine);
  const nodes: StatechartNode[] = [];
  const nodesById: Record<string, StatechartNode> = {};
  const directedById = new Map<string, DirectedGraphNode>();
  const statusToNodeId = new Map<WorkItemStatus, string>();
  const edgesById = new Map<string, StatechartEdge>();

  const registerEdge = (
    sourceId: string,
    eventType: string,
    targetId: string,
    resolution: StatechartEdgeResolution,
    conditionNote?: string
  ): void => {
    const id = `${sourceId}|${eventType}|${targetId}`;
    const existing = edgesById.get(id);
    if (existing && RESOLUTION_PRIORITY[existing.resolution] >= RESOLUTION_PRIORITY[resolution]) {
      return;
    }
    const sourceRegion = nodesById[sourceId]?.region ?? getRegionForNodeId(sourceId);
    const edge: StatechartEdge = {
      id,
      sourceId,
      targetId,
      eventType,
      eventLabel: getWorkItemEventLabel(eventType),
      family: classifyEventFamily(eventType, sourceId, targetId, sourceRegion),
      resolution,
      isEventless: eventType === "",
      isSelfLoop: sourceId === targetId,
      ...(conditionNote !== undefined ? { conditionNote } : {}),
    };
    edgesById.set(id, edge);
  };

  const walkNodes = (
    directedNode: DirectedGraphNode,
    parentId: string | null,
    depth: number,
    isInitial: boolean
  ): void => {
    const stateNode = directedNode.stateNode;
    const region = getRegionForNodeId(directedNode.id);
    const domainStatus =
      (region === "lifecycle" || region === "root") && isWorkItemStatus(stateNode.key)
        ? stateNode.key
        : null;
    const initialChildKey = stateNode.initial?.target?.[0]?.key ?? null;
    const meta = getNodeMeta(directedNode.id, stateNode.key, domainStatus);

    const node: StatechartNode = {
      id: directedNode.id,
      key: stateNode.key,
      parentId,
      childIds: directedNode.children.map((child) => child.id),
      depth,
      type: toStatechartNodeType(stateNode.type),
      initialChildKey,
      isInitial,
      isPseudo: directedNode.id === BOOT_NODE_ID,
      domainStatus,
      region,
      label: meta.label,
      description: meta.description,
      tone: meta.tone,
      tags: [...stateNode.tags],
    };

    nodes.push(node);
    nodesById[node.id] = node;
    directedById.set(node.id, directedNode);
    if (domainStatus !== null) {
      statusToNodeId.set(domainStatus, node.id);
    }

    for (const child of directedNode.children) {
      walkNodes(child, node.id, depth + 1, initialChildKey === child.stateNode.key);
    }
  };

  walkNodes(root, null, 0, false);

  for (const directedNode of directedById.values()) {
    for (const edge of directedNode.edges) {
      registerEdge(edge.source.id, edge.transition.eventType, edge.target.id, "static");
    }
  }

  const unresolvedDiagnostics: DirectedGraphDiagnostic[] = [];

  for (const diag of root.analysis.diagnostics) {
    const directedNode = directedById.get(diag.stateId);
    if (!directedNode) {
      unresolvedDiagnostics.push(diag);
      continue;
    }

    const stateNode = directedNode.stateNode;
    const allTransitions = [
      ...(stateNode.always ?? []),
      ...Array.from(stateNode.transitions.values()).flat(),
    ];
    const matchedTransition =
      allTransitions.find(
        (transition) =>
          transition.eventType === diag.eventType &&
          "id" in transition &&
          transition.id === diag.transitionId
      ) ?? allTransitions.find((transition) => transition.eventType === diag.eventType);

    const targetStatuses = getMetaTargetStatuses(matchedTransition?.meta);
    if (targetStatuses.length > 0) {
      let resolvedAny = false;
      for (const status of targetStatuses) {
        const targetId = statusToNodeId.get(status);
        if (targetId) {
          registerEdge(diag.stateId, diag.eventType, targetId, "meta");
          resolvedAny = true;
        }
      }
      if (!resolvedAny) {
        unresolvedDiagnostics.push(diag);
      }
      continue;
    }

    const annotations = DYNAMIC_TRANSITION_ANNOTATIONS[`${diag.stateId}|${diag.eventType}`];
    if (annotations && annotations.length > 0) {
      for (const annotation of annotations) {
        registerEdge(
          diag.stateId,
          diag.eventType,
          annotation.targetId,
          "dynamic_annotation",
          annotation.conditionNote
        );
      }
      continue;
    }

    unresolvedDiagnostics.push(diag);
  }

  const edges = Array.from(edgesById.values());
  let staticEdgeCount = 0;
  let metaEdgeCount = 0;
  let annotatedEdgeCount = 0;
  for (const edge of edges) {
    if (edge.resolution === "static") {
      staticEdgeCount += 1;
    } else if (edge.resolution === "meta") {
      metaEdgeCount += 1;
    } else {
      annotatedEdgeCount += 1;
    }
  }

  return {
    machineId: workItemMachine.id,
    rootId: root.id,
    nodes,
    nodesById,
    edges,
    summary: {
      nodeCount: nodes.length,
      edgeCount: edges.length,
      domainStatusCount: statusToNodeId.size,
      staticEdgeCount,
      metaEdgeCount,
      annotatedEdgeCount,
      totalDiagnostics: root.analysis.diagnostics.length,
      unresolvedDiagnostics,
    },
  };
}
