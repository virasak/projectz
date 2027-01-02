import { z } from "zod";
import { DomainError } from "../lib/errors";
import { type RequiredScope, hasScope } from "./roles";
import {
  AddDependencyInputSchema,
  AgentCheckpointSchema,
  ApprovalGateRecordSchema,
  type AuthenticatedActor,
  ClaimTaskInputSchema,
  CreateWorkItemInputSchema,
  DecideApprovalGateInputSchema,
  DeclareBlockerInputSchema,
  ExternalWaitInfoSchema,
  PauseForExternalInputSchema,
  RecordReviewFindingInputSchema,
  ReleaseLeaseInputSchema,
  ReleaseLeaseResponseSchema,
  RenewLeaseInputSchema,
  RequestHumanApprovalInputSchema,
  ResetQuarantineInputSchema,
  ResumeFromExternalInputSchema,
  ReviewFindingSchema,
  ReviewVerdictRecordSchema,
  SaveCheckpointInputSchema,
  SubmitForReviewInputSchema,
  SubmitReviewVerdictInputSchema,
  UpdateWorkItemInputSchema,
  UsageReportInputBaseSchema,
  UsageReportResponseSchema,
  WorkItemBudgetSchema,
  WorkItemRecordSchema,
  WorkItemStatusSchema,
} from "./schemas";
import {
  ClaimReviewInputSchema,
  ClaimReviewResponseSchema,
  ReleaseReviewInputSchema,
  ReleaseReviewResponseSchema,
  RenewReviewInputSchema,
  RenewReviewResponseSchema,
} from "./worker-protocol";

const ReasonSchema = z.string().trim().min(1).max(2000);
const RequiredLeaseTtlSchema = z.number().int().min(30).max(3600);
const OptionalLeaseTtlSchema = RequiredLeaseTtlSchema.optional();

const { type: workItemTypeSchema, ...createWorkItemFields } = CreateWorkItemInputSchema.shape;

export const CreateWorkItemCommandSchema = z.object({
  type: z.literal("create_work_item"),
  ...createWorkItemFields,
  itemType: workItemTypeSchema,
});

export const UpdateWorkItemMetadataCommandSchema = z.object({
  type: z.literal("update_work_item_metadata"),
  title: UpdateWorkItemInputSchema.shape.title,
  specMarkdown: UpdateWorkItemInputSchema.shape.specMarkdown,
  acceptanceCriteria: UpdateWorkItemInputSchema.shape.acceptanceCriteria,
  priority: UpdateWorkItemInputSchema.shape.priority,
  lane: UpdateWorkItemInputSchema.shape.lane,
  labels: UpdateWorkItemInputSchema.shape.labels,
  isBrief: UpdateWorkItemInputSchema.shape.isBrief,
  expectedStatus: UpdateWorkItemInputSchema.shape.expectedStatus,
});

export const ChangeStatusCommandSchema = z.object({
  type: z.literal("change_status"),
  toStatus: WorkItemStatusSchema,
  expectedStatus: WorkItemStatusSchema.optional(),
  reason: ReasonSchema.optional(),
  leaseTtlSeconds: OptionalLeaseTtlSchema,
});

export const ApproveSpecCommandSchema = z.object({
  type: z.literal("approve_spec"),
  expectedStatus: WorkItemStatusSchema.optional(),
  reason: ReasonSchema.optional(),
});

export const RequestSpecChangesCommandSchema = z.object({
  type: z.literal("request_spec_changes"),
  reason: ReasonSchema,
  expectedStatus: WorkItemStatusSchema.optional(),
});

export const ClaimSpecifyingCommandSchema = z.object({
  type: z.literal("claim_specifying"),
  ttlSeconds: ClaimTaskInputSchema.shape.ttlSeconds,
});

export const RenewSpecifyingLeaseCommandSchema = z.object({
  type: z.literal("renew_specifying_lease"),
  ttlSeconds: RequiredLeaseTtlSchema,
});

export const ClaimTaskCommandSchema = z.object({
  type: z.literal("claim_task"),
  ...ClaimTaskInputSchema.shape,
});

export const RenewLeaseCommandSchema = z.object({
  type: z.literal("renew_lease"),
  ...RenewLeaseInputSchema.shape,
});

