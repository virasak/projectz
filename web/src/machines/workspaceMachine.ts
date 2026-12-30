import { createAsyncLogic, createCallbackLogic, type SnapshotFrom, setup, types } from "xstate";
import {
  type AuthenticatedActor,
  type BoardEvent,
  BoardEventSchema,
  fetchConfig,
  fetchMe,
  fetchProjectBoard,
  fetchProjectDag,
  fetchProjectInbox,
  fetchProjectRepositories,
  fetchProjects,
  fetchProjectTelemetry,
  fetchProjectVcsSettings,
  fetchProjectWorkers,
  type ProjectBoard,
  type ProjectDag,
  type ProjectInbox,
  type ProjectRecord,
  type ProjectRepositoryRecord,
  type ProjectTelemetry,
  type ProjectVcsSettings,
  type SocketStatus,
  triggerDevSeed,
  type VcsProviderMetadata,
  type WorkerClientsResponse,
  type WorkerLogEntry,
  WorkerLogsAppendedEventSchema,
} from "../api";
import type { CreateWorkItemDialogMode } from "../components/QuickWorkItemDialog";

export type { SocketStatus };

export type ActiveTab =
  "get-started" | "board" | "dag" | "inbox" | "coordination" | "telemetry" | "settings";

export interface WorkspaceBanner {
  tone: "info" | "success" | "error";
  text: string;
}

export interface WorkspaceMachineInput {
  initialTab?: ActiveTab;
  initialProjectKey?: string | null;
}

export interface WorkspaceMachineContext {
  devMode: boolean;
  controlPlaneVersion: string;
  actor: AuthenticatedActor | null;
  projects: ProjectRecord[];
  selectedProjectId: string | null;
  initialProjectKey?: string | null;
  activeTab: ActiveTab;
  repositories: ProjectRepositoryRecord[];
  vcsSettings: ProjectVcsSettings | null;
  vcsProviders: VcsProviderMetadata[];
  board: ProjectBoard | null;
  dag: ProjectDag | null;
  inbox: ProjectInbox | null;
  telemetry: ProjectTelemetry | null;
  workerClients: WorkerClientsResponse | null;
  selectedWorkItemId: string | null;
  createWorkItemDialog: CreateWorkItemDialogMode;
  newProjectDialogOpen: boolean;
  banner: WorkspaceBanner | null;
  refreshNonce: number;
  reconnectAttempt: number;
  socketConnected: boolean;
  needsResync: boolean;
  pendingRefresh: boolean;
}

export type WorkspaceMachineEvent =
  | { type: "SELECT_PROJECT"; projectId: string | null }
  | { type: "SET_TAB"; tab: ActiveTab }
  | { type: "OPEN_WORK_ITEM"; workItemId: string }
  | { type: "CLOSE_WORK_ITEM" }
  | { type: "SET_CREATE_WORK_ITEM_DIALOG"; mode: CreateWorkItemDialogMode }
  | { type: "SET_NEW_PROJECT_DIALOG"; open: boolean }
  | { type: "PROJECT_CREATED"; project: ProjectRecord }
  | { type: "DISMISS_BANNER" }
  | { type: "MUTATION_SUCCESS"; message: string }
  | { type: "SEED_DEMO" }
  | { type: "WS_BOARD_EVENT"; event: BoardEvent }
  | { type: "WS_WORKER_LOGS"; entries: WorkerLogEntry[] }
  | { type: "SOCKET_OPEN" }
  | { type: "SOCKET_CLOSED" }
  | { type: "RESUME_SYNC" };

export type WorkspaceMachineEmittedEvent =
  | {
      type: "NOTIFY";
      tone: "success" | "error";
      title: string;
      description: string;
    }
  | {
      type: "WORKER_LOGS";
      entries: WorkerLogEntry[];
    }
  | {
      type: "BOARD_EVENT";
      event: BoardEvent;
    };

