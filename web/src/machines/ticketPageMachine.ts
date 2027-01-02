import { assertEvent, createAsyncLogic, type SnapshotFrom, setup, types } from "xstate";
import { sanitizeVcsErrorMessage } from "../../../src/lib/errors";
import {
  ApiError,
  fetchVerificationPacket,
  fetchWorkItemDetail,
  type MergeWorkItemPullRequestResult,
  mergeWorkItemPullRequest,
  sendWorkItemCommand,
  type UpdateWorkItemPayload,
  type VcsMergeMethod,
  type VerificationPacket,
  type WorkItemBudget,
  type WorkItemDetail,
  type WorkItemRecord,
  type WorkItemStatus,
} from "../api";
import {
  getDefaultQuarantineResetInputs,
  type QuarantineResetValidationResult,
  validateAndBuildBudgetOverride,
} from "../lib/budgetReset";

export interface TicketPacketEntry {
  key: string;
  packet: VerificationPacket | null;
  error: string | null;
}

export interface TicketBundleOutput {
  detail: WorkItemDetail;
  packetEntry: TicketPacketEntry | null;
}

export interface TicketPageContext {
  idOrKey: string | null;
  detail: WorkItemDetail | null;
  packetEntry: TicketPacketEntry | null;
  error: string | null;
  decisionNote: string;
  maxAttemptsInput: string;
  maxFixRoundsInput: string;
  maxTurnsInput: string;
  maxCostInput: string;
}

export type TicketPageEvent =
  | { type: "LOAD"; idOrKey: string }
  | { type: "REFRESH"; idOrKey: string }
  | { type: "SET_DECISION_NOTE"; value: string }
  | { type: "SET_MAX_ATTEMPTS"; value: string }
  | { type: "SET_MAX_FIX_ROUNDS"; value: string }
  | { type: "SET_MAX_TURNS"; value: string }
  | { type: "SET_MAX_COST"; value: string }
  | { type: "SAVE_CONTENT"; title: string; specMarkdown: string; acceptanceCriteria: string[] }
  | { type: "SAVE_METADATA"; patch: UpdateWorkItemPayload }
  | { type: "APPROVE_SPEC" }
  | { type: "REQUEST_SPEC_CHANGES"; reason: string }
  | { type: "DECIDE_GATE"; gateId: string; decision: "approved" | "rejected" }
  | { type: "RESET_QUARANTINE" }
  | { type: "RESUME_EXTERNAL" }
  | { type: "DECLARE_BLOCKER"; reason: string }
  | { type: "MERGE_PR"; prNumber: number; headSha: string; mergeMethod?: VcsMergeMethod };

export type TicketPageEmittedEvent =
  | { type: "LOADED"; detail: WorkItemDetail }
  | { type: "MUTATED"; message: string }
  | { type: "NOTIFY_ERROR"; title: string; description: string };

type EventSchema<TType extends TicketPageEvent["type"]> = Omit<
  Extract<TicketPageEvent, { type: TType }>,
  "type"
>;

type EmittedSchema<TType extends TicketPageEmittedEvent["type"]> = Omit<
  Extract<TicketPageEmittedEvent, { type: TType }>,
  "type"
>;

function getErrorMessage(error: unknown, fallback: string): string {
  return error instanceof Error ? error.message : fallback;
}

function formatMergeError(error: unknown): string {
  const hasMessage =
    (error instanceof Error && error.message.trim().length > 0) ||
    (typeof error === "string" && error.trim().length > 0);
  return sanitizeVcsErrorMessage(hasMessage ? error : "Failed to merge pull request");
}

function validateResetInputs(context: TicketPageContext): QuarantineResetValidationResult | null {
  if (context.detail === null) {
    return null;
  }
  return validateAndBuildBudgetOverride(context.detail.workItem, {
    maxAttempts: context.maxAttemptsInput,
    maxFixRounds: context.maxFixRoundsInput,
    maxAgentTurns: context.maxTurnsInput,
    maxCostUsd: context.maxCostInput,
  });
}

function isSameTicketTarget(context: TicketPageContext, idOrKey: string): boolean {
  return (
    context.idOrKey === idOrKey ||
    context.detail?.workItem.id === idOrKey ||
    context.detail?.workItem.itemKey === idOrKey
  );
}