export const ReleaseLeaseCommandSchema = z.object({
  type: z.literal("release_lease"),
  ...ReleaseLeaseInputSchema.shape,
});

export const SaveCheckpointCommandSchema = z.object({
  type: z.literal("save_checkpoint"),
  ...SaveCheckpointInputSchema.shape,
});

const RecordUsageCommandBaseSchema = z.object({
  type: z.literal("record_usage"),
  ...UsageReportInputBaseSchema.shape,
});

export const RecordUsageCommandSchema = RecordUsageCommandBaseSchema.refine(
  (v) => v.costSource !== "unpriced" || v.costUsdDelta === 0,
  {
    message: "costUsdDelta must be 0 when costSource is 'unpriced'",
    path: ["costUsdDelta"],
  }
);

export const PauseForExternalCommandSchema = z.object({
  type: z.literal("pause_for_external"),
  ...PauseForExternalInputSchema.shape,
});

export const ResumeFromExternalCommandSchema = z.object({
  type: z.literal("resume_from_external"),
  ...ResumeFromExternalInputSchema.shape,
});

export const SubmitForReviewCommandSchema = z.object({
  type: z.literal("submit_for_review"),
  ...SubmitForReviewInputSchema.shape,
});

export const ClaimReviewCommandSchema = z.object({
  type: z.literal("claim_review"),
  ...ClaimReviewInputSchema.shape,
});

export const RenewReviewCommandSchema = z.object({
  type: z.literal("renew_review"),
  ...RenewReviewInputSchema.shape,
});

export const ReleaseReviewCommandSchema = z.object({
  type: z.literal("release_review"),
  ...ReleaseReviewInputSchema.shape,
});

export const RecordReviewFindingCommandSchema = z.object({
  type: z.literal("record_review_finding"),
  ...RecordReviewFindingInputSchema.shape,
});

export const SubmitReviewVerdictCommandSchema = z.object({
  type: z.literal("submit_review_verdict"),
  ...SubmitReviewVerdictInputSchema.shape,
});

export const RequestHumanApprovalCommandSchema = z.object({
  type: z.literal("request_human_approval"),
  ...RequestHumanApprovalInputSchema.shape,
});

export const DecideApprovalGateCommandSchema = z.object({
  type: z.literal("decide_approval_gate"),
  gateId: z.string().min(1),
  ...DecideApprovalGateInputSchema.shape,
});

export const DeclareBlockerCommandSchema = z.object({
  type: z.literal("declare_blocker"),
  ...DeclareBlockerInputSchema.shape,
});

export const ResetQuarantineCommandSchema = z.object({
  type: z.literal("reset_quarantine"),
  ...ResetQuarantineInputSchema.shape,
});

export const AddDependencyCommandSchema = z.object({
  type: z.literal("add_dependency"),
  ...AddDependencyInputSchema.shape,
});

export const RemoveDependencyCommandSchema = z.object({
  type: z.literal("remove_dependency"),
  ...AddDependencyInputSchema.shape,
});

export const MarkMergedCommandSchema = z.object({
  type: z.literal("mark_merged"),
  prNumber: z.number().int().positive(),
  mergedAt: z.string().min(1),
});

export const WebhookTransitionCommandSchema = z.object({
  type: z.literal("webhook_transition"),
  toStatus: WorkItemStatusSchema,
  reason: z.string().min(1),
  incrementFixRound: z.boolean().optional(),
});

export const ForceStopLeaseCommandSchema = z.object({
  type: z.literal("force_stop_lease"),
  reason: z.string().trim().min(1).max(300).optional(),
});

export const ExpireLeaseCommandSchema = z.object({
  type: z.literal("expire_lease"),
  nowMs: z.number().int().nonnegative().optional(),
});

export const ExpireReviewLeaseCommandSchema = z.object({
  type: z.literal("expire_review_lease"),
  nowMs: z.number().int().nonnegative().optional(),
});

export const CiPassedCommandSchema = z.object({
  type: z.literal("ci_passed"),
  headSha: z.string().min(1),
});

function enforceRecordUsageUnpricedCost(
  cmd: { type: string; costSource?: string; costUsdDelta?: number },
  ctx: z.RefinementCtx
): void {
  if (
    cmd.type === "record_usage" &&
    cmd.costSource === "unpriced" &&
    cmd.costUsdDelta !== 0
  ) {
    ctx.addIssue({
      code: "custom",
      message: "costUsdDelta must be 0 when costSource is 'unpriced'",
      path: ["costUsdDelta"],
    });
  }
}

