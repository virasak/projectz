import { assertEvent, assign, emit, fromPromise, setup, type SnapshotFrom } from "xstate";
import {
  decideApprovalGate,
  fetchWorkItemDetail,
  resetQuarantine,
  resumeFromExternal,
  type WorkItemBudget,
  type WorkItemDetail,
} from "../api";

export interface WorkItemDialogContext {
  workItemId: string | null;
  detail: WorkItemDetail | null;
  error: string | null;
  decisionNote: string;
  maxTurnsInput: string;
  maxCostInput: string;
}

export type WorkItemDialogEvent =
  | { type: "OPEN"; workItemId: string | null }
  | { type: "REFRESH"; workItemId: string }
  | { type: "CLOSE" }
  | { type: "SET_DECISION_NOTE"; value: string }
  | { type: "SET_MAX_TURNS"; value: string }
  | { type: "SET_MAX_COST"; value: string }
  | { type: "DECIDE_GATE"; gateId: string; decision: "approved" | "rejected" }
  | { type: "RESET_QUARANTINE" }
  | { type: "RESUME_EXTERNAL" };

export type WorkItemDialogEmittedEvent =
  | { type: "MUTATED"; message: string }
  | { type: "NOTIFY_ERROR"; title: string; description: string };

function getErrorMessage(error: unknown, fallback: string): string {
  return error instanceof Error ? error.message : fallback;
}

function buildResetBudgetOverride(maxTurnsInput: string, maxCostInput: string): Partial<WorkItemBudget> {
  const parsedTurns = Number.parseInt(maxTurnsInput.trim(), 10);
  const parsedCost = Number.parseFloat(maxCostInput.trim());
  const budgetOverride: Partial<WorkItemBudget> = {};
  if (Number.isInteger(parsedTurns) && parsedTurns > 0) {
    budgetOverride.maxAgentTurns = parsedTurns;
  }
  if (Number.isFinite(parsedCost) && parsedCost > 0) {
    budgetOverride.maxCostUsd = parsedCost;
  }
  return budgetOverride;
}

