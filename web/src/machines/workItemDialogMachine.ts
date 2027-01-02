import { assertEvent, createAsyncLogic, type SnapshotFrom, setup, types } from "xstate";
import { WORK_ITEM_STATUS_META } from "../../../src/domain/state-machine";
import { sanitizeVcsErrorMessage } from "../../../src/lib/errors";
import {
  fetchWorkItemDetail,
  type MergeWorkItemPullRequestResult,
  mergeWorkItemPullRequest,
  sendWorkItemCommand,
  updateWorkItem,
  type VcsMergeMethod,
  type WorkItemBudget,
  type WorkItemDetail,
  type WorkItemStatus,
} from "../api";
import {
  getDefaultQuarantineResetInputs,
  type QuarantineResetValidationResult,
  validateAndBuildBudgetOverride,
} from "../lib/budgetReset";

export interface WorkItemDialogContext {
  workItemId: string | null;
  detail: WorkItemDetail | null;
  error: string | null;
  decisionNote: string;
  maxAttemptsInput: string;
  maxFixRoundsInput: string;
  maxTurnsInput: string;
  maxCostInput: string;
}

export type WorkItemDialogEvent =
  | { type: "OPEN"; workItemId: string | null }
  | { type: "REFRESH"; workItemId: string }
  | { type: "CLOSE" }
  | { type: "SET_DECISION_NOTE"; value: string }
  | { type: "SET_MAX_ATTEMPTS"; value: string }
  | { type: "SET_MAX_FIX_ROUNDS"; value: string }
  | { type: "SET_MAX_TURNS"; value: string }
  | { type: "SET_MAX_COST"; value: string }
  | { type: "DECIDE_GATE"; gateId: string; decision: "approved" | "rejected" }
  | { type: "RESET_QUARANTINE" }
  | { type: "RESUME_EXTERNAL" }
  | { type: "DECLARE_BLOCKER"; reason: string }
  | {
      type: "CHANGE_STATUS";
      status: WorkItemStatus;
      expectedStatus: WorkItemStatus;
      reason?: string;
    }
  | { type: "APPROVE_SPEC" }
  | { type: "REQUEST_SPEC_CHANGES"; reason: string }
  | { type: "MERGE_PR"; prNumber: number; headSha: string; mergeMethod?: VcsMergeMethod };

export type WorkItemDialogEmittedEvent =
  | { type: "MUTATED"; message: string }
  | { type: "NOTIFY_ERROR"; title: string; description: string };

type EventSchema<TType extends WorkItemDialogEvent["type"]> = Omit<
  Extract<WorkItemDialogEvent, { type: TType }>,
  "type"
>;

type EmittedSchema<TType extends WorkItemDialogEmittedEvent["type"]> = Omit<
  Extract<WorkItemDialogEmittedEvent, { type: TType }>,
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

