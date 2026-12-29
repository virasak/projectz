import { z } from "zod";
import { shortSha } from "./event-lines";
import {
  GateStatusSchema,
  GateTypeSchema,
  ReviewGateVerdictSchema,
  ReviewSeveritySchema,
  ReviewVerdictSchema,
  WorkItemStatusSchema,
} from "./schemas";
import type { WorkItemStateMeta } from "./state-machine";
import type {
  AgentCheckpoint,
  ApprovalGateRecord,
  ProjectEventRecord,
  PullRequestLinkRecord,
  ReviewFinding,
  ReviewVerdictRecord,
  WorkItemRecord,
  WorkItemStatus,
} from "./types";

export const TRAJECTORY_EVENT_TYPES = [
  "work_item_created",
  "work_item_transitioned",
  "work_item_updated",
  "lease_claimed",
  "lease_expired",
  "checkpoint_saved",
  "review_submitted",
  "review_verdict_recorded",
  "review_finding_recorded",
  "external_wait_paused",
  "external_wait_resumed",
  "approval_requested",
  "approval_decided",
  "quarantine_reset",
  "pr_event",
] as const;

export type TrajectoryEventType = (typeof TRAJECTORY_EVENT_TYPES)[number];

export type TrajectoryDetailKind =
  | "checkpoint"
  | "review_verdict"
  | "review_finding"
  | "approval_gate"
  | "external_wait"
  | "lease_expiry"
  | "quarantine_reset"
  | "pr_event";

export type TrajectoryTone = WorkItemStateMeta["tone"];

export interface TrajectoryDetailItem {
  id: string;
  kind: TrajectoryDetailKind;
  timestamp: string;
  title: string;
  subtitle: string | null;
  badge: string | null;
  actorId: string | null;
  meta: string[];
  tone: TrajectoryTone;
}

export interface TrajectoryVisit {
  index: number;
  stepNumber: number;
  status: WorkItemStatus;
  visitNumber: number;
  isStart: boolean;
  isCurrent: boolean;
  isTerminal: boolean;
  enteredAt: string;
  exitedAt: string | null;
  durationMs: number | null;
  durationLabel: string;
  actors: string[];
  triggerEventType: string | null;
  triggerLabel: string;
  reason: string | null;
  eventCount: number;
  details: TrajectoryDetailItem[];
  hasInferredEntry: boolean;
}

export interface WorkItemTrajectory {
  visits: TrajectoryVisit[];
  stepCount: number;
  startedAt: string;
  endedAt: string | null;
  totalDurationMs: number;
  totalDurationLabel: string;
  isTerminal: boolean;
  hasReworkLoop: boolean;
  reentryCount: number;
  isPartialHistory: boolean;
}

export interface BuildWorkItemTrajectoryInput {
  workItem: Pick<
    WorkItemRecord,
    "id" | "status" | "createdAt" | "updatedAt" | "externalWait" | "activeLeaseActorId"
  >;
  events: readonly ProjectEventRecord[];
  checkpoints?: readonly AgentCheckpoint[];
  reviewVerdicts?: readonly ReviewVerdictRecord[];
  reviewFindings?: readonly ReviewFinding[];
  approvalGates?: readonly ApprovalGateRecord[];
  pullRequests?: readonly PullRequestLinkRecord[];
  nowMs?: number;
}

const TRAJECTORY_EVENT_TYPE_SET: ReadonlySet<string> = new Set(TRAJECTORY_EVENT_TYPES);

// `.catch(undefined)` prevents a single malformed field in historical payloads from hiding valid transitions.
const optString = z.string().optional().catch(undefined);
const optNumber = z.number().finite().optional().catch(undefined);
const optBoolean = z.boolean().optional().catch(undefined);
const optStatus = WorkItemStatusSchema.optional().catch(undefined);

const CreatedPayloadSchema = z.object({
  status: optStatus,
});

const TransitionedPayloadSchema = z.object({
  fromStatus: optStatus,
  toStatus: optStatus,
  reason: optString,
  actorId: optString,
});

const UpdatedPayloadSchema = z.object({
  status: optStatus,
  actorId: optString,
});

const LeaseClaimedPayloadSchema = z.object({
  actorId: optString,
  fencingToken: optNumber,
});

const LeaseExpiredPayloadSchema = z.object({
  toStatus: optStatus,
  attemptsUsed: optNumber,
  fencingToken: optNumber,
});

const CheckpointSavedPayloadSchema = z.object({
  status: optStatus,
  actorId: optString,
  checkpointId: optString,
  fencingToken: optNumber,
  turnsUsed: optNumber,
  costUsdUsed: optNumber,
});

const ReviewSubmittedPayloadSchema = z.object({
  status: optStatus,
  gateId: optString,
  actorId: optString,
});

const ReviewVerdictPayloadSchema = z.object({
  status: optStatus,
  actorId: optString,
  verdictId: optString,
  focus: optString,
  isAdvisory: optBoolean,
  verdict: ReviewGateVerdictSchema.optional().catch(undefined),
  reviewedSha: optString,
});

const ReviewFindingPayloadSchema = z.object({
  status: optStatus,
  actorId: optString,
  findingId: optString,
  verdict: ReviewVerdictSchema.optional().catch(undefined),
  severity: ReviewSeveritySchema.optional().catch(undefined),
});

