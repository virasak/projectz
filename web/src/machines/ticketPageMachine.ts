import { assertEvent, assign, emit, fromPromise, setup, type SnapshotFrom } from "xstate";
import {
  ApiError,
  decideApprovalGate,
  fetchVerificationPacket,
  fetchWorkItemDetail,
  resetQuarantine,
  resumeFromExternal,
  updateWorkItem,
  type UpdateWorkItemPayload,
  type VerificationPacket,
  type WorkItemBudget,
  type WorkItemDetail,
  type WorkItemRecord,
} from "../api";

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
  maxTurnsInput: string;
  maxCostInput: string;
}

export type TicketPageEvent =
  | { type: "LOAD"; idOrKey: string }
  | { type: "REFRESH"; idOrKey: string }
  | { type: "SET_DECISION_NOTE"; value: string }
  | { type: "SET_MAX_TURNS"; value: string }
  | { type: "SET_MAX_COST"; value: string }
  | { type: "SAVE_CONTENT"; title: string; specMarkdown: string; acceptanceCriteria: string[] }
  | { type: "SAVE_METADATA"; patch: UpdateWorkItemPayload }
  | { type: "DECIDE_GATE"; gateId: string; decision: "approved" | "rejected" }
  | { type: "RESET_QUARANTINE" }
  | { type: "RESUME_EXTERNAL" };

export type TicketPageEmittedEvent =
  | { type: "LOADED"; detail: WorkItemDetail }
  | { type: "MUTATED"; message: string }
  | { type: "NOTIFY_ERROR"; title: string; description: string };

function getErrorMessage(error: unknown, fallback: string): string {
  return error instanceof Error ? error.message : fallback;
}

