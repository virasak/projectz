import type { WorkItemStatus } from "./types";

export interface DagEdge {
  blockerId: string;
  blockedId: string;
}

export type DagNodeInput = string | { id: string; status?: WorkItemStatus };

export interface DagMetrics {
  layers: Record<string, number>;
  criticalPathIds: string[];
  unlockImpact: Record<string, number>;
}

/**
 * Returns true if adding `blockerId -> blockedId` creates a cycle (including a self-loop).
 */
export function wouldCreateCycle(
  edges: readonly DagEdge[],
  blockerId: string,
  blockedId: string
): boolean {
  if (blockerId === blockedId) {
    return true;
  }

  const adj = new Map<string, string[]>();
  for (const edge of edges) {
    const list = adj.get(edge.blockerId);
    if (list) {
      list.push(edge.blockedId);
    } else {
      adj.set(edge.blockerId, [edge.blockedId]);
    }
  }

  const visited = new Set<string>();
  const stack: string[] = [blockedId];
  while (stack.length > 0) {
    const current = stack.pop();
    if (!current || visited.has(current)) {
      continue;
    }
    if (current === blockerId) {
      return true;
    }
    visited.add(current);
    const neighbors = adj.get(current);
    if (neighbors) {
      for (const next of neighbors) {
        if (!visited.has(next)) {
          stack.push(next);
        }
      }
    }
  }

  return false;
}

/**
 * Computes topological layer depth, longest critical path, and transitive unlock impact per node.
 */
export function computeDagMetrics(
  nodes: readonly DagNodeInput[],
  edges: readonly DagEdge[]
): DagMetrics {
  const nodeIds: string[] = [];
  const nodeSet = new Set<string>();
  for (const node of nodes) {
    const id = typeof node === "string" ? node : node.id;
    if (!nodeSet.has(id)) {
      nodeSet.add(id);
      nodeIds.push(id);
    }
  }

  const adj = new Map<string, string[]>();
  const inDegree = new Map<string, number>();
  for (const id of nodeIds) {
    adj.set(id, []);
    inDegree.set(id, 0);
  }

  const seenEdges = new Set<string>();
  for (const edge of edges) {
    if (edge.blockerId === edge.blockedId) {
      continue;
    }
    if (!nodeSet.has(edge.blockerId) || !nodeSet.has(edge.blockedId)) {
      continue;
    }
    const edgeKey = `${edge.blockerId}\0${edge.blockedId}`;
    if (seenEdges.has(edgeKey)) {
      continue;
    }
    seenEdges.add(edgeKey);
    adj.get(edge.blockerId)?.push(edge.blockedId);
    inDegree.set(edge.blockedId, (inDegree.get(edge.blockedId) ?? 0) + 1);
  }

  const queue: string[] = [];
  for (const id of nodeIds) {
    if ((inDegree.get(id) ?? 0) === 0) {
      queue.push(id);
    }
  }

  const topoOrder: string[] = [];
  let head = 0;
  while (head < queue.length) {
    const u = queue[head++];
    if (!u) {
      continue;
    }
    topoOrder.push(u);
    for (const v of adj.get(u) ?? []) {
      const nextDegree = (inDegree.get(v) ?? 0) - 1;
      inDegree.set(v, nextDegree);
      if (nextDegree === 0) {
        queue.push(v);
      }
    }
  }

  const layers: Record<string, number> = {};
  const parent: Record<string, string | null> = {};
  for (const id of nodeIds) {
    layers[id] = 0;
    parent[id] = null;
  }

  for (const u of topoOrder) {
    const uLayer = layers[u] ?? 0;
    for (const v of adj.get(u) ?? []) {
      const vLayer = layers[v] ?? 0;
      if (uLayer + 1 > vLayer) {
        layers[v] = uLayer + 1;
        parent[v] = u;
      }
    }
  }

  let bestEnd: string | null = null;
  let bestDepth = -1;
  for (const id of nodeIds) {
    const depth = layers[id] ?? 0;
    if (depth > bestDepth) {
      bestDepth = depth;
      bestEnd = id;
    }
  }

  const criticalPathIds: string[] = [];
  let cursor = bestEnd;
  const pathGuard = new Set<string>();
  while (cursor && !pathGuard.has(cursor)) {
    pathGuard.add(cursor);
    criticalPathIds.push(cursor);
    cursor = parent[cursor] ?? null;
  }
  criticalPathIds.reverse();

  const reachableMap = new Map<string, Set<string>>();
  for (const id of nodeIds) {
    reachableMap.set(id, new Set<string>());
  }
  for (let i = topoOrder.length - 1; i >= 0; i--) {
    const u = topoOrder[i];
    if (!u) {
      continue;
    }
    const uReachable = reachableMap.get(u);
    if (!uReachable) {
      continue;
    }
    for (const v of adj.get(u) ?? []) {
      uReachable.add(v);
      const vReachable = reachableMap.get(v);
      if (vReachable) {
        for (const w of vReachable) {
          uReachable.add(w);
        }
      }
    }
  }

  const unlockImpact: Record<string, number> = {};
  for (const id of nodeIds) {
    unlockImpact[id] = reachableMap.get(id)?.size ?? 0;
  }

  return {
    layers,
    criticalPathIds,
    unlockImpact,
  };
}
