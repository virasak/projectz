import { z } from "zod";
import {
  ActiveVcsProviderIdSchema,
  type VcsMergeMethod,
  VcsMergeMethodSchema,
  type VcsProviderId,
  VcsProviderIdSchema,
  type WorkItemStatus,
  WorkItemStatusSchema,
} from "./enums";

export const WorkItemMergeBlockerCodeSchema = z.enum([
  "not_in_review",
  "no_open_pr",
  "ci_not_success",
  "pending_approval_gates",
  "missing_pass_review",
  "blocking_review",
  "active_review_lease",
  "vcs_disabled",
]);
export type WorkItemMergeBlockerCode = z.infer<typeof WorkItemMergeBlockerCodeSchema>;

export const WorkItemMergeEligibilityPrSchema = z.object({
  id: z.string(),
  repoId: z.string(),
  provider: ActiveVcsProviderIdSchema,
  owner: z.string(),
  repo: z.string(),
  branchName: z.string(),
  defaultBranch: z.string(),
  prNumber: z.number().int().positive(),
  prUrl: z.string(),
  headSha: z.string().min(1),
  ciStatus: z.enum(["pending", "success", "failure"]),
  lastSyncedAt: z.string(),
  autoMergeEnabled: z.boolean(),
});
export type WorkItemMergeEligibilityPr = z.infer<typeof WorkItemMergeEligibilityPrSchema>;

export const WorkItemMergeEligibilitySchema = z.object({
  eligible: z.boolean(),
  reasons: z.array(WorkItemMergeBlockerCodeSchema),
  pr: WorkItemMergeEligibilityPrSchema.nullable(),
  vcsProvider: VcsProviderIdSchema,
  vcsEnabled: z.boolean(),
  defaultMergeMethod: VcsMergeMethodSchema,
});
export type WorkItemMergeEligibility = z.infer<typeof WorkItemMergeEligibilitySchema>;

export const MergeWorkItemPullRequestInputSchema = z.object({
  prNumber: z.number().int().positive().optional(),
  headSha: z.string().trim().min(1).max(128).optional(),
  mergeMethod: VcsMergeMethodSchema.optional(),
});
export type MergeWorkItemPullRequestInput = z.infer<
  typeof MergeWorkItemPullRequestInputSchema
>;

export const MergeWorkItemPullRequestResultSchema = z.object({
  merged: z.literal(true),
  prNumber: z.number().int().positive(),
  headSha: z.string().min(1),
  mergeCommitSha: z.string().nullable(),
  status: WorkItemStatusSchema,
  unlockedWorkItemIds: z.array(z.string()),
});
export type MergeWorkItemPullRequestResult = z.infer<
  typeof MergeWorkItemPullRequestResultSchema
>;

export interface EvaluateMergeEligibilityInput {
  workItemStatus: WorkItemStatus;
  pr: WorkItemMergeEligibilityPr | null;
  pendingApprovalGatesCount: number;
  hasRequiredPassVerdictForSha: boolean;
  hasRequiredBlockVerdictForSha: boolean;
  activeReviewLeasesCountForSha: number;
  vcsProvider: VcsProviderId;
  vcsEnabled: boolean;
  defaultMergeMethod: VcsMergeMethod;
}

/** Evaluates whether a work item pull request is eligible for merge independently of auto-merge settings. */
export function evaluateMergeEligibility(
  input: EvaluateMergeEligibilityInput
): WorkItemMergeEligibility {
  const reasons: WorkItemMergeBlockerCode[] = [];

  if (input.workItemStatus !== "in_review") {
    reasons.push("not_in_review");
  }
  if (!input.pr) {
    reasons.push("no_open_pr");
  } else if (input.pr.ciStatus !== "success") {
    reasons.push("ci_not_success");
  }
  if (input.pendingApprovalGatesCount > 0) {
    reasons.push("pending_approval_gates");
  }
  if (input.pr && !input.hasRequiredPassVerdictForSha) {
    reasons.push("missing_pass_review");
  }
  if (input.pr && input.hasRequiredBlockVerdictForSha) {
    reasons.push("blocking_review");
  }
  if (input.pr && input.activeReviewLeasesCountForSha > 0) {
    reasons.push("active_review_lease");
  }
  if (input.vcsProvider === "none" || !input.vcsEnabled) {
    reasons.push("vcs_disabled");
  }

  return {
    eligible: reasons.length === 0,
    reasons,
    pr: input.pr,
    vcsProvider: input.vcsProvider,
    vcsEnabled: input.vcsEnabled,
    defaultMergeMethod: input.defaultMergeMethod,
  };
}

const MERGE_BLOCKER_LABELS: Record<WorkItemMergeBlockerCode, string> = {
  not_in_review: "work item is not in review",
  no_open_pr: "no open pull request is linked",
  ci_not_success: "CI checks have not succeeded",
  pending_approval_gates: "pending approval gates remain",
  missing_pass_review: "a required passing review verdict is missing for the current head SHA",
  blocking_review: "a blocking review verdict exists for the current head SHA",
  active_review_lease: "an active review lease exists for the current head SHA",
  vcs_disabled: "project VCS integration is disabled",
};

/** Formats a human-readable explanation of why a pull request cannot be merged. */
export function formatMergeIneligibleMessage(
  eligibility: WorkItemMergeEligibility,
  workItemStatus?: WorkItemStatus
): string {
  if (workItemStatus === "done") {
    return "Work item is already merged / done";
  }
  if (eligibility.eligible || eligibility.reasons.length === 0) {
    return "Pull request is eligible to merge";
  }
  const details = eligibility.reasons.map((code) => MERGE_BLOCKER_LABELS[code]);
  return `Pull request is not eligible to merge: ${details.join("; ")}`;
}