function loadTargetPatch(context: TicketPageContext, idOrKey: string): Partial<TicketPageContext> {
  const changed = idOrKey !== context.idOrKey;
  return {
    idOrKey,
    detail: changed ? null : context.detail,
    packetEntry: changed ? null : context.packetEntry,
    error: null,
    decisionNote: changed ? "" : context.decisionNote,
  };
}

function refreshTargetPatch(
  context: TicketPageContext,
  idOrKey: string
): Partial<TicketPageContext> {
  const sameItem = isSameTicketTarget(context, idOrKey);
  return {
    idOrKey,
    detail: sameItem ? context.detail : null,
    packetEntry: sameItem ? context.packetEntry : null,
    error: null,
  };
}

function hasDefinedMetadataField(patch: {
  title?: string;
  specMarkdown?: string;
  acceptanceCriteria?: string[];
  priority?: number;
  lane?: string | null;
  labels?: string[];
  isBrief?: boolean;
}): boolean {
  return (
    patch.title !== undefined ||
    patch.specMarkdown !== undefined ||
    patch.acceptanceCriteria !== undefined ||
    patch.priority !== undefined ||
    patch.lane !== undefined ||
    patch.labels !== undefined ||
    patch.isBrief !== undefined
  );
}

export const MIXED_WORK_ITEM_PATCH_MESSAGE =
  "A work item patch must dispatch a single command. Send metadata, spec-change feedback, and status as separate actions.";

export function workItemCommandFromPatch(patch: UpdateWorkItemPayload): {
  type: "update_work_item_metadata" | "request_spec_changes" | "change_status";
  title?: string;
  specMarkdown?: string;
  acceptanceCriteria?: string[];
  priority?: number;
  lane?: string | null;
  labels?: string[];
  isBrief?: boolean;
  expectedStatus?: UpdateWorkItemPayload["expectedStatus"];
  reason?: string;
  toStatus?: UpdateWorkItemPayload["status"];
} {
  const {
    status,
    specChangeReason,
    expectedStatus,
    title,
    specMarkdown,
    acceptanceCriteria,
    priority,
    lane,
    labels,
    isBrief,
  } = patch;
  const metadataPatch = {
    ...(title !== undefined ? { title } : {}),
    ...(specMarkdown !== undefined ? { specMarkdown } : {}),
    ...(acceptanceCriteria !== undefined ? { acceptanceCriteria } : {}),
    ...(priority !== undefined ? { priority } : {}),
    ...(lane !== undefined ? { lane } : {}),
    ...(labels !== undefined ? { labels } : {}),
    ...(isBrief !== undefined ? { isBrief } : {}),
  };
  const hasMetadata = hasDefinedMetadataField(metadataPatch);
  const hasSpecChange = specChangeReason !== undefined;
  const hasStatus = status !== undefined;
  if (Number(hasMetadata) + Number(hasSpecChange) + Number(hasStatus) > 1) {
    throw new Error(MIXED_WORK_ITEM_PATCH_MESSAGE);
  }
  if (specChangeReason !== undefined) {
    return {
      type: "request_spec_changes",
      reason: specChangeReason,
      ...(expectedStatus !== undefined ? { expectedStatus } : {}),
    };
  }
  if (status !== undefined) {
    return {
      type: "change_status",
      toStatus: status,
      ...(expectedStatus !== undefined ? { expectedStatus } : {}),
    };
  }
  return {
    type: "update_work_item_metadata",
    ...metadataPatch,
    ...(expectedStatus !== undefined ? { expectedStatus } : {}),
  };
}

