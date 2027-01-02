import type { WorkerClientRecord, WorkerClientRole } from "../api";

export type ConnectedWorkerRoleCounts = Record<WorkerClientRole, number>;

export function countConnectedWorkersByRole(
  workers: readonly Pick<WorkerClientRecord, "connected" | "role">[]
): ConnectedWorkerRoleCounts {
  const counts: ConnectedWorkerRoleCounts = {
    builder: 0,
    reviewer: 0,
    triage: 0,
  };
  for (const worker of workers) {
    if (worker.connected === true) {
      counts[worker.role] += 1;
    }
  }
  return counts;
}
