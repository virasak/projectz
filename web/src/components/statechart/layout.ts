import type { StatechartEdge, StatechartEventFamily, StatechartGraph } from "../../../../src/domain/statechart-graph";

export interface StatechartRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface StatechartEdgeBundle {
  key: string;
  sourceId: string;
  targetId: string;
  isSelfLoop: boolean;
  primaryFamily: StatechartEventFamily;
  edges: StatechartEdge[];
  label: string;
}

export interface StatechartEdgePath {
  d: string;
  labelX: number;
  labelY: number;
}

export interface StatechartLayout {
  width: number;
  height: number;
  nodeRects: Record<string, StatechartRect>;
  dividerX: number;
  dividerY1: number;
  dividerY2: number;
}

const NODE_FAMILY_PRIORITY: readonly StatechartEventFamily[] = [
  "primary",
  "substate",
  "budget_self",
  "admin_status",
  "webhook",
];

function unionRects(rects: readonly StatechartRect[]): StatechartRect {
  let minX = Number.POSITIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;

  for (const r of rects) {
    minX = Math.min(minX, r.x);
    minY = Math.min(minY, r.y);
    maxX = Math.max(maxX, r.x + r.width);
    maxY = Math.max(maxY, r.y + r.height);
  }

  return {
    x: minX,
    y: minY,
    width: maxX - minX,
    height: maxY - minY,
  };
}

function enclose(
  children: readonly StatechartRect[],
  padLeft: number,
  padTop: number,
  padRight: number,
  padBottom: number
): StatechartRect {
  const bounds = unionRects(children);
  return {
    x: bounds.x - padLeft,
    y: bounds.y - padTop,
    width: bounds.width + padLeft + padRight,
    height: bounds.height + padTop + padBottom,
  };
}

