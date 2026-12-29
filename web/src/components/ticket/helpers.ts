import { ALL_WORK_ITEM_STATUSES } from "../../../../src/domain/state-machine";
import type { ApprovalGateRecord, ReviewFinding, WorkItemDetail, WorkItemStatus } from "../../api";
import type { SegmentedOption } from "../ui/SegmentedControl";
import type { SelectOption } from "../ui/Select";

export type SpecViewMode = "rendered" | "raw";

export interface TicketEditorState {
  specMode: SpecViewMode;
  editing: boolean;
  title: string;
  spec: string;
  criteria: string;
  touched: {
    title: boolean;
    spec: boolean;
  };
}

export interface TicketMetadataDraftState {
  lane: string;
  labels: string;
}

export const SPEC_MODE_OPTIONS: readonly SegmentedOption<SpecViewMode>[] = [
  { value: "rendered", label: "Rendered" },
  { value: "raw", label: "Raw" },
];

export const PRIORITY_OPTIONS: readonly SelectOption[] = [
  { value: "0", label: "P0 — Critical" },
  { value: "1", label: "P1 — High" },
  { value: "2", label: "P2 — Normal" },
  { value: "3", label: "P3 — Low" },
  { value: "4", label: "P4 — Backlog" },
];

export const GATE_STATUS_STYLE: Record<ApprovalGateRecord["status"], WorkItemStatus> = {
  approved: "done",
  rejected: "quarantined",
  pending: "awaiting_human_approval",
};

export function isWorkItemStatus(value: string): value is WorkItemStatus {
  return ALL_WORK_ITEM_STATUSES.some((status) => status === value);
}

export function groupReviewFindings(detail: WorkItemDetail): {
  findingsByVerdictId: Map<string, ReviewFinding[]>;
  ungroupedFindings: ReviewFinding[];
} {
  const verdictIds = new Set(detail.reviewVerdicts.map((v) => v.id));
  const findingsByVerdictId = new Map<string, ReviewFinding[]>();
  const ungroupedFindings: ReviewFinding[] = [];

  for (const finding of detail.reviewFindings) {
    if (finding.verdictId && verdictIds.has(finding.verdictId)) {
      const bucket = findingsByVerdictId.get(finding.verdictId);
      if (bucket) {
        bucket.push(finding);
      } else {
        findingsByVerdictId.set(finding.verdictId, [finding]);
      }
    } else {
      ungroupedFindings.push(finding);
    }
  }

  return { findingsByVerdictId, ungroupedFindings };
}