type EventSchema<TType extends WorkspaceMachineEvent["type"]> = Omit<
  Extract<WorkspaceMachineEvent, { type: TType }>,
  "type"
>;

type EmittedSchema<TType extends WorkspaceMachineEmittedEvent["type"]> = Omit<
  Extract<WorkspaceMachineEmittedEvent, { type: TType }>,
  "type"
>;

export interface BootWorkspaceOutput {
  devMode: boolean;
  controlPlaneVersion?: string;
  actor: AuthenticatedActor | null;
  projects: ProjectRecord[];
  bootErrors?: string[];
}

export interface ProjectDataOutput {
  repositories: ProjectRepositoryRecord[];
  vcsSettings: ProjectVcsSettings | null;
  vcsProviders: VcsProviderMetadata[];
  board: ProjectBoard;
  dag: ProjectDag;
  inbox: ProjectInbox;
  telemetry: ProjectTelemetry;
  workerClients: WorkerClientsResponse;
}

export interface SeedDemoOutput {
  seedRes: {
    ok: true;
    seeded: boolean;
    projectId: string;
  };
  projects: ProjectRecord[];
}

function getErrorMessage(error: unknown, fallback: string): string {
  return error instanceof Error ? error.message : fallback;
}

function resolveInitialProjectId(
  projects: readonly ProjectRecord[],
  initialProjectKey: string | null | undefined
): string | null {
  const trimmed = initialProjectKey?.trim();
  if (trimmed) {
    const lower = trimmed.toLowerCase();
    const matched = projects.find((p) => p.key.toLowerCase() === lower || p.id === trimmed);
    if (matched) {
      return matched.id;
    }
  }
  return projects[0]?.id ?? null;
}

function readWorkspaceInput(input: unknown): WorkspaceMachineInput {
  if (typeof input !== "object" || input === null) {
    return {};
  }
  const initialTab =
    "initialTab" in input &&
    (input.initialTab === "get-started" ||
      input.initialTab === "board" ||
      input.initialTab === "dag" ||
      input.initialTab === "inbox" ||
      input.initialTab === "coordination" ||
      input.initialTab === "telemetry" ||
      input.initialTab === "settings")
      ? input.initialTab
      : undefined;
  const initialProjectKey =
    "initialProjectKey" in input &&
    (typeof input.initialProjectKey === "string" || input.initialProjectKey === null)
      ? input.initialProjectKey
      : undefined;
  return { initialTab, initialProjectKey };
}

const CLEARED_PROJECT_DATA_PATCH: Partial<WorkspaceMachineContext> = {
  repositories: [],
  vcsSettings: null,
  vcsProviders: [],
  board: null,
  dag: null,
  inbox: null,
  telemetry: null,
  workerClients: null,
};

const DEMO_SEEDED_MESSAGE =
  "Seeded CORE demo project with 8 DAG work items, approval gate, R2 verification packet, and quarantined incident.";
const DEMO_READY_MESSAGE = "CORE demo project already exists — loaded existing project.";