async function applyWorkItemPatchViaCommands(
  workItemId: string,
  patch: UpdateWorkItemPayload
): Promise<WorkItemRecord> {
  const command = workItemCommandFromPatch(patch);
  if (command.type === "request_spec_changes") {
    const res = await sendWorkItemCommand(workItemId, {
      type: "request_spec_changes",
      reason: command.reason ?? "",
      ...(command.expectedStatus !== undefined ? { expectedStatus: command.expectedStatus } : {}),
    });
    return res.workItem;
  }
  if (command.type === "change_status") {
    if (command.toStatus === undefined) {
      throw new Error("change_status requires toStatus");
    }
    const res = await sendWorkItemCommand(workItemId, {
      type: "change_status",
      toStatus: command.toStatus,
      ...(command.expectedStatus !== undefined ? { expectedStatus: command.expectedStatus } : {}),
    });
    return res.workItem;
  }
  const res = await sendWorkItemCommand(workItemId, {
    type: "update_work_item_metadata",
    ...(command.title !== undefined ? { title: command.title } : {}),
    ...(command.specMarkdown !== undefined ? { specMarkdown: command.specMarkdown } : {}),
    ...(command.acceptanceCriteria !== undefined
      ? { acceptanceCriteria: command.acceptanceCriteria }
      : {}),
    ...(command.priority !== undefined ? { priority: command.priority } : {}),
    ...(command.lane !== undefined ? { lane: command.lane } : {}),
    ...(command.labels !== undefined ? { labels: command.labels } : {}),
    ...(command.isBrief !== undefined ? { isBrief: command.isBrief } : {}),
    ...(command.expectedStatus !== undefined ? { expectedStatus: command.expectedStatus } : {}),
  });
  return res.workItem;
}

const ticketPageSetup = setup({
  schemas: {
    context: types<TicketPageContext>(),
    events: {
      LOAD: types<EventSchema<"LOAD">>(),
      REFRESH: types<EventSchema<"REFRESH">>(),
      SET_DECISION_NOTE: types<EventSchema<"SET_DECISION_NOTE">>(),
      SET_MAX_ATTEMPTS: types<EventSchema<"SET_MAX_ATTEMPTS">>(),
      SET_MAX_FIX_ROUNDS: types<EventSchema<"SET_MAX_FIX_ROUNDS">>(),
      SET_MAX_TURNS: types<EventSchema<"SET_MAX_TURNS">>(),
      SET_MAX_COST: types<EventSchema<"SET_MAX_COST">>(),
      SAVE_CONTENT: types<EventSchema<"SAVE_CONTENT">>(),
      SAVE_METADATA: types<EventSchema<"SAVE_METADATA">>(),
      APPROVE_SPEC: types<void>(),
      REQUEST_SPEC_CHANGES: types<EventSchema<"REQUEST_SPEC_CHANGES">>(),
      DECIDE_GATE: types<EventSchema<"DECIDE_GATE">>(),
      RESET_QUARANTINE: types<void>(),
      RESUME_EXTERNAL: types<void>(),
      DECLARE_BLOCKER: types<EventSchema<"DECLARE_BLOCKER">>(),
      MERGE_PR: types<EventSchema<"MERGE_PR">>(),
    },
    emitted: {
      LOADED: types<EmittedSchema<"LOADED">>(),
      MUTATED: types<EmittedSchema<"MUTATED">>(),
      NOTIFY_ERROR: types<EmittedSchema<"NOTIFY_ERROR">>(),
    },
  },
  actors: {
    fetchTicketBundle: createAsyncLogic({
      schemas: {
        input: types<{ idOrKey: string }>(),
        output: types<TicketBundleOutput>(),
      },
      run: async ({ input }): Promise<TicketBundleOutput> => {
        const detail = await fetchWorkItemDetail(input.idOrKey);
        const packetKey =
          detail.pullRequests.find((pr) => pr.verificationR2Key)?.verificationR2Key ??
          detail.artifactUris.find((u) => u.r2Key.includes("verification-"))?.r2Key ??
          null;

        if (!packetKey) {
          return { detail, packetEntry: null };
        }

        try {
          const packet = await fetchVerificationPacket(packetKey);
          return {
            detail,
            packetEntry: { key: packetKey, packet, error: null },
          };
        } catch (err) {
          return {
            detail,
            packetEntry: {
              key: packetKey,
              packet: null,
              error: getErrorMessage(err, "Failed to load verification packet"),
            },
          };
        }
      },
    }),
    updateWorkItem: createAsyncLogic({
      schemas: {
        input: types<{ workItemId: string; patch: UpdateWorkItemPayload }>(),
        output: types<WorkItemRecord>(),
      },
      run: async ({ input }): Promise<WorkItemRecord> =>
        applyWorkItemPatchViaCommands(input.workItemId, input.patch),
    }),
    decideGate: createAsyncLogic({
      schemas: {
        input: types<{
          workItemId: string;
          gateId: string;
          decision: "approved" | "rejected";
          decisionNote: string;
        }>(),
        output: types<{ decision: "approved" | "rejected" }>(),
      },
      run: async ({ input }): Promise<{ decision: "approved" | "rejected" }> => {
        const trimmedNote = input.decisionNote.trim();
        await sendWorkItemCommand(input.workItemId, {
          type: "decide_approval_gate",
          gateId: input.gateId,
          decision: input.decision,
          decisionNote: trimmedNote.length > 0 ? trimmedNote : undefined,
        });
        return { decision: input.decision };
      },
    }),
    resetQuarantine: createAsyncLogic({
      schemas: {
        input: types<{ workItemId: string; budgetOverride?: Partial<WorkItemBudget> }>(),
        output: types<unknown>(),
      },
      run: async ({ input }): Promise<unknown> =>
        sendWorkItemCommand(input.workItemId, {
          type: "reset_quarantine",
          budgetOverride: input.budgetOverride,
        }),
    }),
    resumeExternal: createAsyncLogic({
      schemas: {
        input: types<{ workItemId: string }>(),
        output: types<unknown>(),
      },
      run: async ({ input }): Promise<unknown> =>
        sendWorkItemCommand(input.workItemId, { type: "resume_from_external" }),
    }),
    declareBlocker: createAsyncLogic({
      schemas: {
        input: types<{ workItemId: string; fencingToken: number; reason: string }>(),
        output: types<{ status: WorkItemStatus }>(),
      },
      run: async ({ input }): Promise<{ status: WorkItemStatus }> => {
        const res = await sendWorkItemCommand(input.workItemId, {
          type: "declare_blocker",
          fencingToken: input.fencingToken,
          reason: input.reason,
        });
        return { status: res.status };
      },
    }),
    approveSpec: createAsyncLogic({
      schemas: {
        input: types<{ workItemId: string }>(),
        output: types<{ itemKey: string }>(),
      },
      run: async ({ input }): Promise<{ itemKey: string }> => {
        const res = await sendWorkItemCommand(input.workItemId, { type: "approve_spec" });
        return { itemKey: res.workItem.itemKey };
      },
    }),
    requestSpecChanges: createAsyncLogic({
      schemas: {
        input: types<{ workItemId: string; reason: string }>(),
        output: types<{ itemKey: string }>(),
      },
      run: async ({ input }): Promise<{ itemKey: string }> => {
        const res = await sendWorkItemCommand(input.workItemId, {
          type: "request_spec_changes",
          reason: input.reason,
        });
        return { itemKey: res.workItem.itemKey };
      },
    }),
    mergePr: createAsyncLogic({
      schemas: {
        input: types<{
          workItemId: string;
          prNumber: number;
          headSha: string;
          mergeMethod?: VcsMergeMethod;
        }>(),
        output: types<MergeWorkItemPullRequestResult>(),
      },
      run: async ({ input }): Promise<MergeWorkItemPullRequestResult> =>
        mergeWorkItemPullRequest(input.workItemId, {
          prNumber: input.prNumber,
          headSha: input.headSha,
          ...(input.mergeMethod !== undefined ? { mergeMethod: input.mergeMethod } : {}),
        }),
    }),
  },
});