const PUBLIC_ITEM_COMMAND_SCHEMAS = [
  UpdateWorkItemMetadataCommandSchema,
  ChangeStatusCommandSchema,
  ApproveSpecCommandSchema,
  RequestSpecChangesCommandSchema,
  ClaimSpecifyingCommandSchema,
  RenewSpecifyingLeaseCommandSchema,
  ClaimTaskCommandSchema,
  RenewLeaseCommandSchema,
  ReleaseLeaseCommandSchema,
  SaveCheckpointCommandSchema,
  RecordUsageCommandBaseSchema,
  PauseForExternalCommandSchema,
  ResumeFromExternalCommandSchema,
  SubmitForReviewCommandSchema,
  ClaimReviewCommandSchema,
  RenewReviewCommandSchema,
  ReleaseReviewCommandSchema,
  RecordReviewFindingCommandSchema,
  SubmitReviewVerdictCommandSchema,
  RequestHumanApprovalCommandSchema,
  DecideApprovalGateCommandSchema,
  DeclareBlockerCommandSchema,
  ResetQuarantineCommandSchema,
  AddDependencyCommandSchema,
  RemoveDependencyCommandSchema,
] as const;

const INTERNAL_COMMAND_SCHEMAS = [
  MarkMergedCommandSchema,
  WebhookTransitionCommandSchema,
  ForceStopLeaseCommandSchema,
  ExpireLeaseCommandSchema,
  ExpireReviewLeaseCommandSchema,
  CiPassedCommandSchema,
] as const;

export const PublicProjectCommandSchema = z.discriminatedUnion("type", [
  CreateWorkItemCommandSchema,
]);
export type PublicProjectCommand = z.infer<typeof PublicProjectCommandSchema>;

export const PublicItemCommandSchema = z
  .discriminatedUnion("type", [...PUBLIC_ITEM_COMMAND_SCHEMAS])
  .superRefine(enforceRecordUsageUnpricedCost);
export type PublicItemCommand = z.infer<typeof PublicItemCommandSchema>;

export const PublicWorkItemCommandSchema = z
  .discriminatedUnion("type", [
    CreateWorkItemCommandSchema,
    ...PUBLIC_ITEM_COMMAND_SCHEMAS,
  ])
  .superRefine(enforceRecordUsageUnpricedCost);
export type PublicWorkItemCommand = z.infer<typeof PublicWorkItemCommandSchema>;

export const InternalWorkItemCommandSchema = z.discriminatedUnion("type", [
  ...INTERNAL_COMMAND_SCHEMAS,
]);
export type InternalWorkItemCommand = z.infer<typeof InternalWorkItemCommandSchema>;

export const WorkItemCommandSchema = z
  .discriminatedUnion("type", [
    CreateWorkItemCommandSchema,
    ...PUBLIC_ITEM_COMMAND_SCHEMAS,
    ...INTERNAL_COMMAND_SCHEMAS,
  ])
  .superRefine(enforceRecordUsageUnpricedCost);
export type WorkItemCommand = z.infer<typeof WorkItemCommandSchema>;
export type WorkItemCommandType = WorkItemCommand["type"];

export interface CommandAuthPolicy {
  readonly target: "project" | "item";
  readonly requiredScope: RequiredScope | null;
  readonly humanOnly: boolean;
  readonly allowSystemOnly: boolean;
}