const workItemDialogSetup = setup({
  types: {
    context: {} as WorkItemDialogContext,
    events: {} as WorkItemDialogEvent,
    emitted: {} as WorkItemDialogEmittedEvent,
  },
  actors: {
    fetchDetail: fromPromise(
      async ({ input }: { input: { workItemId: string } }): Promise<WorkItemDetail> =>
        fetchWorkItemDetail(input.workItemId)
    ),
    decideGate: fromPromise(
      async ({
        input,
      }: {
        input: { gateId: string; decision: "approved" | "rejected"; decisionNote: string };
      }): Promise<{ decision: "approved" | "rejected" }> => {
        await decideApprovalGate(input.gateId, input.decision, input.decisionNote);
        return { decision: input.decision };
      }
    ),
    resetQuarantine: fromPromise(
      async ({
        input,
      }: {
        input: { workItemId: string; budgetOverride?: Partial<WorkItemBudget> };
      }): Promise<unknown> => resetQuarantine(input.workItemId, input.budgetOverride)
    ),
    resumeExternal: fromPromise(
      async ({ input }: { input: { workItemId: string } }): Promise<unknown> =>
        resumeFromExternal(input.workItemId)
    ),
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
    maxTurnsInput: "",
    maxCostInput: "",
  },
  on: {
    CLOSE: {
      target: ".closed",
      actions: assign({
        workItemId: null,
        detail: null,
        error: null,
        decisionNote: "",
      }),
    },
    OPEN: [
      {
        guard: ({ context, event }) => event.workItemId === null && context.workItemId !== null,
        target: ".closed",
        actions: assign({
          workItemId: null,
          detail: null,
          error: null,
          decisionNote: "",
        }),
      },
      {
        guard: ({ context, event }) =>
          event.workItemId !== null && event.workItemId !== context.workItemId,
        target: ".loading",
        reenter: true,
        actions: assign(({ event }) => ({
          workItemId: event.workItemId,
          detail: null,
          error: null,
          decisionNote: "",
        })),
      },
    ],
    SET_DECISION_NOTE: {
      actions: assign({
        decisionNote: ({ event }) => event.value,
      }),
    },
    SET_MAX_TURNS: {
      actions: assign({
        maxTurnsInput: ({ event }) => event.value,
      }),
    },
    SET_MAX_COST: {
      actions: assign({
        maxCostInput: ({ event }) => event.value,
      }),
    },
  },
  states: {
    closed: {
      on: {
        OPEN: {
          guard: ({ event }) => event.workItemId !== null,
          target: "loading",
          actions: assign(({ event }) => ({
            workItemId: event.workItemId,
            detail: null,
            error: null,
            decisionNote: "",
          })),
        },
      },
    },
    loading: {
      invoke: {
        src: "fetchDetail",
        input: ({ context }) => ({
          workItemId: context.workItemId ?? "",
        }),
        onDone: {
          target: "ready",
          actions: assign(({ event }) => {
            const loaded = event.output;
            return {
              detail: loaded,
              error: null,
              maxTurnsInput: String(
                Math.max(loaded.workItem.budget.maxAgentTurns * 2, loaded.workItem.turnsUsed + 40)
              ),
              maxCostInput: Math.max(
                loaded.workItem.budget.maxCostUsd * 2,
                loaded.workItem.costUsdUsed + 3
              ).toFixed(2),
            };
          }),
        },
        onError: {
          target: "error",
          actions: [
            assign({
              error: ({ event }) => getErrorMessage(event.error, "Failed to load work item details"),
            }),
            emit(({ event }) => ({
              type: "NOTIFY_ERROR" as const,
              title: "Failed to load work item",
              description: getErrorMessage(event.error, "Failed to load work item details"),
            })),
          ],
        },
      },
      on: {
        REFRESH: {
          guard: ({ event }) => event.workItemId.length > 0,
          target: "loading",
          reenter: true,
          actions: assign(({ context, event }) => ({
            workItemId: event.workItemId,
            detail: context.workItemId === event.workItemId ? context.detail : null,
            error: null,
          })),
        },
      },
    },
    ready: {
      on: {
        REFRESH: {
          guard: ({ event }) => event.workItemId.length > 0,
          target: "loading",
          actions: assign(({ context, event }) => ({
            workItemId: event.workItemId,
            detail: context.workItemId === event.workItemId ? context.detail : null,
            error: null,
          })),
        },
        DECIDE_GATE: {
          target: "submittingGateDecision",
          actions: assign({ error: null }),
        },
        RESET_QUARANTINE: {
          guard: ({ context }) => context.detail !== null,
          target: "resettingQuarantine",
          actions: assign({ error: null }),
        },
        RESUME_EXTERNAL: {
          guard: ({ context }) => context.detail !== null,
          target: "resumingExternal",
          actions: assign({ error: null }),
        },
      },
    },
    submittingGateDecision: {
      invoke: {
        src: "decideGate",
        input: ({ context, event }) => {
          assertEvent(event, "DECIDE_GATE");
          return {
            gateId: event.gateId,
            decision: event.decision,
            decisionNote: context.decisionNote,
          };
        },
        onDone: {
          target: "loading",
          actions: [
            assign({ decisionNote: "" }),
            emit(({ context, event }) => ({
              type: "MUTATED" as const,
              message:
                event.output.decision === "approved"
                  ? `Approved gate on ${context.detail?.workItem.itemKey ?? "work item"}`
                  : `Requested changes on ${context.detail?.workItem.itemKey ?? "work item"}`,
            })),
          ],
        },
        onError: {
          target: "ready",
          actions: [
            assign({
              error: ({ event }) => getErrorMessage(event.error, "Failed to decide approval gate"),
            }),
            emit(({ event }) => ({
              type: "NOTIFY_ERROR" as const,
              title: "Gate decision failed",
              description: getErrorMessage(event.error, "Failed to decide approval gate"),
            })),
          ],
        },
      },
    },
    resettingQuarantine: {
      invoke: {
        src: "resetQuarantine",
        input: ({ context }) => ({
          workItemId: context.detail?.workItem.id ?? context.workItemId ?? "",
          budgetOverride: buildResetBudgetOverride(context.maxTurnsInput, context.maxCostInput),
        }),
        onDone: {
          target: "loading",
          actions: emit(({ context }) => ({
            type: "MUTATED" as const,
            message: `Reset quarantine budget for ${context.detail?.workItem.itemKey ?? "work item"}`,
          })),
        },
        onError: {
          target: "ready",
          actions: [
            assign({
              error: ({ event }) => getErrorMessage(event.error, "Failed to reset quarantine"),
            }),
            emit(({ event }) => ({
              type: "NOTIFY_ERROR" as const,
              title: "Reset quarantine failed",
              description: getErrorMessage(event.error, "Failed to reset quarantine"),
            })),
          ],
        },
      },
    },
    resumingExternal: {
      invoke: {
        src: "resumeExternal",
        input: ({ context }) => ({
          workItemId: context.detail?.workItem.id ?? context.workItemId ?? "",
        }),
        onDone: {
          target: "loading",
          actions: emit(({ context }) => ({
            type: "MUTATED" as const,
            message: `Resumed ${context.detail?.workItem.itemKey ?? "work item"} to ready`,
          })),
        },
        onError: {
          target: "ready",
          actions: [
            assign({
              error: ({ event }) =>
                getErrorMessage(event.error, "Failed to resume work item from external wait"),
            }),
            emit(({ event }) => ({
              type: "NOTIFY_ERROR" as const,
              title: "Resume failed",
              description: getErrorMessage(
                event.error,
                "Failed to resume work item from external wait"
              ),
            })),
          ],
        },
      },
    },
    error: {
      on: {
        REFRESH: {
          guard: ({ event }) => event.workItemId.length > 0,
          target: "loading",
          actions: assign(({ context, event }) => ({
            workItemId: event.workItemId,
            detail: context.workItemId === event.workItemId ? context.detail : null,
            error: null,
          })),
        },
      },
    },
  },
});

export type WorkItemDialogSnapshot = SnapshotFrom<typeof workItemDialogMachine>;