function validateResetInputs(
  context: WorkItemDialogContext
): QuarantineResetValidationResult | null {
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

const workItemDialogSetup = setup({
  schemas: {
    context: types<WorkItemDialogContext>(),
    events: {
      OPEN: types<EventSchema<"OPEN">>(),
      REFRESH: types<EventSchema<"REFRESH">>(),
      CLOSE: types<void>(),
      SET_DECISION_NOTE: types<EventSchema<"SET_DECISION_NOTE">>(),
      SET_MAX_ATTEMPTS: types<EventSchema<"SET_MAX_ATTEMPTS">>(),
      SET_MAX_FIX_ROUNDS: types<EventSchema<"SET_MAX_FIX_ROUNDS">>(),
      SET_MAX_TURNS: types<EventSchema<"SET_MAX_TURNS">>(),
      SET_MAX_COST: types<EventSchema<"SET_MAX_COST">>(),
      DECIDE_GATE: types<EventSchema<"DECIDE_GATE">>(),
      RESET_QUARANTINE: types<void>(),
      RESUME_EXTERNAL: types<void>(),
      DECLARE_BLOCKER: types<EventSchema<"DECLARE_BLOCKER">>(),
      CHANGE_STATUS: types<EventSchema<"CHANGE_STATUS">>(),
      APPROVE_SPEC: types<void>(),
      REQUEST_SPEC_CHANGES: types<EventSchema<"REQUEST_SPEC_CHANGES">>(),
      MERGE_PR: types<EventSchema<"MERGE_PR">>(),
    },
    emitted: {
      MUTATED: types<EmittedSchema<"MUTATED">>(),
      NOTIFY_ERROR: types<EmittedSchema<"NOTIFY_ERROR">>(),
    },
  },
  actors: {
    fetchDetail: createAsyncLogic({
      schemas: {
        input: types<{ workItemId: string }>(),
        output: types<WorkItemDetail>(),
      },
      run: async ({ input }): Promise<WorkItemDetail> => fetchWorkItemDetail(input.workItemId),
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
    changeStatus: createAsyncLogic({
      schemas: {
        input: types<{
          workItemId: string;
          status: WorkItemStatus;
          expectedStatus: WorkItemStatus;
          reason?: string;
        }>(),
        output: types<{ status: WorkItemStatus }>(),
      },
      run: async ({ input }): Promise<{ status: WorkItemStatus }> => {
        const updated = await updateWorkItem(input.workItemId, {
          status: input.status,
          expectedStatus: input.expectedStatus,
          ...(input.reason !== undefined ? { reason: input.reason } : {}),
        });
        return { status: updated.status };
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

export const workItemDialogMachine = workItemDialogSetup.createMachine({
  id: "workItemDialog",
  initial: "closed",
  context: {
    workItemId: null,
    detail: null,
    error: null,
    decisionNote: "",
    maxAttemptsInput: "",
    maxFixRoundsInput: "",
    maxTurnsInput: "",
    maxCostInput: "",
  },
  on: {
    CLOSE: {
      target: ".closed",
      context: {
        workItemId: null,
        detail: null,
        error: null,
        decisionNote: "",
      },
    },
    OPEN: ({ context, event }) => {
      if (event.workItemId === null && context.workItemId !== null) {
        return {
          target: ".closed",
          context: {
            workItemId: null,
            detail: null,
            error: null,
            decisionNote: "",
          },
        };
      }
      if (event.workItemId !== null && event.workItemId !== context.workItemId) {
        return {
          target: ".loading",
          reenter: true,
          context: {
            workItemId: event.workItemId,
            detail: null,
            error: null,
            decisionNote: "",
          },
        };
      }
      return;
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
    closed: {
      on: {
        OPEN: ({ event }) => {
          if (event.workItemId === null) {
            return;
          }
          return {
            target: "loading",
            context: {
              workItemId: event.workItemId,
              detail: null,
              error: null,
              decisionNote: "",
            },
          };
        },
      },
    },
    loading: {
      invoke: {
        src: "fetchDetail",
        input: ({ context }) => ({
          workItemId: context.workItemId ?? "",
        }),
        onDone: ({ event }) => {
          const loaded = event.output;
          const defaults = getDefaultQuarantineResetInputs(loaded.workItem);
          return {
            target: "ready",
            context: {
              detail: loaded,
              error: null,
              maxAttemptsInput: defaults.maxAttempts,
              maxFixRoundsInput: defaults.maxFixRounds,
              maxTurnsInput: defaults.maxAgentTurns,
              maxCostInput: defaults.maxCostUsd,
            },
          };
        },
        onError: ({ event }, enq) => {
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
          if (event.workItemId.length === 0) {
            return;
          }
          return {
            target: "loading",
            reenter: true,
            context: {
              workItemId: event.workItemId,
              detail: context.workItemId === event.workItemId ? context.detail : null,
              error: null,
            },
          };
        },
      },
    },
    ready: {
      on: {
        REFRESH: ({ context, event }) => {
          if (event.workItemId.length === 0) {
            return;
          }
          return {
            target: "loading",
            context: {
              workItemId: event.workItemId,
              detail: context.workItemId === event.workItemId ? context.detail : null,
              error: null,
            },
          };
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
          return {
            target: "resettingQuarantine",
            context: { error: null },
          };
        },
        RESUME_EXTERNAL: ({ context }) => {
          if (context.detail === null) {
            return;
          }
          return {
            target: "resumingExternal",
            context: { error: null },
          };
        },
        DECLARE_BLOCKER: ({ context }) => {
          if (context.detail === null) {
            return;
          }
          return {
            target: "declaringBlocker",
            context: { error: null },
          };
        },
        CHANGE_STATUS: ({ context }) => {
          if (context.detail === null) {
            return;
          }
          return {
            target: "updatingStatus",
            context: { error: null },
          };
        },
        APPROVE_SPEC: ({ context }) => {
          if (context.detail === null) {
            return;
          }
          return {
            target: "approvingSpec",
            context: { error: null },
          };
        },
        REQUEST_SPEC_CHANGES: ({ context }) => {
          if (context.detail === null) {
            return;
          }
          return {
            target: "requestingSpecChanges",
            context: { error: null },
          };
        },
        MERGE_PR: ({ context }) => {
          if (
            context.detail === null ||
            context.detail.mergeEligibility?.eligible !== true ||
            context.detail.mergeEligibility.pr === null
          ) {
            return;
          }
          return {
            target: "mergingPr",
            context: { error: null },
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
            workItemId: context.detail?.workItem.id ?? context.workItemId ?? "",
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
          workItemId: context.detail?.workItem.id ?? context.workItemId ?? "",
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
          workItemId: context.detail?.workItem.id ?? context.workItemId ?? "",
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
    declaringBlocker: {
      invoke: {
        src: "declareBlocker",
        input: ({ context, event }) => {
          assertEvent(event, "DECLARE_BLOCKER");
          return {
            workItemId: context.detail?.workItem.id ?? context.workItemId ?? "",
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
    approvingSpec: {
      invoke: {
        src: "approveSpec",
        input: ({ context }) => ({
          workItemId: context.detail?.workItem.id ?? context.workItemId ?? "",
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
            workItemId: context.detail?.workItem.id ?? context.workItemId ?? "",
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
    updatingStatus: {
      invoke: {
        src: "changeStatus",
        input: ({ context, event }) => {
          assertEvent(event, "CHANGE_STATUS");
          return {
            workItemId: context.detail?.workItem.id ?? context.workItemId ?? "",
            status: event.status,
            expectedStatus: event.expectedStatus,
            ...(event.reason !== undefined ? { reason: event.reason } : {}),
          };
        },
        onDone: ({ context, event }, enq) => {
          enq.emit({
            type: "MUTATED",
            message: `Moved ${context.detail?.workItem.itemKey ?? "work item"} to ${WORK_ITEM_STATUS_META[event.output.status].label}`,
          });
          return { target: "loading" };
        },
        onError: ({ event }, enq) => {
          const description = getErrorMessage(event.error, "Failed to update work item status");
          enq.emit({
            type: "NOTIFY_ERROR",
            title: "Status update failed",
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
            workItemId: context.detail?.workItem.id ?? context.workItemId ?? "",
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
    error: {
      on: {
        REFRESH: ({ context, event }) => {
          if (event.workItemId.length === 0) {
            return;
          }
          return {
            target: "loading",
            context: {
              workItemId: event.workItemId,
              detail: context.workItemId === event.workItemId ? context.detail : null,
              error: null,
            },
          };
        },
      },
    },
  },
});

export type WorkItemDialogSnapshot = SnapshotFrom<typeof workItemDialogMachine>;