export const COMMAND_AUTH_POLICIES: Record<WorkItemCommandType, CommandAuthPolicy> = {
  create_work_item: {
    target: "project",
    requiredScope: "tasks:create",
    humanOnly: false,
    allowSystemOnly: false,
  },
  update_work_item_metadata: {
    target: "item",
    requiredScope: "tasks:write",
    humanOnly: false,
    allowSystemOnly: false,
  },
  change_status: {
    target: "item",
    requiredScope: "tasks:write",
    humanOnly: false,
    allowSystemOnly: false,
  },
  approve_spec: {
    target: "item",
    requiredScope: "tasks:write",
    humanOnly: true,
    allowSystemOnly: false,
  },
  request_spec_changes: {
    target: "item",
    requiredScope: "tasks:write",
    humanOnly: true,
    allowSystemOnly: false,
  },
  claim_specifying: {
    target: "item",
    requiredScope: "tasks:write",
    humanOnly: false,
    allowSystemOnly: false,
  },
  renew_specifying_lease: {
    target: "item",
    requiredScope: "tasks:write",
    humanOnly: false,
    allowSystemOnly: false,
  },
  claim_task: {
    target: "item",
    requiredScope: "tasks:claim",
    humanOnly: false,
    allowSystemOnly: false,
  },
  renew_lease: {
    target: "item",
    requiredScope: "tasks:claim",
    humanOnly: false,
    allowSystemOnly: false,
  },
  release_lease: {
    target: "item",
    requiredScope: "tasks:claim",
    humanOnly: false,
    allowSystemOnly: false,
  },
  save_checkpoint: {
    target: "item",
    requiredScope: "tasks:write",
    humanOnly: false,
    allowSystemOnly: false,
  },
  record_usage: {
    target: "item",
    requiredScope: "tasks:write",
    humanOnly: false,
    allowSystemOnly: false,
  },
  pause_for_external: {
    target: "item",
    requiredScope: "tasks:write",
    humanOnly: false,
    allowSystemOnly: false,
  },
  resume_from_external: {
    target: "item",
    requiredScope: "tasks:write",
    humanOnly: false,
    allowSystemOnly: false,
  },
  submit_for_review: {
    target: "item",
    requiredScope: "tasks:write",
    humanOnly: false,
    allowSystemOnly: false,
  },
  claim_review: {
    target: "item",
    requiredScope: "reviews:write",
    humanOnly: false,
    allowSystemOnly: false,
  },
  renew_review: {
    target: "item",
    requiredScope: "reviews:write",
    humanOnly: false,
    allowSystemOnly: false,
  },
  release_review: {
    target: "item",
    requiredScope: "reviews:write",
    humanOnly: false,
    allowSystemOnly: false,
  },
  record_review_finding: {
    target: "item",
    requiredScope: "reviews:write",
    humanOnly: false,
    allowSystemOnly: false,
  },
  submit_review_verdict: {
    target: "item",
    requiredScope: "reviews:write",
    humanOnly: false,
    allowSystemOnly: false,
  },
  request_human_approval: {
    target: "item",
    requiredScope: "approvals:request",
    humanOnly: false,
    allowSystemOnly: false,
  },
  decide_approval_gate: {
    target: "item",
    requiredScope: "approvals:decide",
    humanOnly: true,
    allowSystemOnly: false,
  },
  declare_blocker: {
    target: "item",
    requiredScope: "tasks:write",
    humanOnly: false,
    allowSystemOnly: false,
  },
  reset_quarantine: {
    target: "item",
    requiredScope: "approvals:decide",
    humanOnly: true,
    allowSystemOnly: false,
  },
  add_dependency: {
    target: "item",
    requiredScope: "tasks:write",
    humanOnly: false,
    allowSystemOnly: false,
  },
  remove_dependency: {
    target: "item",
    requiredScope: "tasks:write",
    humanOnly: false,
    allowSystemOnly: false,
  },
  mark_merged: {
    target: "item",
    requiredScope: null,
    humanOnly: false,
    allowSystemOnly: true,
  },
  webhook_transition: {
    target: "item",
    requiredScope: null,
    humanOnly: false,
    allowSystemOnly: true,
  },
  force_stop_lease: {
    target: "item",
    requiredScope: "projects:write",
    humanOnly: true,
    allowSystemOnly: true,
  },
  expire_lease: {
    target: "item",
    requiredScope: null,
    humanOnly: false,
    allowSystemOnly: true,
  },
  expire_review_lease: {
    target: "item",
    requiredScope: null,
    humanOnly: false,
    allowSystemOnly: true,
  },
  ci_passed: {
    target: "item",
    requiredScope: null,
    humanOnly: false,
    allowSystemOnly: true,
  },
};

const ALL_COMMAND_TYPES = Object.keys(COMMAND_AUTH_POLICIES) as WorkItemCommandType[];

export const INTERNAL_COMMAND_TYPES: ReadonlySet<string> = new Set(
  ALL_COMMAND_TYPES.filter((type) => COMMAND_AUTH_POLICIES[type].allowSystemOnly)
);