export function computeStatechartLayout(graph: StatechartGraph): StatechartLayout {
  const boot: StatechartRect = { x: 88, y: 210, width: 96, height: 42 };
  const backlog: StatechartRect = { x: 218, y: 196, width: 148, height: 68 };
  const specifyingUnclaimed: StatechartRect = { x: 422, y: 224, width: 132, height: 50 };
  const specifyingClaimed: StatechartRect = { x: 576, y: 224, width: 132, height: 50 };
  const awaitingSpecApproval: StatechartRect = { x: 762, y: 196, width: 206, height: 68 };

  const blocked: StatechartRect = { x: 218, y: 332, width: 152, height: 66 };
  const ready: StatechartRect = { x: 478, y: 332, width: 172, height: 66 };

  const activeLeased: StatechartRect = { x: 300, y: 492, width: 148, height: 50 };
  const activeInProgress: StatechartRect = { x: 476, y: 492, width: 148, height: 50 };
  const awaitingExternal: StatechartRect = { x: 762, y: 468, width: 206, height: 66 };

  const inReviewUnclaimed: StatechartRect = { x: 126, y: 702, width: 140, height: 50 };
  const inReviewClaimed: StatechartRect = { x: 292, y: 702, width: 140, height: 50 };
  const awaitingHumanApproval: StatechartRect = { x: 488, y: 662, width: 206, height: 76 };
  const changesRequested: StatechartRect = { x: 762, y: 664, width: 206, height: 68 };

  const quarantined: StatechartRect = { x: 392, y: 816, width: 192, height: 66 };

  const withinBudget: StatechartRect = { x: 1058, y: 206, width: 224, height: 74 };
  const warning: StatechartRect = { x: 1058, y: 348, width: 224, height: 74 };
  const breached: StatechartRect = { x: 1058, y: 490, width: 224, height: 74 };

  const specifying = enclose([specifyingUnclaimed, specifyingClaimed], 22, 50, 18, 16);
  const active = enclose([activeLeased, activeInProgress], 22, 50, 18, 16);
  const inReview = enclose([inReviewUnclaimed, inReviewClaimed], 20, 48, 16, 16);
  const review = enclose([inReview, awaitingHumanApproval], 18, 48, 18, 18);

  const lifecycleRect = enclose(
    [
      boot,
      backlog,
      specifying,
      awaitingSpecApproval,
      blocked,
      ready,
      active,
      awaitingExternal,
      review,
      changesRequested,
      quarantined,
    ],
    32,
    54,
    24,
    22
  );

  const budgetBounds = unionRects([withinBudget, warning, breached]);
  const budgetRect: StatechartRect = {
    x: budgetBounds.x - 24,
    y: lifecycleRect.y,
    width: budgetBounds.width + 48,
    height: lifecycleRect.height,
  };

  const runningRect = enclose([lifecycleRect, budgetRect], 20, 52, 20, 20);

  const terminalY = runningRect.y + runningRect.height + 30;
  const terminalWidth = 196;
  const terminalHeight = 62;
  const terminalGap = 56;
  const terminalCenter = runningRect.x + runningRect.width / 2;
  const done: StatechartRect = {
    x: terminalCenter - terminalGap / 2 - terminalWidth,
    y: terminalY,
    width: terminalWidth,
    height: terminalHeight,
  };
  const canceled: StatechartRect = {
    x: terminalCenter + terminalGap / 2,
    y: terminalY,
    width: terminalWidth,
    height: terminalHeight,
  };

  const workItemRect = enclose([runningRect, done, canceled], 18, 50, 18, 20);

  const rects: Record<string, StatechartRect> = {
    workItem: workItemRect,
    "workItem.running": runningRect,
    "workItem.running.lifecycle": lifecycleRect,
    "workItem.running.lifecycle.boot": boot,
    "workItem.running.lifecycle.backlog": backlog,
    "workItem.running.lifecycle.specifying": specifying,
    "workItem.running.lifecycle.specifying.unclaimed": specifyingUnclaimed,
    "workItem.running.lifecycle.specifying.claimed": specifyingClaimed,
    "workItem.running.lifecycle.awaiting_spec_approval": awaitingSpecApproval,
    "workItem.running.lifecycle.blocked": blocked,
    "workItem.running.lifecycle.ready": ready,
    "workItem.running.lifecycle.active": active,
    "workItem.running.lifecycle.active.leased": activeLeased,
    "workItem.running.lifecycle.active.in_progress": activeInProgress,
    "workItem.running.lifecycle.awaiting_external": awaitingExternal,
    "workItem.running.lifecycle.review": review,
    "workItem.running.lifecycle.review.in_review": inReview,
    "workItem.running.lifecycle.review.in_review.unclaimed": inReviewUnclaimed,
    "workItem.running.lifecycle.review.in_review.claimed": inReviewClaimed,
    "workItem.running.lifecycle.review.awaiting_human_approval": awaitingHumanApproval,
    "workItem.running.lifecycle.changes_requested": changesRequested,
    "workItem.running.lifecycle.quarantined": quarantined,
    "workItem.running.budgetHealth": budgetRect,
    "workItem.running.budgetHealth.within_budget": withinBudget,
    "workItem.running.budgetHealth.warning": warning,
    "workItem.running.budgetHealth.breached": breached,
    "workItem.done": done,
    "workItem.canceled": canceled,
  };

  for (const node of graph.nodes) {
    if (!rects[node.id]) {
      const parent = node.parentId ? rects[node.parentId] : undefined;
      rects[node.id] = parent
        ? { x: parent.x + 16, y: parent.y + 44, width: 140, height: 48 }
        : { x: 20, y: 20, width: 160, height: 56 };
    }
  }

  const dividerX = Math.round(
    (lifecycleRect.x + lifecycleRect.width + budgetRect.x) / 2
  );

  return {
    width: workItemRect.x + workItemRect.width + 20,
    height: workItemRect.y + workItemRect.height + 20,
    nodeRects: rects,
    dividerX,
    dividerY1: lifecycleRect.y + 6,
    dividerY2: lifecycleRect.y + lifecycleRect.height - 6,
  };
}

function getPrimaryFamily(edges: readonly StatechartEdge[]): StatechartEventFamily {
  const present = new Set(edges.map((e) => e.family));
  for (const family of NODE_FAMILY_PRIORITY) {
    if (present.has(family)) {
      return family;
    }
  }
  return edges[0]?.family ?? "primary";
}

function formatBundleLabel(edges: readonly StatechartEdge[]): string {
  const first = edges[0];
  if (!first) {
    return "";
  }
  if (edges.length === 1) {
    return first.isEventless ? "always" : first.eventLabel;
  }
  const uniqueLabels = Array.from(
    new Set(edges.map((edge) => (edge.isEventless ? "always" : edge.eventLabel)))
  );
  const lead = uniqueLabels[0] ?? (first.isEventless ? "always" : first.eventLabel);
  if (uniqueLabels.length === 1) {
    return `${lead} (${edges.length})`;
  }
  return `${lead} +${edges.length - 1}`;
}

export function bundleStatechartEdges(edges: readonly StatechartEdge[]): StatechartEdgeBundle[] {
  const groups = new Map<string, StatechartEdge[]>();
  for (const edge of edges) {
    const key = `${edge.sourceId}->${edge.targetId}`;
    const existing = groups.get(key);
    if (existing) {
      existing.push(edge);
    } else {
      groups.set(key, [edge]);
    }
  }

  const bundles: StatechartEdgeBundle[] = [];
  for (const [key, groupEdges] of groups.entries()) {
    const first = groupEdges[0];
    if (!first) {
      continue;
    }
    bundles.push({
      key,
      sourceId: first.sourceId,
      targetId: first.targetId,
      isSelfLoop: first.sourceId === first.targetId,
      primaryFamily: getPrimaryFamily(groupEdges),
      edges: groupEdges,
      label: formatBundleLabel(groupEdges),
    });
  }
  return bundles;
}

