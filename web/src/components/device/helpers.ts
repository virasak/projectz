import {
  ACTOR_ROLE_METADATA,
  type ActorRole,
  type ActorScope,
  ApiError,
  type DeviceEnrollmentStatus,
  type DeviceEnrollmentSummary,
  normalizeUserCode,
  type ProjectRecord,
  ROLE_DEFAULT_SCOPES,
} from "../../api";
import { ROLE_PILL_CLASSES, STATUS_PILL_CLASSES } from "../StatusBadge";
import type { SelectOption } from "../ui/Select";

export interface EnrollmentDataState {
  enrollment: DeviceEnrollmentSummary | null;
  loading: boolean;
  notFound: boolean;
  loadError: string | null;
  pending: DeviceEnrollmentSummary[];
  pendingLoading: boolean;
  pendingError: string | null;
  actionError: string | null;
  submittingAction: "approve" | "deny" | null;
}

export interface ApprovalFormState {
  displayName: string;
  actorId: string;
  role: ActorRole;
  projectId: string;
  scopes: ActorScope[];
  scopesCustomized: boolean;
  decisionNote: string;
}

export const ROLE_SELECT_OPTIONS: readonly SelectOption[] = ACTOR_ROLE_METADATA.map((meta) => ({
  value: meta.role,
  label: `${meta.label} (${meta.role})`,
}));

export const ENROLLMENT_STATUS_BADGE: Record<
  DeviceEnrollmentStatus,
  { label: string; classes: string }
> = {
  pending: { label: "Pending Approval", classes: STATUS_PILL_CLASSES.awaiting_human_approval },
  approved: { label: "Approved", classes: STATUS_PILL_CLASSES.done },
  consumed: { label: "Connected", classes: STATUS_PILL_CLASSES.done },
  denied: { label: "Denied", classes: STATUS_PILL_CLASSES.quarantined },
  expired: { label: "Expired", classes: STATUS_PILL_CLASSES.blocked },
};

export const HIGH_PRIVILEGE_SCOPES: ReadonlySet<string> = new Set([
  "*",
  "actors:write",
  "actors:*",
]);

export function formatShortFingerprint(fingerprint: string): string {
  if (fingerprint.startsWith("SHA256:") && fingerprint.length > 17) {
    return `${fingerprint.slice(0, 15)}…`;
  }
  return fingerprint.length > 18 ? `${fingerprint.slice(0, 15)}…` : fingerprint;
}

export function formatCodeDraft(raw: string): string {
  const cleaned = normalizeUserCode(raw)
    .replace(/[^A-Z0-9]/g, "")
    .slice(0, 8);
  if (cleaned.length > 4) {
    return `${cleaned.slice(0, 4)}-${cleaned.slice(4)}`;
  }
  return cleaned;
}

export function resolveDefaultRole(enrollment: DeviceEnrollmentSummary): ActorRole {
  if (enrollment.requestedRole === "reviewer") {
    return "reviewer_agent";
  }
  if (enrollment.requestedRole === "triage") {
    return "triage_agent";
  }
  return "builder_agent";
}

export function getRequestedRolePillClass(
  requestedRole: DeviceEnrollmentSummary["requestedRole"]
): string {
  if (requestedRole === "reviewer") {
    return ROLE_PILL_CLASSES.reviewer_agent;
  }
  if (requestedRole === "triage") {
    return ROLE_PILL_CLASSES.triage_agent;
  }
  return ROLE_PILL_CLASSES.builder_agent;
}

export function resolveMatchedProjectId(
  requestedProject: string | null,
  projects: readonly ProjectRecord[]
): string {
  if (!requestedProject) {
    return "";
  }
  const needle = requestedProject.trim().toLowerCase();
  const match = projects.find(
    (project) => project.id.toLowerCase() === needle || project.key.toLowerCase() === needle
  );
  return match?.id ?? "";
}

export function buildInitialForm(
  enrollment: DeviceEnrollmentSummary,
  projects: readonly ProjectRecord[]
): ApprovalFormState {
  const role = resolveDefaultRole(enrollment);
  return {
    displayName: enrollment.deviceName,
    actorId: "",
    role,
    projectId: resolveMatchedProjectId(enrollment.requestedProject, projects),
    scopes: [...ROLE_DEFAULT_SCOPES[role]],
    scopesCustomized: false,
    decisionNote: "",
  };
}

export function isNotFoundError(err: unknown): boolean {
  return err instanceof ApiError && err.status === 404;
}