export const PROJECT_COMMAND_TYPES: ReadonlySet<string> = new Set(
  ALL_COMMAND_TYPES.filter((type) => COMMAND_AUTH_POLICIES[type].target === "project")
);

export const ITEM_COMMAND_TYPES: ReadonlySet<string> = new Set(
  ALL_COMMAND_TYPES.filter((type) => COMMAND_AUTH_POLICIES[type].target === "item")
);

export function isInternalCommandType(type: unknown): type is InternalWorkItemCommand["type"] {
  return typeof type === "string" && INTERNAL_COMMAND_TYPES.has(type);
}

export function extractCommandType(raw: unknown): string | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw) || !("type" in raw)) {
    return null;
  }
  return typeof raw.type === "string" ? raw.type : null;
}

function assertScope(actor: Pick<AuthenticatedActor, "scopes">, scope: RequiredScope): void {
  if (!hasScope(actor, scope)) {
    throw new DomainError("FORBIDDEN", `Missing required scope '${scope}'`);
  }
}

export function authorizeWorkItemCommand(
  actor: Pick<AuthenticatedActor, "role" | "scopes">,
  command: WorkItemCommand,
  options?: { allowInternal?: boolean }
): void {
  const policy = COMMAND_AUTH_POLICIES[command.type];
  if (policy.allowSystemOnly && !options?.allowInternal) {
    throw new DomainError(
      "FORBIDDEN",
      `Command '${command.type}' is restricted to internal system callers`
    );
  }
  if (policy.humanOnly && actor.role !== "human") {
    throw new DomainError(
      "FORBIDDEN",
      `Only human actors can execute command '${command.type}'`
    );
  }
  if (command.type === "record_usage") {
    if (actor.role === "reviewer_agent") {
      assertScope(actor, "reviews:write");
    } else if (actor.role === "builder_agent" || actor.role === "triage_agent") {
      assertScope(actor, "tasks:write");
    } else if (actor.role === "human") {
      if (!hasScope(actor, "tasks:write") && !hasScope(actor, "reviews:write")) {
        assertScope(actor, "tasks:write");
      }
    } else {
      throw new DomainError(
        "FORBIDDEN",
        `Role '${actor.role}' is not allowed to report usage`
      );
    }
    return;
  }
  if (policy.requiredScope !== null) {
    assertScope(actor, policy.requiredScope);
  }
}

export const ProjectCommandResponseSchema = z.object({
  command: z.literal("create_work_item"),
  workItem: WorkItemRecordSchema,
  permalink: z.string(),
});
export type ProjectCommandResponse = z.infer<typeof ProjectCommandResponseSchema>;