const workspaceSetup = setup({
  schemas: {
    context: types<WorkspaceMachineContext>(),
    input: types<WorkspaceMachineInput | undefined>(),
    events: {
      SELECT_PROJECT: types<EventSchema<"SELECT_PROJECT">>(),
      SET_TAB: types<EventSchema<"SET_TAB">>(),
      OPEN_WORK_ITEM: types<EventSchema<"OPEN_WORK_ITEM">>(),
      CLOSE_WORK_ITEM: types<void>(),
      SET_CREATE_WORK_ITEM_DIALOG: types<EventSchema<"SET_CREATE_WORK_ITEM_DIALOG">>(),
      SET_NEW_PROJECT_DIALOG: types<EventSchema<"SET_NEW_PROJECT_DIALOG">>(),
      PROJECT_CREATED: types<EventSchema<"PROJECT_CREATED">>(),
      DISMISS_BANNER: types<void>(),
      MUTATION_SUCCESS: types<EventSchema<"MUTATION_SUCCESS">>(),
      SEED_DEMO: types<void>(),
      WS_BOARD_EVENT: types<EventSchema<"WS_BOARD_EVENT">>(),
      WS_WORKER_LOGS: types<EventSchema<"WS_WORKER_LOGS">>(),
      SOCKET_OPEN: types<void>(),
      SOCKET_CLOSED: types<void>(),
      RESUME_SYNC: types<void>(),
    },
    emitted: {
      NOTIFY: types<EmittedSchema<"NOTIFY">>(),
      WORKER_LOGS: types<EmittedSchema<"WORKER_LOGS">>(),
      BOARD_EVENT: types<EmittedSchema<"BOARD_EVENT">>(),
    },
  },
  actors: {
    bootWorkspace: createAsyncLogic({
      schemas: {
        output: types<BootWorkspaceOutput>(),
      },
      run: async (): Promise<BootWorkspaceOutput> => {
        const bootErrors: string[] = [];
        const [cfg, meRes, projects] = await Promise.all([
          fetchConfig().catch((error: unknown) => {
            bootErrors.push(
              `Failed to load workspace config: ${getErrorMessage(error, "request failed")}`
            );
            return { devMode: false, version: "" };
          }),
          fetchMe().catch((error: unknown) => {
            bootErrors.push(
              `Failed to load current actor: ${getErrorMessage(error, "request failed")}`
            );
            return null;
          }),
          fetchProjects(),
        ]);
        return {
          devMode: cfg.devMode || Boolean(meRes?.devBypassAuth),
          controlPlaneVersion: cfg.version?.trim() ?? "",
          actor: meRes?.actor ?? null,
          projects,
          ...(bootErrors.length > 0 ? { bootErrors } : {}),
        };
      },
    }),
    loadProjectData: createAsyncLogic({
      schemas: {
        input: types<{ projectId: string }>(),
        output: types<ProjectDataOutput>(),
      },
      run: async ({ input }): Promise<ProjectDataOutput> => {
        const [repositories, board, dag, inbox, telemetry, vcsRes, workerClients] =
          await Promise.all([
            fetchProjectRepositories(input.projectId),
            fetchProjectBoard(input.projectId),
            fetchProjectDag(input.projectId),
            fetchProjectInbox(input.projectId),
            fetchProjectTelemetry(input.projectId),
            fetchProjectVcsSettings(input.projectId),
            fetchProjectWorkers(input.projectId, true),
          ]);
        return {
          repositories,
          vcsSettings: vcsRes.vcs,
          vcsProviders: vcsRes.providers,
          board,
          dag,
          inbox,
          telemetry,
          workerClients,
        };
      },
    }),
    seedDemoProject: createAsyncLogic({
      schemas: {
        output: types<SeedDemoOutput>(),
      },
      run: async (): Promise<SeedDemoOutput> => {
        const seedRes = await triggerDevSeed();
        const projects = await fetchProjects();
        return { seedRes, projects };
      },
    }),
    projectSocket: createCallbackLogic({
      schemas: {
        input: types<{ projectId: string }>(),
      },
      run: ({ input, sendBack }) => {
        if (typeof window === "undefined" || typeof WebSocket === "undefined") {
          return;
        }
        let disposed = false;
        let pingTimer: number | null = null;
        const wsProto = window.location.protocol === "https:" ? "wss:" : "ws:";
        const wsUrl = `${wsProto}//${window.location.host}/ws/projects/${encodeURIComponent(input.projectId)}`;
        const ws = new WebSocket(wsUrl);

        const clearPing = () => {
          if (pingTimer !== null) {
            window.clearInterval(pingTimer);
            pingTimer = null;
          }
        };

        ws.addEventListener("open", () => {
          if (disposed) {
            ws.close(1000, "disposed");
            return;
          }
          const openEvent: WorkspaceMachineEvent = { type: "SOCKET_OPEN" };
          sendBack(openEvent);
          pingTimer = window.setInterval(() => {
            if (ws.readyState === WebSocket.OPEN) {
              ws.send("ping");
            }
          }, 25_000);
        });

        ws.addEventListener("message", (messageEvent) => {
          if (typeof messageEvent.data !== "string") {
            return;
          }
          try {
            const decoded: unknown = JSON.parse(messageEvent.data);
            const parsedLogs = WorkerLogsAppendedEventSchema.safeParse(decoded);
            if (parsedLogs.success) {
              const logsEvent: WorkspaceMachineEvent = {
                type: "WS_WORKER_LOGS",
                entries: parsedLogs.data.entries,
              };
              sendBack(logsEvent);
              return;
            }
            const parsed = BoardEventSchema.safeParse(decoded);
            if (parsed.success && parsed.data.kind !== "pong") {
              const boardEvent: WorkspaceMachineEvent = {
                type: "WS_BOARD_EVENT",
                event: parsed.data,
              };
              sendBack(boardEvent);
            }
          } catch {
            // Ignore malformed frames
          }
        });

        ws.addEventListener("close", () => {
          clearPing();
          if (!disposed) {
            const closeEvent: WorkspaceMachineEvent = { type: "SOCKET_CLOSED" };
            sendBack(closeEvent);
          }
        });

        ws.addEventListener("error", () => {
          if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
            ws.close();
          }
        });

        return () => {
          disposed = true;
          clearPing();
          if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
            ws.close(1000, "cleanup");
          }
        };
      },
    }),
  },
  delays: {
    reconnectDelay: ({ context }) =>
      Math.min(30_000, 1000 * 2 ** Math.min(context.reconnectAttempt, 5)),
  },
});