function buildResetBudgetOverride(
  maxTurnsInput: string,
  maxCostInput: string
): Partial<WorkItemBudget> {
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

function isSameTicketTarget(context: TicketPageContext, idOrKey: string): boolean {
  return (
    context.idOrKey === idOrKey ||
    context.detail?.workItem.id === idOrKey ||
    context.detail?.workItem.itemKey === idOrKey
  );
}

const ticketPageSetup = setup({
  types: {
    context: {} as TicketPageContext,
    events: {} as TicketPageEvent,
    emitted: {} as TicketPageEmittedEvent,
  },
  actors: {
    fetchTicketBundle: fromPromise(
      async ({ input }: { input: { idOrKey: string } }): Promise<TicketBundleOutput> => {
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
      }
    ),
    updateWorkItem: fromPromise(
      async ({
        input,
      }: {
        input: { workItemId: string; patch: UpdateWorkItemPayload };
      }): Promise<WorkItemRecord> => updateWorkItem(input.workItemId, input.patch)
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
  actions: {
    assignLoadTarget: assign(({ context, event }) => {
      assertEvent(event, "LOAD");
      const changed = event.idOrKey !== context.idOrKey;
      return {
        idOrKey: event.idOrKey,
        detail: changed ? null : context.detail,
        packetEntry: changed ? null : context.packetEntry,
        error: null,
        decisionNote: changed ? "" : context.decisionNote,
      };
    }),
    assignRefreshTarget: assign(({ context, event }) => {
      assertEvent(event, "REFRESH");
      const sameItem = isSameTicketTarget(context, event.idOrKey);
      return {
        idOrKey: event.idOrKey,
        detail: sameItem ? context.detail : null,
        packetEntry: sameItem ? context.packetEntry : null,
        error: null,
      };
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
    maxTurnsInput: "",
    maxCostInput: "",
  },
  on: {
    LOAD: {
      guard: ({ context, event }) =>
        event.idOrKey.trim().length > 0 && event.idOrKey !== context.idOrKey,
      target: ".loading",
      reenter: true,
      actions: "assignLoadTarget",
    },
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
    idle: {
      on: {
        LOAD: {
          guard: ({ event }) => event.idOrKey.trim().length > 0,
          target: "loading",
          actions: "assignLoadTarget",
        },
      },
    },
    loading: {
      invoke: {
        src: "fetchTicketBundle",
        input: ({ context }) => ({
          idOrKey: context.idOrKey ?? "",
        }),
        onDone: {
          target: "ready",
          actions: [
            assign(({ event }) => {
              const loaded = event.output.detail;
              return {
                detail: loaded,
                packetEntry: event.output.packetEntry,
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
            emit(({ event }) => ({
              type: "LOADED" as const,
              detail: event.output.detail,
            })),
          ],
        },
        onError: [
          {
            guard: ({ event }) => event.error instanceof ApiError && event.error.status === 404,
            target: "notFound",
            actions: assign({
              detail: null,
              packetEntry: null,
              error: ({ event }) => getErrorMessage(event.error, "Work item not found"),
            }),
          },
          {
            target: "error",
            actions: [
              assign({
                error: ({ event }) =>
                  getErrorMessage(event.error, "Failed to load work item details"),
              }),
              emit(({ event }) => ({
                type: "NOTIFY_ERROR" as const,
                title: "Failed to load work item",
                description: getErrorMessage(event.error, "Failed to load work item details"),
              })),
            ],
          },
        ],
      },
      on: {
        REFRESH: {
          guard: ({ event }) => event.idOrKey.trim().length > 0,
          target: "loading",
          reenter: true,
          actions: "assignRefreshTarget",
        },
      },
    },
    ready: {
      on: {
        REFRESH: {
          guard: ({ event }) => event.idOrKey.trim().length > 0,
          target: "loading",
          actions: "assignRefreshTarget",
        },
        SAVE_CONTENT: {
          guard: ({ context }) => context.detail !== null,
          target: "savingContent",
          actions: assign({ error: null }),
        },
        SAVE_METADATA: {
          guard: ({ context }) => context.detail !== null,
          target: "savingMetadata",
          actions: assign({ error: null }),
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
    notFound: {
      on: {
        LOAD: {
          guard: ({ event }) => event.idOrKey.trim().length > 0,
          target: "loading",
          actions: "assignLoadTarget",
        },
        REFRESH: {
          guard: ({ event }) => event.idOrKey.trim().length > 0,
          target: "loading",
          actions: "assignRefreshTarget",
        },
      },
    },
    error: {
      on: {
        LOAD: {
          guard: ({ event }) => event.idOrKey.trim().length > 0,
          target: "loading",
          actions: "assignLoadTarget",
        },
        REFRESH: {
          guard: ({ event }) => event.idOrKey.trim().length > 0,
          target: "loading",
          actions: "assignRefreshTarget",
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
        onDone: {
          target: "loading",
          actions: emit(({ context, event }) => ({
            type: "MUTATED" as const,
            message: `Saved ${event.output?.itemKey ?? context.detail?.workItem.itemKey ?? "work item"}`,
          })),
        },
        onError: {
          target: "ready",
          actions: [
            assign({
              error: ({ event }) => getErrorMessage(event.error, "Failed to save ticket content"),
            }),
            emit(({ event }) => ({
              type: "NOTIFY_ERROR" as const,
              title: "Save failed",
              description: getErrorMessage(event.error, "Failed to save ticket content"),
            })),
          ],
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
        onDone: {
          target: "loading",
          actions: emit(({ context, event }) => ({
            type: "MUTATED" as const,
            message: `Updated ${event.output?.itemKey ?? context.detail?.workItem.itemKey ?? "work item"}`,
          })),
        },
        onError: {
          target: "ready",
          actions: [
            assign({
              error: ({ event }) =>
                getErrorMessage(event.error, "Failed to update ticket metadata"),
            }),
            emit(({ event }) => ({
              type: "NOTIFY_ERROR" as const,
              title: "Update failed",
              description: getErrorMessage(event.error, "Failed to update ticket metadata"),
            })),
          ],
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
          workItemId: context.detail?.workItem.id ?? context.idOrKey ?? "",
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
          workItemId: context.detail?.workItem.id ?? context.idOrKey ?? "",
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
  },
});

export type TicketPageSnapshot = SnapshotFrom<typeof ticketPageMachine>;