export const WorkItemCommandResponseSchema = z.discriminatedUnion("command", [
  z.object({
    command: z.literal("update_work_item_metadata"),
    workItemId: z.string(),
    workItem: WorkItemRecordSchema,
    permalink: z.string(),
  }),
  z.object({
    command: z.literal("change_status"),
    workItemId: z.string(),
    status: WorkItemStatusSchema,
    workItem: WorkItemRecordSchema,
    permalink: z.string(),
  }),
  z.object({
    command: z.literal("approve_spec"),
    workItemId: z.string(),
    status: WorkItemStatusSchema,
    workItem: WorkItemRecordSchema,
    permalink: z.string(),
  }),
  z.object({
    command: z.literal("request_spec_changes"),
    workItemId: z.string(),
    status: WorkItemStatusSchema,
    workItem: WorkItemRecordSchema,
    permalink: z.string(),
  }),
  z.object({
    command: z.literal("claim_specifying"),
    workItemId: z.string(),
    status: WorkItemStatusSchema,
    workItem: WorkItemRecordSchema,
    permalink: z.string(),
  }),
  z.object({
    command: z.literal("renew_specifying_lease"),
    workItemId: z.string(),
    status: WorkItemStatusSchema,
    workItem: WorkItemRecordSchema,
    permalink: z.string(),
  }),
  z.object({
    command: z.literal("claim_task"),
    workItemId: z.string(),
    leaseId: z.string(),
    fencingToken: z.number().int(),
    expiresAt: z.string(),
    recommendedBranch: z.string(),
  }),
  z.object({
    command: z.literal("renew_lease"),
    workItemId: z.string(),
    fencingToken: z.number().int(),
    expiresAt: z.string(),
  }),
  z.object({
    command: z.literal("release_lease"),
    workItemId: z.string(),
    ...ReleaseLeaseResponseSchema.shape,
  }),
  z.object({
    command: z.literal("save_checkpoint"),
    workItemId: z.string(),
    checkpoint: AgentCheckpointSchema,
    status: WorkItemStatusSchema,
    budgetExceeded: z.boolean(),
  }),
  z.object({
    command: z.literal("record_usage"),
    ...UsageReportResponseSchema.shape,
  }),
  z.object({
    command: z.literal("pause_for_external"),
    workItemId: z.string(),
    status: WorkItemStatusSchema,
    externalWait: ExternalWaitInfoSchema,
  }),
  z.object({
    command: z.literal("resume_from_external"),
    workItemId: z.string(),
    status: WorkItemStatusSchema,
  }),
  z.object({
    command: z.literal("submit_for_review"),
    workItemId: z.string(),
    status: WorkItemStatusSchema,
    approvalGateId: z.string().nullable(),
    matchedTrustBoundaryFiles: z.array(z.string()),
    verificationR2Key: z.string().nullable(),
  }),
  z.object({
    command: z.literal("claim_review"),
    ...ClaimReviewResponseSchema.shape,
  }),
  z.object({
    command: z.literal("renew_review"),
    workItemId: z.string(),
    ...RenewReviewResponseSchema.shape,
  }),
  z.object({
    command: z.literal("release_review"),
    workItemId: z.string(),
    ...ReleaseReviewResponseSchema.shape,
  }),
  z.object({
    command: z.literal("record_review_finding"),
    workItemId: z.string(),
    finding: ReviewFindingSchema,
    status: WorkItemStatusSchema,
    fixRoundsUsed: z.number().int(),
  }),
  z.object({
    command: z.literal("submit_review_verdict"),
    workItemId: z.string(),
    verdict: ReviewVerdictRecordSchema,
    status: WorkItemStatusSchema,
    fixRoundsUsed: z.number().int(),
    findingIds: z.array(z.string()),
  }),
  z.object({
    command: z.literal("request_human_approval"),
    workItemId: z.string(),
    gate: ApprovalGateRecordSchema,
    status: WorkItemStatusSchema,
  }),
  z.object({
    command: z.literal("decide_approval_gate"),
    workItemId: z.string(),
    gate: ApprovalGateRecordSchema,
    status: WorkItemStatusSchema,
  }),
  z.object({
    command: z.literal("declare_blocker"),
    workItemId: z.string(),
    status: WorkItemStatusSchema,
  }),
  z.object({
    command: z.literal("reset_quarantine"),
    workItemId: z.string(),
    status: WorkItemStatusSchema,
    budget: WorkItemBudgetSchema,
  }),
  z.object({
    command: z.literal("add_dependency"),
    workItemId: z.string(),
    added: z.boolean(),
    blockedStatus: WorkItemStatusSchema,
  }),
  z.object({
    command: z.literal("remove_dependency"),
    workItemId: z.string(),
    removed: z.boolean(),
    unlocked: z.boolean(),
    status: WorkItemStatusSchema,
  }),
  z.object({
    command: z.literal("mark_merged"),
    workItemId: z.string(),
    status: WorkItemStatusSchema,
    unlockedWorkItemIds: z.array(z.string()),
  }),
  z.object({
    command: z.literal("webhook_transition"),
    workItemId: z.string(),
    status: WorkItemStatusSchema,
  }),
  z.object({
    command: z.literal("force_stop_lease"),
    workItemId: z.string(),
    previousStatus: WorkItemStatusSchema.nullable(),
    nextStatus: WorkItemStatusSchema.nullable(),
    releasedReviewLeaseId: z.string().nullable(),
  }),
  z.object({
    command: z.literal("expire_lease"),
    workItemId: z.string(),
    status: WorkItemStatusSchema,
    expired: z.boolean(),
  }),
  z.object({
    command: z.literal("expire_review_lease"),
    workItemId: z.string(),
    releasedCount: z.number().int().min(0),
  }),
  z.object({
    command: z.literal("ci_passed"),
    workItemId: z.string(),
    status: WorkItemStatusSchema,
    merged: z.boolean(),
  }),
]);
export type WorkItemCommandResponse = z.infer<typeof WorkItemCommandResponseSchema>;