export const ticketPageMachine = ticketPageSetup.createMachine({
  id: "ticketPage",
  initial: "idle",
  context: {
    idOrKey: null,
    detail: null,
    packetEntry: null,
    error: null,
    decisionNote: "",
    maxAttemptsInput: "",
    maxFixRoundsInput: "",
    maxTurnsInput: "",
    maxCostInput: "",
  },
  on: {
    LOAD: ({ context, event }) => {
      if (event.idOrKey.trim().length === 0 || event.idOrKey === context.idOrKey) {
        return;
      }
      return {
        target: ".loading",
        reenter: true,
        context: loadTargetPatch(context, event.idOrKey),
      };
    },
    SET_DECISION_NOTE: ({ event }) => ({
      context: { decisionNote: event.value },
    }),
    SET_MAX_ATTEMPTS: ({ event }) => ({
      context: { maxAttemptsInput: event.value },
    }),
    SET_MAX_FIX_ROUNDS: ({ event }) => ({
      context: { maxFixRoundsInput: event.value },
    }),
    SET_MAX_TURNS: ({ event }) => ({
      context: { maxTurnsInput: event.value },
    }),
    SET_MAX_COST: ({ event }) => ({
      context: { maxCostInput: event.value },
    }),
  },
  states: {
    idle: {
      on: {
        LOAD: ({ context, event }) => {
          if (event.idOrKey.trim().length === 0) {
            return;
          }
          return {
            target: "loading",
            context: loadTargetPatch(context, event.idOrKey),
          };
        },
      },
    },
    loading: {
      invoke: {
        src: "fetchTicketBundle",
        input: ({ context }) => ({
          idOrKey: context.idOrKey ?? "",
        }),
        onDone: ({ event }, enq) => {
          const loaded = event.output.detail;
          const defaults = getDefaultQuarantineResetInputs(loaded.workItem);
          enq.emit({
            type: "LOADED",
            detail: loaded,
          });
          return {
            target: "ready",
            context: {
              detail: loaded,
              packetEntry: event.output.packetEntry,
              error: null,
              maxAttemptsInput: defaults.maxAttempts,
              maxFixRoundsInput: defaults.maxFixRounds,
              maxTurnsInput: defaults.maxAgentTurns,
              maxCostInput: defaults.maxCostUsd,
            },
          };
        },
        onError: ({ event }, enq) => {
          if (event.error instanceof ApiError && event.error.status === 404) {
            return {
              target: "notFound",
              context: {
                detail: null,
                packetEntry: null,
                error: getErrorMessage(event.error, "Work item not found"),
              },
            };
          }
          const description = getErrorMessage(event.error, "Failed to load work item details");
          enq.emit({
            type: "NOTIFY_ERROR",
            title: "Failed to load work item",
            description,
          });
          return {
            target: "error",
            context: { error: description },
          };
        },
      },
      on: {
        REFRESH: ({ context, event }) => {
          if (event.idOrKey.trim().length === 0) {
            return;
          }
          return {
            target: "loading",
            reenter: true,
            context: refreshTargetPatch(context, event.idOrKey),
          };
        },
      },
    },
    ready: {
      on: {
        REFRESH: ({ context, event }) => {
          if (event.idOrKey.trim().length === 0) {
            return;
          }
          return {
            target: "loading",
            context: refreshTargetPatch(context, event.idOrKey),
          };
        },
        SAVE_CONTENT: ({ context }) => {
          if (context.detail === null) {
            return;
          }
          return { target: "savingContent", context: { error: null } };
        },
        SAVE_METADATA: ({ context }) => {
          if (context.detail === null) {
            return;
          }
          return { target: "savingMetadata", context: { error: null } };
        },
        APPROVE_SPEC: ({ context }) => {
          if (context.detail === null) {
            return;
          }
          return { target: "approvingSpec", context: { error: null } };
        },
        REQUEST_SPEC_CHANGES: ({ context }) => {
          if (context.detail === null) {
            return;
          }
          return { target: "requestingSpecChanges", context: { error: null } };
        },
        DECIDE_GATE: {
          target: "submittingGateDecision",
          context: { error: null },
        },
        RESET_QUARANTINE: ({ context }, enq) => {
          const validation = validateResetInputs(context);
          if (validation === null) {
            return;
          }
          if (validation.budgetOverride === null) {
            const firstError =
              Object.values(validation.fieldErrors).find((msg) => typeof msg === "string") ??
              "Check budget override values.";
            enq.emit({
              type: "NOTIFY_ERROR",
              title: "Invalid budget override",
              description: firstError,
            });
            return;
          }
          return { target: "resettingQuarantine", context: { error: null } };
        },
        RESUME_EXTERNAL: ({ context }) => {
          if (context.detail === null) {
            return;
          }
          return { target: "resumingExternal", context: { error: null } };
        },
        DECLARE_BLOCKER: ({ context }) => {
          if (context.detail === null) {
            return;
          }
          return { target: "declaringBlocker", context: { error: null } };
        },
        MERGE_PR: ({ context }) => {
          if (
            context.detail === null ||
            context.detail.mergeEligibility?.eligible !== true ||
            context.detail.mergeEligibility.pr === null
          ) {
            return;
          }
          return { target: "mergingPr", context: { error: null } };
        },
      },
    },
    notFound: {
      on: {
        LOAD: ({ context, event }) => {
          if (event.idOrKey.trim().length === 0) {
            return;
          }
          return {
            target: "loading",
            context: loadTargetPatch(context, event.idOrKey),
          };
        },
        REFRESH: ({ context, event }) => {
          if (event.idOrKey.trim().length === 0) {
            return;
          }
          return {
            target: "loading",
            context: refreshTargetPatch(context, event.idOrKey),
          };
        },
      },
    },
    error: {
      on: {
        LOAD: ({ context, event }) => {
          if (event.idOrKey.trim().length === 0) {
            return;
          }
          return {
            target: "loading",
            context: loadTargetPatch(context, event.idOrKey),
          };
        },
        REFRESH: ({ context, event }) => {
          if (event.idOrKey.trim().length === 0) {
            return;
          }
          return {
            target: "loading",
            context: refreshTargetPatch(context, event.idOrKey),
          };
        },
      },
    },
    savingContent: {
      invoke: {
        src: "updateWorkItem",
        input: ({ context, event }) => {
          assertEvent(event, "SAVE_CONTENT");
          return {
            workItemId: context.detail?.workItem.id ?? context.idOrKey ?? "",
            patch: {
              title: event.title,
              specMarkdown: event.specMarkdown,
              acceptanceCriteria: event.acceptanceCriteria,
            },
          };
        },
        onDone: ({ context, event }, enq) => {
          enq.emit({
            type: "MUTATED",
            message: `Saved ${event.output?.itemKey ?? context.detail?.workItem.itemKey ?? "work item"}`,
          });
          return { target: "loading" };
        },
        onError: ({ event }, enq) => {
          const description = getErrorMessage(event.error, "Failed to save ticket content");
          enq.emit({
            type: "NOTIFY_ERROR",
            title: "Save failed",
            description,
          });
          return {
            target: "ready",
            context: { error: description },
          };
        },
      },
    },
    savingMetadata: {
      invoke: {
        src: "updateWorkItem",
        input: ({ context, event }) => {
          assertEvent(event, "SAVE_METADATA");
          return {
            workItemId: context.detail?.workItem.id ?? context.idOrKey ?? "",
            patch: event.patch,
          };
        },
        onDone: ({ context, event }, enq) => {
          enq.emit({
            type: "MUTATED",
            message: `Updated ${event.output?.itemKey ?? context.detail?.workItem.itemKey ?? "work item"}`,
          });
          return { target: "loading" };
        },
        onError: ({ event }, enq) => {
          const description = getErrorMessage(event.error, "Failed to update ticket metadata");
          enq.emit({
            type: "NOTIFY_ERROR",
            title: "Update failed",
            description,
          });
          return {
            target: "ready",
            context: { error: description },
          };
        },
      },
    },
    submittingGateDecision: {
      invoke: {
        src: "decideGate",
        input: ({ context, event }) => {
          assertEvent(event, "DECIDE_GATE");
          return {
            workItemId: context.detail?.workItem.id ?? context.idOrKey ?? "",
            gateId: event.gateId,
            decision: event.decision,
            decisionNote: context.decisionNote,
          };
        },
        onDone: ({ context, event }, enq) => {
          enq.emit({
            type: "MUTATED",
            message:
              event.output.decision === "approved"
                ? `Approved gate on ${context.detail?.workItem.itemKey ?? "work item"}`
                : `Requested changes on ${context.detail?.workItem.itemKey ?? "work item"}`,
          });
          return {
            target: "loading",
            context: { decisionNote: "" },
          };
        },
        onError: ({ event }, enq) => {
          const description = getErrorMessage(event.error, "Failed to decide approval gate");
          enq.emit({
            type: "NOTIFY_ERROR",
            title: "Gate decision failed",
            description,
          });
          return {
            target: "ready",
            context: { error: description },
          };
        },
      },
    },
    resettingQuarantine: {
      invoke: {
        src: "resetQuarantine",
        input: ({ context }) => ({
          workItemId: context.detail?.workItem.id ?? context.idOrKey ?? "",
          budgetOverride: validateResetInputs(context)?.budgetOverride ?? {},
        }),
        onDone: ({ context }, enq) => {
          enq.emit({
            type: "MUTATED",
            message: `Reset quarantine budget for ${context.detail?.workItem.itemKey ?? "work item"}`,
          });
          return { target: "loading" };
        },
        onError: ({ event }, enq) => {
          const description = getErrorMessage(event.error, "Failed to reset quarantine");
          enq.emit({
            type: "NOTIFY_ERROR",
            title: "Reset quarantine failed",
            description,
          });
          return {
            target: "ready",
            context: { error: description },
          };
        },
      },
    },
    resumingExternal: {
      invoke: {
        src: "resumeExternal",
        input: ({ context }) => ({
          workItemId: context.detail?.workItem.id ?? context.idOrKey ?? "",
        }),
        onDone: ({ context }, enq) => {
          enq.emit({
            type: "MUTATED",
            message: `Resumed ${context.detail?.workItem.itemKey ?? "work item"} to ready`,
          });
          return { target: "loading" };
        },
        onError: ({ event }, enq) => {
          const description = getErrorMessage(
            event.error,
            "Failed to resume work item from external wait"
          );
          enq.emit({
            type: "NOTIFY_ERROR",
            title: "Resume failed",
            description,
          });
          return {
            target: "ready",
            context: { error: description },
          };
        },
      },
    },
    approvingSpec: {
      invoke: {
        src: "approveSpec",
        input: ({ context }) => ({
          workItemId: context.detail?.workItem.id ?? context.idOrKey ?? "",
        }),
        onDone: ({ event }, enq) => {
          enq.emit({
            type: "MUTATED",
            message: `Approved spec on ${event.output.itemKey}`,
          });
          return { target: "loading" };
        },
        onError: ({ event }, enq) => {
          const description = getErrorMessage(event.error, "Failed to approve spec");
          enq.emit({
            type: "NOTIFY_ERROR",
            title: "Spec approval failed",
            description,
          });
          return {
            target: "ready",
            context: { error: description },
          };
        },
      },
    },
    requestingSpecChanges: {
      invoke: {
        src: "requestSpecChanges",
        input: ({ context, event }) => {
          assertEvent(event, "REQUEST_SPEC_CHANGES");
          return {
            workItemId: context.detail?.workItem.id ?? context.idOrKey ?? "",
            reason: event.reason,
          };
        },
        onDone: ({ event }, enq) => {
          enq.emit({
            type: "MUTATED",
            message: `Requested spec changes on ${event.output.itemKey}`,
          });
          return { target: "loading" };
        },
        onError: ({ event }, enq) => {
          const description = getErrorMessage(event.error, "Failed to request spec changes");
          enq.emit({
            type: "NOTIFY_ERROR",
            title: "Spec change request failed",
            description,
          });
          return {
            target: "ready",
            context: { error: description },
          };
        },
      },
    },
    declaringBlocker: {
      invoke: {
        src: "declareBlocker",
        input: ({ context, event }) => {
          assertEvent(event, "DECLARE_BLOCKER");
          return {
            workItemId: context.detail?.workItem.id ?? context.idOrKey ?? "",
            fencingToken: context.detail?.workItem.activeFencingToken ?? 0,
            reason: event.reason,
          };
        },
        onDone: ({ context }, enq) => {
          enq.emit({
            type: "MUTATED",
            message: `Declared blocker on ${context.detail?.workItem.itemKey ?? "work item"}`,
          });
          return { target: "loading" };
        },
        onError: ({ event }, enq) => {
          const description = getErrorMessage(event.error, "Failed to declare blocker");
          enq.emit({
            type: "NOTIFY_ERROR",
            title: "Declare blocker failed",
            description,
          });
          return {
            target: "ready",
            context: { error: description },
          };
        },
      },
    },
    mergingPr: {
      invoke: {
        src: "mergePr",
        input: ({ context, event }) => {
          assertEvent(event, "MERGE_PR");
          return {
            workItemId: context.detail?.workItem.id ?? context.idOrKey ?? "",
            prNumber: event.prNumber,
            headSha: event.headSha,
            ...(event.mergeMethod !== undefined ? { mergeMethod: event.mergeMethod } : {}),
          };
        },
        onDone: ({ context, event }, enq) => {
          enq.emit({
            type: "MUTATED",
            message: `Merged PR #${event.output.prNumber} for ${context.detail?.workItem.itemKey ?? "work item"}`,
          });
          return { target: "loading" };
        },
        onError: ({ event }, enq) => {
          const description = formatMergeError(event.error);
          enq.emit({
            type: "NOTIFY_ERROR",
            title: "Merge PR failed",
            description,
          });
          return {
            target: "ready",
            context: { error: description },
          };
        },
      },
    },
  },
});

export type TicketPageSnapshot = SnapshotFrom<typeof ticketPageMachine>;