export const workspaceMachine = workspaceSetup.createMachine({
  id: "workspace",
  type: "parallel",
  context: ({ input }) => {
    const parsedInput = readWorkspaceInput(input);
    return {
      devMode: false,
      controlPlaneVersion: "",
      actor: null,
      projects: [],
      selectedProjectId: null,
      initialProjectKey: parsedInput.initialProjectKey ?? null,
      activeTab: parsedInput.initialTab ?? "board",
      repositories: [],
      vcsSettings: null,
      vcsProviders: [],
      board: null,
      dag: null,
      inbox: null,
      telemetry: null,
      workerClients: null,
      selectedWorkItemId: null,
      createWorkItemDialog: null,
      newProjectDialogOpen: false,
      banner: null,
      refreshNonce: 0,
      reconnectAttempt: 0,
      socketConnected: false,
      needsResync: false,
      pendingRefresh: false,
    };
  },
  states: {
    workspace: {
      initial: "booting",
      states: {
        booting: {
          invoke: {
            src: "bootWorkspace",
            onDone: ({ context, event }, enq) => {
              const resolvedId = resolveInitialProjectId(
                event.output.projects,
                context.initialProjectKey
              );
              const baseContext: Partial<WorkspaceMachineContext> = {
                devMode: event.output.devMode,
                controlPlaneVersion: event.output.controlPlaneVersion ?? "",
                actor: event.output.actor,
                projects: event.output.projects,
                selectedProjectId: resolvedId,
              };
              if (event.output.bootErrors && event.output.bootErrors.length > 0) {
                const description = event.output.bootErrors.join("; ");
                enq.emit({
                  type: "NOTIFY",
                  tone: "error",
                  title: "Workspace initialization error",
                  description,
                });
                baseContext.banner = {
                  tone: "error" as const,
                  text: description,
                };
              }
              if (resolvedId !== null) {
                return {
                  target: "ready.loadingProject",
                  context: baseContext,
                };
              }
              return {
                target: "ready.idle",
                context: baseContext,
              };
            },
            onError: ({ event }, enq) => {
              const description = getErrorMessage(event.error, "Failed to load projects");
              enq.emit({
                type: "NOTIFY",
                tone: "error",
                title: "Failed to load projects",
                description,
              });
              return {
                target: "ready.idle",
                context: {
                  banner: {
                    tone: "error" as const,
                    text: description,
                  },
                },
              };
            },
          },
        },
        ready: {
          initial: "idle",
          on: {
            SET_TAB: ({ event }) => ({
              context: { activeTab: event.tab },
            }),
            OPEN_WORK_ITEM: ({ event }) => ({
              context: { selectedWorkItemId: event.workItemId },
            }),
            CLOSE_WORK_ITEM: {
              context: { selectedWorkItemId: null },
            },
            SET_CREATE_WORK_ITEM_DIALOG: ({ event }) => ({
              context: { createWorkItemDialog: event.mode },
            }),
            SET_NEW_PROJECT_DIALOG: ({ event }) => ({
              context: { newProjectDialogOpen: event.open },
            }),
            PROJECT_CREATED: ({ context, event }, enq) => {
              const message = `Created project ${event.project.key}: ${event.project.name}`;
              enq.emit({
                type: "NOTIFY",
                tone: "success",
                title: "Project created",
                description: message,
              });
              return {
                target: ".loadingProject",
                reenter: true,
                context: {
                  projects: [
                    event.project,
                    ...context.projects.filter((p) => p.id !== event.project.id),
                  ],
                  selectedProjectId: event.project.id,
                  activeTab: "get-started" as const,
                  ...CLEARED_PROJECT_DATA_PATCH,
                  needsResync: false,
                  pendingRefresh: false,
                  newProjectDialogOpen: false,
                  banner: {
                    tone: "success" as const,
                    text: message,
                  },
                },
              };
            },
            DISMISS_BANNER: {
              context: { banner: null },
            },
            WS_WORKER_LOGS: ({ event }, enq) => {
              enq.emit({ type: "WORKER_LOGS", entries: event.entries });
            },
            SELECT_PROJECT: ({ context, event }) => {
              if (event.projectId !== null) {
                const changed = event.projectId !== context.selectedProjectId;
                return {
                  target: ".loadingProject",
                  reenter: true,
                  context: {
                    selectedProjectId: event.projectId,
                    ...(changed
                      ? {
                          ...CLEARED_PROJECT_DATA_PATCH,
                          needsResync: false,
                          pendingRefresh: false,
                        }
                      : {}),
                  },
                };
              }
              return {
                target: ".idle",
                context: {
                  selectedProjectId: null,
                  ...CLEARED_PROJECT_DATA_PATCH,
                  needsResync: false,
                  pendingRefresh: false,
                },
              };
            },
            MUTATION_SUCCESS: ({ context, event }, enq) => {
              enq.emit({
                type: "NOTIFY",
                tone: "success",
                title: "Action completed",
                description: event.message,
              });
              const bannerPatch: Partial<WorkspaceMachineContext> = {
                banner: {
                  tone: "success" as const,
                  text: event.message,
                },
              };
              if (context.selectedProjectId !== null) {
                return {
                  target: ".loadingProject",
                  reenter: true,
                  context: bannerPatch,
                };
              }
              return { context: bannerPatch };
            },
          },
          states: {
            idle: {
              on: {
                WS_BOARD_EVENT: ({ context, event }, enq) => {
                  enq.emit({ type: "BOARD_EVENT", event: event.event });
                  if (context.selectedProjectId === null) {
                    return;
                  }
                  return { target: "debouncingRefresh" };
                },
                SEED_DEMO: {
                  target: "seeding",
                  context: { banner: null },
                },
                RESUME_SYNC: ({ context }) => {
                  if (context.selectedProjectId === null) {
                    return;
                  }
                  return { target: "loadingProject" };
                },
                SOCKET_OPEN: ({ context }) => {
                  if (context.selectedProjectId === null || !context.needsResync) {
                    return;
                  }
                  return {
                    target: "loadingProject",
                    context: {
                      needsResync: false,
                      pendingRefresh: false,
                    },
                  };
                },
              },
            },
            debouncingRefresh: {
              after: {
                150: ({ context }) => ({
                  target: context.selectedProjectId !== null ? "loadingProject" : "idle",
                }),
              },
              on: {
                WS_BOARD_EVENT: ({ context, event }, enq) => {
                  enq.emit({ type: "BOARD_EVENT", event: event.event });
                  if (context.selectedProjectId === null) {
                    return;
                  }
                  return {
                    target: "debouncingRefresh",
                    reenter: true,
                  };
                },
                SEED_DEMO: {
                  target: "seeding",
                  context: { banner: null },
                },
                RESUME_SYNC: ({ context }) => {
                  if (context.selectedProjectId === null) {
                    return;
                  }
                  return { target: "loadingProject" };
                },
                SOCKET_OPEN: ({ context }) => {
                  if (context.selectedProjectId === null || !context.needsResync) {
                    return;
                  }
                  return {
                    target: "loadingProject",
                    context: {
                      needsResync: false,
                      pendingRefresh: false,
                    },
                  };
                },
              },
            },
            loadingProject: {
              entry: () => ({
                context: { pendingRefresh: false },
              }),
              invoke: {
                src: "loadProjectData",
                input: ({ context }) => ({
                  projectId: context.selectedProjectId ?? "",
                }),
                onDone: ({ context, event }) => {
                  const nextContext: Partial<WorkspaceMachineContext> = {
                    repositories: event.output.repositories,
                    vcsSettings: event.output.vcsSettings,
                    vcsProviders: event.output.vcsProviders,
                    board: event.output.board,
                    dag: event.output.dag,
                    inbox: event.output.inbox,
                    telemetry: event.output.telemetry,
                    workerClients: event.output.workerClients,
                    refreshNonce: context.refreshNonce + 1,
                  };
                  if (context.pendingRefresh && context.selectedProjectId !== null) {
                    return {
                      target: "debouncingRefresh",
                      context: {
                        ...nextContext,
                        pendingRefresh: false,
                      },
                    };
                  }
                  return {
                    target: "idle",
                    context: nextContext,
                  };
                },
                onError: ({ event }, enq) => {
                  const description = getErrorMessage(
                    event.error,
                    "Failed to load project workspace"
                  );
                  enq.emit({
                    type: "NOTIFY",
                    tone: "error",
                    title: "Workspace load failed",
                    description,
                  });
                  return {
                    target: "idle",
                    context: {
                      pendingRefresh: false,
                      banner: {
                        tone: "error" as const,
                        text: description,
                      },
                    },
                  };
                },
              },
              on: {
                WS_BOARD_EVENT: ({ context, event }, enq) => {
                  enq.emit({ type: "BOARD_EVENT", event: event.event });
                  if (context.selectedProjectId === null) {
                    return;
                  }
                  return {
                    context: { pendingRefresh: true },
                  };
                },
                SOCKET_OPEN: ({ context }) => {
                  if (context.selectedProjectId === null || !context.needsResync) {
                    return;
                  }
                  return {
                    context: {
                      needsResync: false,
                      pendingRefresh: true,
                    },
                  };
                },
                SEED_DEMO: {
                  target: "seeding",
                  context: { banner: null },
                },
              },
            },
            seeding: {
              on: {
                SOCKET_OPEN: ({ context }) => {
                  if (!context.needsResync) {
                    return;
                  }
                  return {
                    context: { needsResync: false },
                  };
                },
              },
              invoke: {
                src: "seedDemoProject",
                onDone: ({ event }, enq) => {
                  const message = event.output.seedRes.seeded
                    ? DEMO_SEEDED_MESSAGE
                    : DEMO_READY_MESSAGE;
                  enq.emit({
                    type: "NOTIFY",
                    tone: "success",
                    title: event.output.seedRes.seeded ? "Demo data loaded" : "Demo project ready",
                    description: message,
                  });
                  return {
                    target: "loadingProject",
                    context: {
                      projects: event.output.projects,
                      selectedProjectId: event.output.seedRes.projectId,
                      needsResync: false,
                      pendingRefresh: false,
                      banner: {
                        tone: "success" as const,
                        text: message,
                      },
                    },
                  };
                },
                onError: ({ event }, enq) => {
                  const description = getErrorMessage(event.error, "Failed to seed demo data");
                  enq.emit({
                    type: "NOTIFY",
                    tone: "error",
                    title: "Failed to load demo data",
                    description,
                  });
                  return {
                    target: "idle",
                    context: {
                      banner: {
                        tone: "error" as const,
                        text: description,
                      },
                    },
                  };
                },
              },
            },
          },
        },
      },
    },
    socket: {
      initial: "offline",
      states: {
        offline: {
          entry: () => ({
            context: {
              socketConnected: false,
              reconnectAttempt: 0,
            },
          }),
          always: ({ context }) => {
            if (context.selectedProjectId === null) {
              return;
            }
            return { target: "session" };
          },
          on: {
            RESUME_SYNC: ({ context }) => {
              if (context.selectedProjectId === null) {
                return;
              }
              return { target: "session" };
            },
          },
        },
        session: {
          initial: "connecting",
          always: ({ context }) => {
            if (context.selectedProjectId !== null) {
              return;
            }
            return { target: "offline" };
          },
          invoke: {
            src: "projectSocket",
            input: ({ context }) => ({
              projectId: context.selectedProjectId ?? "",
            }),
          },
          on: {
            SOCKET_CLOSED: ({ context }) => ({
              target: "reconnecting",
              context: {
                socketConnected: false,
                reconnectAttempt: context.reconnectAttempt + 1,
                needsResync: true,
              },
            }),
            SELECT_PROJECT: ({ context, event }) => {
              if (event.projectId === null) {
                return {
                  target: "offline",
                  context: {
                    socketConnected: false,
                    reconnectAttempt: 0,
                  },
                };
              }
              if (event.projectId !== context.selectedProjectId) {
                return {
                  target: "session",
                  reenter: true,
                  context: {
                    socketConnected: false,
                    reconnectAttempt: 0,
                  },
                };
              }
              return;
            },
            PROJECT_CREATED: ({ context, event }) => {
              if (event.project.id === context.selectedProjectId) {
                return;
              }
              return {
                target: "session",
                reenter: true,
                context: {
                  socketConnected: false,
                  reconnectAttempt: 0,
                },
              };
            },
          },
          states: {
            connecting: {
              entry: () => ({
                context: { socketConnected: false },
              }),
              on: {
                SOCKET_OPEN: {
                  target: "live",
                  context: {
                    socketConnected: true,
                    reconnectAttempt: 0,
                  },
                },
              },
            },
            live: {},
          },
        },
        reconnecting: {
          always: ({ context }) => {
            if (context.selectedProjectId !== null) {
              return;
            }
            return { target: "offline" };
          },
          after: {
            reconnectDelay: ({ context }) => ({
              target: context.selectedProjectId !== null ? "session" : "offline",
            }),
          },
          on: {
            SELECT_PROJECT: ({ event }) => ({
              target: event.projectId === null ? "offline" : "session",
              context: {
                socketConnected: false,
                reconnectAttempt: 0,
              },
            }),
            PROJECT_CREATED: {
              target: "session",
              context: {
                socketConnected: false,
                reconnectAttempt: 0,
              },
            },
            RESUME_SYNC: ({ context }) => {
              if (context.selectedProjectId === null) {
                return;
              }
              return {
                target: "session",
                context: {
                  socketConnected: false,
                  reconnectAttempt: 0,
                },
              };
            },
          },
        },
      },
    },
  },
});

export type WorkspaceSnapshot = SnapshotFrom<typeof workspaceMachine>;

export function getSocketDisplayStatus(snapshot: WorkspaceSnapshot): SocketStatus {
  if (snapshot.matches({ socket: { session: "live" } })) {
    return "connected";
  }
  if (snapshot.matches({ socket: "offline" })) {
    return "offline";
  }
  return "reconnecting";
}
