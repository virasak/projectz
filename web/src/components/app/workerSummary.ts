import type { WorkerClientRecord, WorkerClientsResponse } from "../../api";
import { countConnectedWorkersByRole } from "../../lib/workerCounts";

export type WorkerClientsSnapshot = Pick<
  WorkerClientsResponse,
  "dispatchPaused" | "connectedCount" | "busyCount"
> & {
  workers: readonly Pick<WorkerClientRecord, "connected" | "role">[];
};

export interface WorkerSummary {
  connectedWorkers: number;
  dispatchPaused: boolean;
  workersLabel: string;
  workersAriaLabel: string;
}

export function formatWorkerSummary(wc: WorkerClientsSnapshot | null | undefined): WorkerSummary {
  const dispatchPaused = wc?.dispatchPaused === true;
  const connectedWorkers = wc?.connectedCount ?? 0;
  const busyWorkers = wc?.busyCount ?? 0;
  const {
    builder: connectedBuilders,
    reviewer: connectedReviewers,
    pm: connectedPms,
  } = countConnectedWorkersByRole(wc?.workers ?? []);
  const workersUnit = connectedWorkers === 1 ? "Worker" : "Workers";
  const baseWorkersLabel =
    connectedPms > 0
      ? busyWorkers > 0
        ? `${connectedWorkers} ${workersUnit} (${connectedBuilders}B/${connectedReviewers}R/${connectedPms}P · ${busyWorkers} busy)`
        : `${connectedWorkers} ${workersUnit} (${connectedBuilders}B/${connectedReviewers}R/${connectedPms}P)`
      : connectedReviewers > 0
        ? busyWorkers > 0
          ? `${connectedWorkers} ${workersUnit} (${connectedBuilders}B/${connectedReviewers}R · ${busyWorkers} busy)`
          : `${connectedWorkers} ${workersUnit} (${connectedBuilders}B/${connectedReviewers}R)`
        : busyWorkers > 0
          ? `${connectedWorkers} ${workersUnit} (${busyWorkers} busy)`
          : `${connectedWorkers} ${workersUnit}`;
  const baseWorkersAriaLabel =
    connectedPms > 0
      ? `${connectedWorkers} ${workersUnit} (${connectedBuilders} builder, ${connectedReviewers} reviewer, ${connectedPms} PM) — view in Telemetry`
      : connectedReviewers > 0
        ? `${connectedWorkers} ${workersUnit} (${connectedBuilders} builder, ${connectedReviewers} reviewer) — view in Telemetry`
        : `${baseWorkersLabel} — view in Telemetry`;
  const workersLabel = dispatchPaused ? `Paused · ${baseWorkersLabel}` : baseWorkersLabel;
  const workersAriaLabel = dispatchPaused
    ? `Dispatch paused — ${baseWorkersAriaLabel}`
    : baseWorkersAriaLabel;
  return { connectedWorkers, dispatchPaused, workersLabel, workersAriaLabel };
}