const ExternalWaitPausedPayloadSchema = z.object({
  actorId: optString,
  externalRef: optString,
  checkCommand: optString,
});

const ExternalWaitResumedPayloadSchema = z.object({
  actorId: optString,
  externalRef: optString,
  outcome: optString,
});

const ApprovalRequestedPayloadSchema = z.object({
  gateId: optString,
  gateType: GateTypeSchema.optional().catch(undefined),
  actorId: optString,
});

const ApprovalDecidedPayloadSchema = z.object({
  status: optStatus,
  gateId: optString,
  decision: GateStatusSchema.optional().catch(undefined),
  actorId: optString,
});

const QuarantineResetPayloadSchema = z.object({
  actorId: optString,
});

const PrEventPayloadSchema = z.object({
  prNumber: optNumber,
  action: optString,
  reviewState: optString,
  headSha: optString,
  authorLogin: optString,
  detail: optString,
});

const TRIGGER_LABELS: Record<TrajectoryEventType, string> = {
  work_item_created: "Created",
  work_item_transitioned: "Transitioned",
  work_item_updated: "Updated",
  lease_claimed: "Lease claimed",
  lease_expired: "Lease expired",
  checkpoint_saved: "Checkpoint saved",
  review_submitted: "Submitted for review",
  review_verdict_recorded: "Review verdict",
  review_finding_recorded: "Review finding",
  external_wait_paused: "Paused (external)",
  external_wait_resumed: "Resumed (external)",
  approval_requested: "Approval requested",
  approval_decided: "Approval decided",
  quarantine_reset: "Quarantine reset",
  pr_event: "PR event",
};

const MAX_SUBTITLE_CHARS = 200;

interface MutableVisit {
  status: WorkItemStatus;
  visitNumber: number;
  enteredAt: string;
  enteredMs: number;
  actors: string[];
  actorSet: Set<string>;
  triggerEventType: string | null;
  triggerLabel: string;
  reason: string | null;
  eventCount: number;
  details: TrajectoryDetailItem[];
  detailKeys: Set<string>;
  hasInferredEntry: boolean;
}

interface ParsedTrajectoryEvent {
  fromStatus: WorkItemStatus | null;
  targetStatus: WorkItemStatus | null;
  actorId: string | null;
  reason: string | null;
  detail: TrajectoryDetailItem | null;
  matchedCheckpointId?: string;
  matchedVerdictId?: string;
  matchedFindingId?: string;
  matchedGateId?: string;
}

function isTrajectoryEventType(eventType: string): eventType is TrajectoryEventType {
  return TRAJECTORY_EVENT_TYPE_SET.has(eventType);
}

function isTerminalStatus(status: WorkItemStatus): boolean {
  return status === "done" || status === "canceled";
}

function parseTimestampMs(iso: string): number {
  const parsed = Date.parse(iso);
  return Number.isFinite(parsed) ? parsed : 0;
}