function rectCenter(r: StatechartRect): { x: number; y: number } {
  return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
}

function pickBorderPoint(
  rect: StatechartRect,
  towardX: number,
  towardY: number
): { x: number; y: number } {
  const cx = rect.x + rect.width / 2;
  const cy = rect.y + rect.height / 2;
  const dx = towardX - cx;
  const dy = towardY - cy;
  if (dx === 0 && dy === 0) {
    return { x: cx, y: rect.y };
  }
  const halfW = rect.width / 2;
  const halfH = rect.height / 2;
  const scaleX = dx !== 0 ? Math.abs(halfW / dx) : Number.POSITIVE_INFINITY;
  const scaleY = dy !== 0 ? Math.abs(halfH / dy) : Number.POSITIVE_INFINITY;
  const scale = Math.min(scaleX, scaleY);
  return { x: cx + dx * scale, y: cy + dy * scale };
}

export function buildEdgePath(
  sourceRect: StatechartRect,
  targetRect: StatechartRect,
  sourceId: string,
  targetId: string,
  pairIndex = 0,
  pairCount = 1,
  hasReverse = false
): StatechartEdgePath {
  if (sourceId === targetId) {
    const lift = 28 + pairIndex * 16;
    const reach = 32 + pairIndex * 14;
    const x1 = sourceRect.x + sourceRect.width - Math.min(36, sourceRect.width * 0.25);
    const y1 = sourceRect.y;
    const x2 = sourceRect.x + sourceRect.width;
    const y2 = sourceRect.y + Math.min(26, sourceRect.height * 0.35);
    const c1x = x1 + reach * 0.35;
    const c1y = y1 - lift;
    const c2x = x2 + reach;
    const c2y = y2 - lift * 0.65;
    const labelX = 0.125 * x1 + 0.375 * c1x + 0.375 * c2x + 0.125 * x2;
    const labelY = 0.125 * y1 + 0.375 * c1y + 0.375 * c2y + 0.125 * y2 - 6;
    return {
      d: `M ${x1.toFixed(1)} ${y1.toFixed(1)} C ${c1x.toFixed(1)} ${c1y.toFixed(1)}, ${c2x.toFixed(1)} ${c2y.toFixed(1)}, ${x2.toFixed(1)} ${y2.toFixed(1)}`,
      labelX,
      labelY,
    };
  }

  const sc = rectCenter(sourceRect);
  const tc = rectCenter(targetRect);

  const isSourceContainerOfTarget =
    sourceRect.x <= targetRect.x &&
    sourceRect.y <= targetRect.y &&
    sourceRect.x + sourceRect.width >= targetRect.x + targetRect.width &&
    sourceRect.y + sourceRect.height >= targetRect.y + targetRect.height;

  const isTargetContainerOfSource =
    targetRect.x <= sourceRect.x &&
    targetRect.y <= sourceRect.y &&
    targetRect.x + targetRect.width >= sourceRect.x + sourceRect.width &&
    targetRect.y + targetRect.height >= sourceRect.y + sourceRect.height;

  let start: { x: number; y: number };
  let end: { x: number; y: number };

  if (isSourceContainerOfTarget) {
    start = { x: tc.x, y: sourceRect.y + 42 };
    end = { x: tc.x, y: targetRect.y };
  } else if (isTargetContainerOfSource) {
    start = { x: sc.x, y: sourceRect.y };
    end = { x: sc.x, y: targetRect.y + 42 };
  } else {
    start = pickBorderPoint(sourceRect, tc.x, tc.y);
    end = pickBorderPoint(targetRect, sc.x, sc.y);
  }

  const dx = end.x - start.x;
  const dy = end.y - start.y;
  const dist = Math.hypot(dx, dy) || 1;
  const nx = -dy / dist;
  const ny = dx / dist;

  const spreadIndex = pairIndex - (pairCount - 1) / 2;
  const baseBow = hasReverse ? 22 : Math.min(18, dist * 0.08);
  const offset = spreadIndex * 18 + (hasReverse ? baseBow : dist > 320 ? baseBow : 0);

  const midX = (start.x + end.x) / 2 + nx * offset;
  const midY = (start.y + end.y) / 2 + ny * offset;

  const labelX = 0.25 * start.x + 0.5 * midX + 0.25 * end.x;
  const labelY = 0.25 * start.y + 0.5 * midY + 0.25 * end.y;

  return {
    d: `M ${start.x.toFixed(1)} ${start.y.toFixed(1)} Q ${midX.toFixed(1)} ${midY.toFixed(1)}, ${end.x.toFixed(1)} ${end.y.toFixed(1)}`,
    labelX,
    labelY,
  };
}