function nonEmpty(value: string | null | undefined): string | null {
  if (!value) {
    return null;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function truncateText(text: string, maxChars = MAX_SUBTITLE_CHARS): string {
  const trimmed = text.trim();
  if (trimmed.length <= maxChars) {
    return trimmed;
  }
  return `${trimmed.slice(0, maxChars - 1).trimEnd()}…`;
}

function formatCostDelta(costUsd: number): string {
  if (costUsd >= 0.01) {
    return `+$${costUsd.toFixed(2)}`;
  }
  return `+$${costUsd.toFixed(4)}`;
}

export function formatDurationMs(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) {
    return "0s";
  }
  if (ms < 1000) {
    return "< 1s";
  }
  const totalSeconds = Math.floor(ms / 1000);
  if (ms < 60_000) {
    return `${totalSeconds}s`;
  }
  const totalMinutes = Math.floor(totalSeconds / 60);
  if (ms < 3_600_000) {
    const s = totalSeconds % 60;
    return s === 0 ? `${totalMinutes}m` : `${totalMinutes}m ${s}s`;
  }
  const totalHours = Math.floor(totalMinutes / 60);
  if (ms < 86_400_000) {
    const m = totalMinutes % 60;
    return m === 0 ? `${totalHours}h` : `${totalHours}h ${m}m`;
  }
  const days = Math.floor(totalHours / 24);
  const h = totalHours % 24;
  return h === 0 ? `${days}d` : `${days}d ${h}h`;
}

function buildCheckpointDetail(
  cp: AgentCheckpoint,
  overrideTimestamp?: string
): TrajectoryDetailItem {
  const meta: string[] = [];
  const branch = nonEmpty(cp.gitBranch);
  if (branch) {
    meta.push(branch);
  }
  const headSha = nonEmpty(cp.gitHeadSha);
  if (headSha) {
    meta.push(shortSha(headSha));
  }
  if (cp.turnsUsedDelta > 0) {
    meta.push(`+${cp.turnsUsedDelta} turns`);
  }
  if (cp.costUsdDelta > 0) {
    meta.push(formatCostDelta(cp.costUsdDelta));
  }
  if (cp.filesTouched.length > 0) {
    meta.push(`${cp.filesTouched.length} ${cp.filesTouched.length === 1 ? "file" : "files"}`);
  }

  return {
    id: cp.id,
    kind: "checkpoint",
    timestamp: overrideTimestamp ?? cp.createdAt,
    title: nonEmpty(cp.summary) ?? "Checkpoint saved",
    subtitle: nonEmpty(cp.nextStep) ? `Next: ${truncateText(cp.nextStep)}` : null,
    badge: `token #${cp.fencingToken}`,
    actorId: nonEmpty(cp.actorId),
    meta,
    tone: "active",
  };
}

function verdictTone(verdict: string | undefined): TrajectoryTone {
  if (verdict === "pass") {
    return "done";
  }
  if (verdict === "block") {
    return "approval";
  }
  if (verdict === "error") {
    return "danger";
  }
  return "review";
}

function buildVerdictDetail(
  record: ReviewVerdictRecord,
  overrideTimestamp?: string
): TrajectoryDetailItem {
  const meta: string[] = [];
  if (nonEmpty(record.reviewedSha)) {
    meta.push(shortSha(record.reviewedSha));
  }
  const provider = nonEmpty(record.provider);
  const model = nonEmpty(record.model);
  if (provider && model) {
    meta.push(`${provider}/${model}`);
  } else if (model) {
    meta.push(model);
  } else if (provider) {
    meta.push(provider);
  }

  return {
    id: record.id,
    kind: "review_verdict",
    timestamp: overrideTimestamp ?? record.createdAt,
    title: `Verdict: ${record.verdict.toUpperCase()} (${record.focus})`,
    subtitle: nonEmpty(record.summary) ? truncateText(record.summary) : nonEmpty(record.errorMessage),
    badge: record.isAdvisory ? "advisory" : "required",
    actorId: nonEmpty(record.actorId),
    meta,
    tone: verdictTone(record.verdict),
  };
}

function severityTone(severity: string | undefined): TrajectoryTone {
  if (severity === "critical" || severity === "error") {
    return "danger";
  }
  if (severity === "warning") {
    return "approval";
  }
  return "review";
}

function buildFindingDetail(
  record: ReviewFinding,
  overrideTimestamp?: string
): TrajectoryDetailItem {
  const meta: string[] = [];
  const filePath = nonEmpty(record.filePath);
  if (filePath) {
    meta.push(
      record.lineNumber !== null ? `${filePath}:${record.lineNumber}` : filePath
    );
  }
  const ruleName = nonEmpty(record.ruleName);
  if (ruleName) {
    meta.push(ruleName);
  }

  return {
    id: record.id,
    kind: "review_finding",
    timestamp: overrideTimestamp ?? record.createdAt,
    title: `${record.severity.toUpperCase()} finding (${record.verdict.replaceAll("_", " ")})`,
    subtitle: nonEmpty(record.body) ? truncateText(record.body) : null,
    badge: record.severity,
    actorId: nonEmpty(record.actorId),
    meta,
    tone: severityTone(record.severity),
  };
}

function gateTone(status: string): TrajectoryTone {
  if (status === "approved") {
    return "done";
  }
  if (status === "rejected") {
    return "danger";
  }
  return "approval";
}

function buildApprovalGateDetail(
  gate: ApprovalGateRecord,
  action: "requested" | "decided" | null,
  overrideTimestamp?: string
): TrajectoryDetailItem {
  const id = action ? `${gate.id}:${action}` : gate.id;
  const labelAction = action ?? gate.status;
  const badge =
    action === "requested"
      ? "pending"
      : gate.status;
  const subtitle =
    action === "decided"
      ? nonEmpty(gate.decisionNote) ?? nonEmpty(gate.reason)
      : nonEmpty(gate.reason) ?? nonEmpty(gate.decisionNote);
  const actorId =
    action === "decided"
      ? nonEmpty(gate.decidedBy) ?? nonEmpty(gate.requestedBy)
      : action === "requested"
        ? nonEmpty(gate.requestedBy)
        : nonEmpty(gate.decidedBy) ?? nonEmpty(gate.requestedBy);

  return {
    id,
    kind: "approval_gate",
    timestamp: overrideTimestamp ?? (action === "decided" ? (gate.decidedAt ?? gate.createdAt) : gate.createdAt),
    title: `${gate.gateType} gate (${labelAction})`,
    subtitle: subtitle ? truncateText(subtitle) : null,
    badge,
    actorId,
    meta: [],
    tone: gateTone(badge),
  };
}

function prEventTone(action: string): TrajectoryTone {
  const normalized = action.toLowerCase();
  if (normalized === "merged" || normalized === "checks_success" || normalized === "approved") {
    return "done";
  }
  if (normalized === "checks_failed" || normalized === "closed") {
    return "danger";
  }
  if (normalized === "requests_changes" || normalized === "changes_requested") {
    return "approval";
  }
  return "neutral";
}

function parseTrajectoryEvent(
  event: ProjectEventRecord,
  eventType: TrajectoryEventType,
  checkpointsById: ReadonlyMap<string, AgentCheckpoint>,
  verdictsById: ReadonlyMap<string, ReviewVerdictRecord>,
  findingsById: ReadonlyMap<string, ReviewFinding>,
  gatesById: ReadonlyMap<string, ApprovalGateRecord>
): ParsedTrajectoryEvent {
  switch (eventType) {
    case "work_item_created": {
      const parsed = CreatedPayloadSchema.safeParse(event.payload);
      return {
        fromStatus: null,
        targetStatus: parsed.success ? (parsed.data.status ?? null) : null,
        actorId: null,
        reason: null,
        detail: null,
      };
    }
    case "work_item_transitioned": {
      const parsed = TransitionedPayloadSchema.safeParse(event.payload);
      return {
        fromStatus: parsed.success ? (parsed.data.fromStatus ?? null) : null,
        targetStatus: parsed.success ? (parsed.data.toStatus ?? null) : null,
        actorId: parsed.success ? nonEmpty(parsed.data.actorId) : null,
        reason: parsed.success ? nonEmpty(parsed.data.reason) : null,
        detail: null,
      };
    }
    case "work_item_updated": {
      const parsed = UpdatedPayloadSchema.safeParse(event.payload);
      return {
        fromStatus: null,
        targetStatus: parsed.success ? (parsed.data.status ?? null) : null,
        actorId: parsed.success ? nonEmpty(parsed.data.actorId) : null,
        reason: null,
        detail: null,
      };
    }
    case "lease_claimed": {
      const parsed = LeaseClaimedPayloadSchema.safeParse(event.payload);
      return {
        fromStatus: null,
        targetStatus: "leased",
        actorId: parsed.success ? nonEmpty(parsed.data.actorId) : null,
        reason: null,
        detail: null,
      };
    }
    case "lease_expired": {
      const parsed = LeaseExpiredPayloadSchema.safeParse(event.payload);
      const toStatus = parsed.success ? (parsed.data.toStatus ?? null) : null;
      const attemptsUsed = parsed.success ? parsed.data.attemptsUsed : undefined;
      const fencingToken = parsed.success ? parsed.data.fencingToken : undefined;
      const meta: string[] = [];
      if (fencingToken !== undefined) {
        meta.push(`token #${fencingToken}`);
      }
      return {
        fromStatus: null,
        targetStatus: toStatus,
        actorId: null,
        reason: null,
        detail: {
          id: `${event.seq}`,
          kind: "lease_expiry",
          timestamp: event.createdAt,
          title:
            attemptsUsed !== undefined
              ? `Lease expired (attempt ${attemptsUsed})`
              : "Lease expired",
          subtitle: toStatus ? `Moved to ${toStatus}` : null,
          badge: toStatus,
          actorId: null,
          meta,
          tone: toStatus === "quarantined" ? "danger" : "approval",
        },
      };
    }
    case "checkpoint_saved": {
      const parsed = CheckpointSavedPayloadSchema.safeParse(event.payload);
      const checkpointId = parsed.success ? nonEmpty(parsed.data.checkpointId) : null;
      const actorId = parsed.success ? nonEmpty(parsed.data.actorId) : null;
      const status = parsed.success ? (parsed.data.status ?? null) : null;
      const matched = checkpointId ? checkpointsById.get(checkpointId) : undefined;

      const detail: TrajectoryDetailItem = matched
        ? buildCheckpointDetail(matched, event.createdAt)
        : {
            id: checkpointId ?? `seq-${event.seq}`,
            kind: "checkpoint",
            timestamp: event.createdAt,
            title: "Checkpoint saved",
            subtitle: null,
            badge:
              parsed.success && parsed.data.fencingToken !== undefined
                ? `token #${parsed.data.fencingToken}`
                : null,
            actorId,
            meta: [],
            tone: "active",
          };

      return {
        fromStatus: null,
        targetStatus: status,
        actorId: actorId ?? nonEmpty(matched?.actorId),
        reason: null,
        detail,
        matchedCheckpointId: matched?.id,
      };
    }
    case "review_submitted": {
      const parsed = ReviewSubmittedPayloadSchema.safeParse(event.payload);
      const gateId = parsed.success ? nonEmpty(parsed.data.gateId) : null;
      const matchedGate = gateId ? gatesById.get(gateId) : undefined;
      return {
        fromStatus: null,
        targetStatus: parsed.success ? (parsed.data.status ?? null) : null,
        actorId: parsed.success ? nonEmpty(parsed.data.actorId) : null,
        reason: null,
        detail: matchedGate
          ? buildApprovalGateDetail(matchedGate, "requested", event.createdAt)
          : null,
        matchedGateId: matchedGate?.id,
      };
    }
    case "review_verdict_recorded": {
      const parsed = ReviewVerdictPayloadSchema.safeParse(event.payload);
      const verdictId = parsed.success ? nonEmpty(parsed.data.verdictId) : null;
      const actorId = parsed.success ? nonEmpty(parsed.data.actorId) : null;
      const status = parsed.success ? (parsed.data.status ?? null) : null;
      const matched = verdictId ? verdictsById.get(verdictId) : undefined;

      const fallbackVerdict = parsed.success ? parsed.data.verdict : undefined;
      const fallbackFocus = parsed.success ? nonEmpty(parsed.data.focus) : null;
      const fallbackSha = parsed.success ? nonEmpty(parsed.data.reviewedSha) : null;
      const fallbackAdvisory = parsed.success ? parsed.data.isAdvisory : undefined;

      const detail: TrajectoryDetailItem = matched
        ? buildVerdictDetail(matched, event.createdAt)
        : {
            id: verdictId ?? `seq-${event.seq}`,
            kind: "review_verdict",
            timestamp: event.createdAt,
            title: fallbackVerdict
              ? `Verdict: ${fallbackVerdict.toUpperCase()}${fallbackFocus ? ` (${fallbackFocus})` : ""}`
              : "Review verdict recorded",
            subtitle: null,
            badge:
              fallbackAdvisory === undefined
                ? null
                : fallbackAdvisory
                  ? "advisory"
                  : "required",
            actorId,
            meta: fallbackSha ? [shortSha(fallbackSha)] : [],
            tone: verdictTone(fallbackVerdict),
          };

      return {
        fromStatus: null,
        targetStatus: status,
        actorId: actorId ?? nonEmpty(matched?.actorId),
        reason: null,
        detail,
        matchedVerdictId: matched?.id,
      };
    }
    case "review_finding_recorded": {
      const parsed = ReviewFindingPayloadSchema.safeParse(event.payload);
      const findingId = parsed.success ? nonEmpty(parsed.data.findingId) : null;
      const actorId = parsed.success ? nonEmpty(parsed.data.actorId) : null;
      const status = parsed.success ? (parsed.data.status ?? null) : null;
      const matched = findingId ? findingsById.get(findingId) : undefined;

      const fallbackSeverity = parsed.success ? parsed.data.severity : undefined;
      const fallbackVerdict = parsed.success ? parsed.data.verdict : undefined;

      const detail: TrajectoryDetailItem = matched
        ? buildFindingDetail(matched, event.createdAt)
        : {
            id: findingId ?? `seq-${event.seq}`,
            kind: "review_finding",
            timestamp: event.createdAt,
            title: fallbackSeverity
              ? `${fallbackSeverity.toUpperCase()} finding${fallbackVerdict ? ` (${fallbackVerdict.replaceAll("_", " ")})` : ""}`
              : fallbackVerdict
                ? `Review finding (${fallbackVerdict.replaceAll("_", " ")})`
                : "Review finding recorded",
            subtitle: null,
            badge: fallbackSeverity ?? null,
            actorId,
            meta: [],
            tone: severityTone(fallbackSeverity),
          };

      return {
        fromStatus: null,
        targetStatus: status,
        actorId: actorId ?? nonEmpty(matched?.actorId),
        reason: null,
        detail,
        matchedFindingId: matched?.id,
      };
    }
    case "external_wait_paused": {
      const parsed = ExternalWaitPausedPayloadSchema.safeParse(event.payload);
      const actorId = parsed.success ? nonEmpty(parsed.data.actorId) : null;
      const externalRef = parsed.success ? nonEmpty(parsed.data.externalRef) : null;
      const checkCommand = parsed.success ? nonEmpty(parsed.data.checkCommand) : null;
      return {
        fromStatus: null,
        targetStatus: "awaiting_external",
        actorId,
        reason: null,
        detail: {
          id: `${event.seq}:paused`,
          kind: "external_wait",
          timestamp: event.createdAt,
          title: externalRef ? `Paused on ${externalRef}` : "Paused for external wait",
          subtitle: checkCommand ? `Check: ${truncateText(checkCommand)}` : null,
          badge: "paused",
          actorId,
          meta: [],
          tone: "review",
        },
      };
    }
    case "external_wait_resumed": {
      const parsed = ExternalWaitResumedPayloadSchema.safeParse(event.payload);
      const actorId = parsed.success ? nonEmpty(parsed.data.actorId) : null;
      const externalRef = parsed.success ? nonEmpty(parsed.data.externalRef) : null;
      const outcome = parsed.success ? nonEmpty(parsed.data.outcome) : null;
      return {
        fromStatus: null,
        targetStatus: "ready",
        actorId,
        reason: null,
        detail: {
          id: `${event.seq}:resumed`,
          kind: "external_wait",
          timestamp: event.createdAt,
          title: externalRef ? `Resumed from ${externalRef}` : "Resumed from external wait",
          subtitle: outcome ? truncateText(outcome) : null,
          badge: "resumed",
          actorId,
          meta: [],
          tone: "ready",
        },
      };
    }
    case "approval_requested": {
      const parsed = ApprovalRequestedPayloadSchema.safeParse(event.payload);
      const gateId = parsed.success ? nonEmpty(parsed.data.gateId) : null;
      const gateType = parsed.success ? parsed.data.gateType : undefined;
      const actorId = parsed.success ? nonEmpty(parsed.data.actorId) : null;
      const matched = gateId ? gatesById.get(gateId) : undefined;
      const detail: TrajectoryDetailItem = matched
        ? buildApprovalGateDetail(matched, "requested", event.createdAt)
        : {
            id: `${gateId ?? `seq-${event.seq}`}:requested`,
            kind: "approval_gate",
            timestamp: event.createdAt,
            title: `${gateType ?? "approval"} gate (requested)`,
            subtitle: null,
            badge: "pending",
            actorId,
            meta: [],
            tone: "approval",
          };
      return {
        fromStatus: null,
        targetStatus: null,
        actorId: actorId ?? nonEmpty(matched?.requestedBy),
        reason: null,
        detail,
        matchedGateId: matched?.id,
      };
    }
    case "approval_decided": {
      const parsed = ApprovalDecidedPayloadSchema.safeParse(event.payload);
      const gateId = parsed.success ? nonEmpty(parsed.data.gateId) : null;
      const decision = parsed.success ? parsed.data.decision : undefined;
      const status = parsed.success ? (parsed.data.status ?? null) : null;
      const actorId = parsed.success ? nonEmpty(parsed.data.actorId) : null;
      const matched = gateId ? gatesById.get(gateId) : undefined;
      const resolvedBadge = decision ?? matched?.status ?? "decided";
      const detail: TrajectoryDetailItem = matched
        ? buildApprovalGateDetail(matched, "decided", event.createdAt)
        : {
            id: `${gateId ?? `seq-${event.seq}`}:decided`,
            kind: "approval_gate",
            timestamp: event.createdAt,
            title: `approval gate (decided)`,
            subtitle: null,
            badge: resolvedBadge,
            actorId,
            meta: [],
            tone: gateTone(resolvedBadge),
          };
      return {
        fromStatus: null,
        targetStatus: status,
        actorId: actorId ?? nonEmpty(matched?.decidedBy),
        reason: null,
        detail,
        matchedGateId: matched?.id,
      };
    }
    case "quarantine_reset": {
      const parsed = QuarantineResetPayloadSchema.safeParse(event.payload);
      const actorId = parsed.success ? nonEmpty(parsed.data.actorId) : null;
      return {
        fromStatus: null,
        targetStatus: "ready",
        actorId,
        reason: null,
        detail: {
          id: `${event.seq}`,
          kind: "quarantine_reset",
          timestamp: event.createdAt,
          title: actorId ? `Quarantine reset by ${actorId}` : "Quarantine reset",
          subtitle: null,
          badge: "reset",
          actorId,
          meta: [],
          tone: "ready",
        },
      };
    }
    case "pr_event": {
      const parsed = PrEventPayloadSchema.safeParse(event.payload);
      const prNumber = parsed.success ? parsed.data.prNumber : undefined;
      const rawAction = parsed.success
        ? nonEmpty(parsed.data.action) ?? nonEmpty(parsed.data.reviewState)
        : null;
      const action = rawAction ?? "updated";
      const headSha = parsed.success ? nonEmpty(parsed.data.headSha) : null;
      const authorLogin = parsed.success ? nonEmpty(parsed.data.authorLogin) : null;
      const detail = parsed.success ? nonEmpty(parsed.data.detail) : null;
      const meta: string[] = [];
      if (headSha) {
        meta.push(shortSha(headSha));
      }
      return {
        fromStatus: null,
        targetStatus: null,
        actorId: authorLogin,
        reason: null,
        detail: {
          id: `${event.seq}`,
          kind: "pr_event",
          timestamp: event.createdAt,
          title: prNumber !== undefined ? `PR #${prNumber} ${action}` : `PR ${action}`,
          subtitle: detail ? truncateText(detail) : null,
          badge: action,
          actorId: authorLogin,
          meta,
          tone: prEventTone(action),
        },
      };
    }
  }
}

function addActor(visit: MutableVisit, actorId: string | null | undefined): void {
  const normalized = nonEmpty(actorId);
  if (!normalized || visit.actorSet.has(normalized)) {
    return;
  }
  visit.actorSet.add(normalized);
  visit.actors.push(normalized);
}

function addDetail(visit: MutableVisit, detail: TrajectoryDetailItem | null | undefined): void {
  if (!detail) {
    return;
  }
  const key = `${detail.kind}:${detail.id}`;
  if (visit.detailKeys.has(key)) {
    return;
  }
  visit.detailKeys.add(key);
  visit.details.push(detail);
}

function findVisitForTimestamp(
  visits: readonly MutableVisit[],
  timestampIso: string
): MutableVisit | undefined {
  const targetMs = parseTimestampMs(timestampIso);
  for (let i = visits.length - 1; i >= 0; i -= 1) {
    const candidate = visits[i];
    if (candidate && candidate.enteredMs <= targetMs) {
      return candidate;
    }
  }
  return visits[0];
}

export function buildWorkItemTrajectory(
  input: BuildWorkItemTrajectoryInput
): WorkItemTrajectory {
  const {
    workItem,
    events,
    checkpoints = [],
    reviewVerdicts = [],
    reviewFindings = [],
    approvalGates = [],
    nowMs = Date.now(),
  } = input;

  const checkpointsById = new Map(checkpoints.map((cp) => [cp.id, cp]));
  const verdictsById = new Map(reviewVerdicts.map((v) => [v.id, v]));
  const findingsById = new Map(reviewFindings.map((f) => [f.id, f]));
  const gatesById = new Map(approvalGates.map((g) => [g.id, g]));

  const matchedCheckpointIds = new Set<string>();
  const matchedVerdictIds = new Set<string>();
  const matchedFindingIds = new Set<string>();
  const matchedGateIds = new Set<string>();

  const filteredEvents = events
    .filter((event) => isTrajectoryEventType(event.eventType))
    .slice()
    .sort((a, b) => {
      if (a.seq !== b.seq) {
        return a.seq - b.seq;
      }
      return parseTimestampMs(a.createdAt) - parseTimestampMs(b.createdAt);
    });

  const visits: MutableVisit[] = [];
  const visitCounts = new Map<WorkItemStatus, number>();

  const openVisit = (opts: {
    status: WorkItemStatus;
    enteredAt: string;
    triggerEventType: string | null;
    triggerLabel: string;
    reason: string | null;
    hasInferredEntry: boolean;
    eventCount: number;
  }): MutableVisit => {
    const nextVisitNumber = (visitCounts.get(opts.status) ?? 0) + 1;
    visitCounts.set(opts.status, nextVisitNumber);
    const visit: MutableVisit = {
      status: opts.status,
      visitNumber: nextVisitNumber,
      enteredAt: opts.enteredAt,
      enteredMs: parseTimestampMs(opts.enteredAt),
      actors: [],
      actorSet: new Set(),
      triggerEventType: opts.triggerEventType,
      triggerLabel: opts.triggerLabel,
      reason: opts.reason,
      eventCount: opts.eventCount,
      details: [],
      detailKeys: new Set(),
      hasInferredEntry: opts.hasInferredEntry,
    };
    visits.push(visit);
    return visit;
  };

  let sawCreatedEvent = false;
  let isPartialHistory = false;

  const findFirstKnownStatus = (startIndex: number): WorkItemStatus => {
    for (let i = startIndex; i < filteredEvents.length; i += 1) {
      const ev = filteredEvents[i];
      if (!ev || !isTrajectoryEventType(ev.eventType)) {
        continue;
      }
      const parsed = parseTrajectoryEvent(
        ev,
        ev.eventType,
        checkpointsById,
        verdictsById,
        findingsById,
        gatesById
      );
      if (parsed.fromStatus) {
        return parsed.fromStatus;
      }
      if (parsed.targetStatus) {
        return parsed.targetStatus;
      }
    }
    return workItem.status;
  };

  for (let i = 0; i < filteredEvents.length; i += 1) {
    const event = filteredEvents[i];
    if (!event || !isTrajectoryEventType(event.eventType)) {
      continue;
    }

    if (event.eventType === "work_item_created") {
      sawCreatedEvent = true;
    }

    const parsed = parseTrajectoryEvent(
      event,
      event.eventType,
      checkpointsById,
      verdictsById,
      findingsById,
      gatesById
    );

    if (parsed.matchedCheckpointId) {
      matchedCheckpointIds.add(parsed.matchedCheckpointId);
    }
    if (parsed.matchedVerdictId) {
      matchedVerdictIds.add(parsed.matchedVerdictId);
    }
    if (parsed.matchedFindingId) {
      matchedFindingIds.add(parsed.matchedFindingId);
    }
    if (parsed.matchedGateId) {
      matchedGateIds.add(parsed.matchedGateId);
    }

    if (parsed.fromStatus) {
      const current = visits[visits.length - 1];
      if (!current) {
        isPartialHistory = true;
        openVisit({
          status: parsed.fromStatus,
          enteredAt: workItem.createdAt,
          triggerEventType: null,
          triggerLabel: "Inferred start",
          reason: null,
          hasInferredEntry: true,
          eventCount: 0,
        });
      } else if (current.status !== parsed.fromStatus) {
        isPartialHistory = true;
        openVisit({
          status: parsed.fromStatus,
          enteredAt: event.createdAt,
          triggerEventType: null,
          triggerLabel: "Reconciled",
          reason: null,
          hasInferredEntry: true,
          eventCount: 0,
        });
      }
    }

    const current = visits[visits.length - 1];
    if (!current) {
      if (parsed.targetStatus) {
        const opened = openVisit({
          status: parsed.targetStatus,
          enteredAt: event.createdAt,
          triggerEventType: event.eventType,
          triggerLabel: TRIGGER_LABELS[event.eventType],
          reason: parsed.reason,
          hasInferredEntry: false,
          eventCount: 1,
        });
        addActor(opened, parsed.actorId);
        addDetail(opened, parsed.detail);
      } else {
        isPartialHistory = true;
        const seeded = openVisit({
          status: findFirstKnownStatus(i + 1),
          enteredAt: workItem.createdAt,
          triggerEventType: null,
          triggerLabel: "Inferred start",
          reason: null,
          hasInferredEntry: true,
          eventCount: 1,
        });
        addActor(seeded, parsed.actorId);
        addDetail(seeded, parsed.detail);
      }
      continue;
    }

    if (parsed.targetStatus === null || parsed.targetStatus === current.status) {
      current.eventCount += 1;
      addActor(current, parsed.actorId);
      addDetail(current, parsed.detail);
    } else {
      const opened = openVisit({
        status: parsed.targetStatus,
        enteredAt: event.createdAt,
        triggerEventType: event.eventType,
        triggerLabel: TRIGGER_LABELS[event.eventType],
        reason: parsed.reason,
        hasInferredEntry: false,
        eventCount: 1,
      });
      addActor(opened, parsed.actorId);
      addDetail(opened, parsed.detail);
    }
  }

  if (!sawCreatedEvent) {
    isPartialHistory = true;
  }

  if (visits.length === 0) {
    isPartialHistory = true;
    openVisit({
      status: workItem.status,
      enteredAt: workItem.createdAt,
      triggerEventType: null,
      triggerLabel: "Inferred start",
      reason: null,
      hasInferredEntry: true,
      eventCount: 0,
    });
  } else {
    const finalVisit = visits[visits.length - 1];
    if (finalVisit && finalVisit.status !== workItem.status) {
      isPartialHistory = true;
      openVisit({
        status: workItem.status,
        enteredAt: workItem.updatedAt,
        triggerEventType: null,
        triggerLabel: "Reconciled",
        reason: null,
        hasInferredEntry: true,
        eventCount: 0,
      });
    }
  }

  for (const cp of checkpoints) {
    if (!matchedCheckpointIds.has(cp.id)) {
      const targetVisit = findVisitForTimestamp(visits, cp.createdAt);
      if (targetVisit) {
        addDetail(targetVisit, buildCheckpointDetail(cp));
      }
    }
  }
  for (const verdict of reviewVerdicts) {
    if (!matchedVerdictIds.has(verdict.id)) {
      const targetVisit = findVisitForTimestamp(visits, verdict.createdAt);
      if (targetVisit) {
        addDetail(targetVisit, buildVerdictDetail(verdict));
      }
    }
  }
  for (const finding of reviewFindings) {
    if (!matchedFindingIds.has(finding.id)) {
      const targetVisit = findVisitForTimestamp(visits, finding.createdAt);
      if (targetVisit) {
        addDetail(targetVisit, buildFindingDetail(finding));
      }
    }
  }
  for (const gate of approvalGates) {
    if (!matchedGateIds.has(gate.id)) {
      const timestamp = gate.decidedAt ?? gate.createdAt;
      const targetVisit = findVisitForTimestamp(visits, timestamp);
      if (targetVisit) {
        addDetail(targetVisit, buildApprovalGateDetail(gate, null, timestamp));
      }
    }
  }

  const currentVisit = visits[visits.length - 1];
  if (!currentVisit) {
    throw new Error("Trajectory reconciliation produced no visits");
  }
  if (
    currentVisit.status === "awaiting_external" &&
    workItem.externalWait &&
    !currentVisit.details.some((d) => d.kind === "external_wait")
  ) {
    addDetail(currentVisit, {
      id: `current:${workItem.id}`,
      kind: "external_wait",
      timestamp: workItem.externalWait.pausedAt,
      title: `Paused on ${workItem.externalWait.externalRef}`,
      subtitle: nonEmpty(workItem.externalWait.checkCommand)
        ? `Check: ${truncateText(workItem.externalWait.checkCommand)}`
        : null,
      badge: "paused",
      actorId: nonEmpty(workItem.externalWait.actorId),
      meta: [],
      tone: "review",
    });
  }

  if (
    !isTerminalStatus(currentVisit.status) &&
    currentVisit.actors.length === 0 &&
    nonEmpty(workItem.activeLeaseActorId) &&
    (currentVisit.status === "leased" ||
      currentVisit.status === "in_progress" ||
      currentVisit.status === "specifying")
  ) {
    addActor(currentVisit, workItem.activeLeaseActorId);
  }

  const finalVisits: TrajectoryVisit[] = visits.map((visit, index) => {
    const isStart = index === 0;
    const isCurrent = index === visits.length - 1;
    const isTerminal = isTerminalStatus(visit.status);
    const nextVisit = visits[index + 1];
    const exitedAt = isCurrent ? null : (nextVisit?.enteredAt ?? null);

    let durationMs: number | null;
    let durationLabel: string;
    if (isCurrent) {
      if (isTerminal) {
        durationMs = null;
        durationLabel = "Terminal";
      } else {
        durationMs = Math.max(0, nowMs - visit.enteredMs);
        durationLabel = formatDurationMs(durationMs);
      }
    } else {
      const exitedMs = exitedAt ? parseTimestampMs(exitedAt) : visit.enteredMs;
      durationMs = Math.max(0, exitedMs - visit.enteredMs);
      durationLabel = formatDurationMs(durationMs);
    }

    return {
      index,
      stepNumber: index + 1,
      status: visit.status,
      visitNumber: visit.visitNumber,
      isStart,
      isCurrent,
      isTerminal,
      enteredAt: visit.enteredAt,
      exitedAt,
      durationMs,
      durationLabel,
      actors: visit.actors,
      triggerEventType: visit.triggerEventType,
      triggerLabel: visit.triggerLabel,
      reason: visit.reason,
      eventCount: visit.eventCount,
      details: visit.details,
      hasInferredEntry: visit.hasInferredEntry,
    };
  });

  const first = finalVisits[0];
  const last = finalVisits[finalVisits.length - 1];
  if (!first || !last) {
    throw new Error("Trajectory finalization produced no visits");
  }
  const isTerminal = last.isTerminal;
  const startedAt = first.enteredAt;
  const endedAt = isTerminal ? last.enteredAt : null;
  const totalDurationMs = isTerminal
    ? Math.max(0, parseTimestampMs(last.enteredAt) - parseTimestampMs(startedAt))
    : Math.max(0, nowMs - parseTimestampMs(startedAt));
  const reentryCount = finalVisits.filter((v) => v.visitNumber > 1).length;

  return {
    visits: finalVisits,
    stepCount: finalVisits.length,
    startedAt,
    endedAt,
    totalDurationMs,
    totalDurationLabel: formatDurationMs(totalDurationMs),
    isTerminal,
    hasReworkLoop: reentryCount > 0,
    reentryCount,
    isPartialHistory,
  };
}
