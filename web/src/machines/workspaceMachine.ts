import {
  assign,
  emit,
  fromCallback,
  fromPromise,
  not,
  setup,
  type SnapshotFrom,
  type StateMachine,
} from "xstate";
import {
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
  triggerDevSeed,
  type AuthenticatedActor,
  type BoardEvent,
  type ProjectBoard,
  type ProjectDag,
  type ProjectInbox,
  type ProjectRecord,
  type ProjectRepositoryRecord,
  type ProjectTelemetry,
  type ProjectVcsSettings,
  type SocketStatus,
  type VcsProviderMetadata,
  type WorkerClientsResponse,
} from "../api";

export type { SocketStatus };

export type ActiveTab = "board" | "dag" | "inbox" | "telemetry" | "settings";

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
  newItemDialogOpen: boolean;
  newProjectDialogOpen: boolean;
  banner: WorkspaceBanner | null;
  refreshNonce: number;
  reconnectAttempt: number;
  socketConnected: boolean;
}

export type WorkspaceMachineEvent =
  | { type: "SELECT_PROJECT"; projectId: string | null }
  | { type: "SET_TAB"; tab: ActiveTab }
  | { type: "OPEN_WORK_ITEM"; workItemId: string }
  | { type: "CLOSE_WORK_ITEM" }
  | { type: "SET_NEW_ITEM_DIALOG"; open: boolean }
  | { type: "SET_NEW_PROJECT_DIALOG"; open: boolean }
  | { type: "PROJECT_CREATED"; project: ProjectRecord }
  | { type: "DISMISS_BANNER" }
  | { type: "MUTATION_SUCCESS"; message: string }
  | { type: "SEED_DEMO" }
  | { type: "WS_BOARD_EVENT"; event: BoardEvent }
  | { type: "SOCKET_OPEN" }
  | { type: "SOCKET_CLOSED" };

export type WorkspaceMachineEmittedEvent = {
  type: "NOTIFY";
  tone: "success" | "error";
  title: string;
  description: string;
};

export interface BootWorkspaceOutput {
  devMode: boolean;
  actor: AuthenticatedActor | null;
  projects: ProjectRecord[];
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
    (input.initialTab === "board" ||
      input.initialTab === "dag" ||
      input.initialTab === "inbox" ||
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

type WithInput<TMachine, TInput> = TMachine extends StateMachine<
  infer TContext,
  infer TEvent,
  infer TChildren,
  infer TActor,
  infer TAction,
  infer TGuard,
  infer TDelay,
  infer TStateValue,
  infer TTag,
  infer _TInput,
  infer TOutput,
  infer TEmitted,
  infer TStateMeta,
  infer TStateSchema,
  infer TTransitionMeta
>
  ? StateMachine<
      TContext,
      TEvent,
      TChildren,
      TActor,
      TAction,
      TGuard,
      TDelay,
      TStateValue,
      TTag,
      TInput,
      TOutput,
      TEmitted,
      TStateMeta,
      TStateSchema,
      TTransitionMeta
    >
  : never;

const workspaceSetup = setup({
  types: {
    context: {} as WorkspaceMachineContext,
    events: {} as WorkspaceMachineEvent,
    emitted: {} as WorkspaceMachineEmittedEvent,
  },
  actors: {
    bootWorkspace: fromPromise(async (): Promise<BootWorkspaceOutput> => {
      const [cfg, meRes, projects] = await Promise.all([
        fetchConfig().catch(() => ({ devMode: false })),
        fetchMe().catch(() => null),
        fetchProjects(),
      ]);
      return {
        devMode: cfg.devMode || Boolean(meRes?.devBypassAuth),
        actor: meRes?.actor ?? null,
        projects,
      };
    }),
    loadProjectData: fromPromise(
      async ({ input }: { input: { projectId: string } }): Promise<ProjectDataOutput> => {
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
      }
    ),
    seedDemoProject: fromPromise(async (): Promise<SeedDemoOutput> => {
      const seedRes = await triggerDevSeed();
      const projects = await fetchProjects();
      return { seedRes, projects };
    }),
    projectSocket: fromCallback<{ type: string }, { projectId: string }>(
      ({ input, sendBack }) => {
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
      }
    ),
  },
  guards: {
    hasSelectedProject: ({ context }) => context.selectedProjectId !== null,
  },
  delays: {
    reconnectDelay: ({ context }) =>
      Math.min(30_000, 1000 * 2 ** Math.min(context.reconnectAttempt, 5)),
  },
});

const rawWorkspaceMachine = workspaceSetup.createMachine({
  id: "workspace",
  type: "parallel",
  context: ({ input }) => {
    const parsedInput = readWorkspaceInput(input);
    return {
      devMode: false,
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
      newItemDialogOpen: false,
      newProjectDialogOpen: false,
      banner: null,
      refreshNonce: 0,
      reconnectAttempt: 0,
      socketConnected: false,
    };
  },
  states: {
    workspace: {
      initial: "booting",
      states: {
        booting: {
          invoke: {
            src: "bootWorkspace",
            onDone: [
              {
                guard: ({ context, event }) =>
                  resolveInitialProjectId(event.output.projects, context.initialProjectKey) !==
                  null,
                target: "ready.loadingProject",
                actions: assign(({ context, event }) => ({
                  devMode: event.output.devMode,
                  actor: event.output.actor,
                  projects: event.output.projects,
                  selectedProjectId: resolveInitialProjectId(
                    event.output.projects,
                    context.initialProjectKey
                  ),
                })),
              },
              {
                target: "ready.idle",
                actions: assign(({ event }) => ({
                  devMode: event.output.devMode,
                  actor: event.output.actor,
                  projects: event.output.projects,
                  selectedProjectId: null,
                })),
              },
            ],
            onError: {
              target: "ready.idle",
              actions: [
                assign({
                  banner: ({ event }) => ({
                    tone: "error" as const,
                    text: getErrorMessage(event.error, "Failed to load projects"),
                  }),
                }),
                emit(({ event }) => ({
                  type: "NOTIFY" as const,
                  tone: "error" as const,
                  title: "Failed to load projects",
                  description: getErrorMessage(event.error, "Failed to load projects"),
                })),
              ],
            },
          },
        },
        ready: {
          initial: "idle",
          on: {
            SET_TAB: {
              actions: assign({
                activeTab: ({ event }) => event.tab,
              }),
            },
            OPEN_WORK_ITEM: {
              actions: assign({
                selectedWorkItemId: ({ event }) => event.workItemId,
              }),
            },
            CLOSE_WORK_ITEM: {
              actions: assign({
                selectedWorkItemId: null,
              }),
            },
            SET_NEW_ITEM_DIALOG: {
              actions: assign({
                newItemDialogOpen: ({ event }) => event.open,
              }),
            },
            SET_NEW_PROJECT_DIALOG: {
              actions: assign({
                newProjectDialogOpen: ({ event }) => event.open,
              }),
            },
            PROJECT_CREATED: {
              target: ".loadingProject",
              reenter: true,
              actions: [
                assign(({ context, event }) => ({
                  projects: [
                    event.project,
                    ...context.projects.filter((p) => p.id !== event.project.id),
                  ],
                  selectedProjectId: event.project.id,
                  repositories: [],
                  vcsSettings: null,
                  vcsProviders: [],
                  board: null,
                  dag: null,
                  inbox: null,
                  telemetry: null,
                  workerClients: null,
                  newProjectDialogOpen: false,
                  banner: {
                    tone: "success" as const,
                    text: `Created project ${event.project.key}: ${event.project.name}`,
                  },
                })),
                emit(({ event }) => ({
                  type: "NOTIFY" as const,
                  tone: "success" as const,
                  title: "Project created",
                  description: `Created project ${event.project.key}: ${event.project.name}`,
                })),
              ],
            },
            DISMISS_BANNER: {
              actions: assign({
                banner: null,
              }),
            },
            SELECT_PROJECT: [
              {
                guard: ({ event }) => event.projectId !== null,
                target: ".loadingProject",
                reenter: true,
                actions: assign(({ context, event }) => {
                  const changed = event.projectId !== context.selectedProjectId;
                  return {
                    selectedProjectId: event.projectId,
                    ...(changed
                      ? {
                          repositories: [],
                          vcsSettings: null,
                          vcsProviders: [],
                          board: null,
                          dag: null,
                          inbox: null,
                          telemetry: null,
                          workerClients: null,
                        }
                      : {}),
                  };
                }),
              },
              {
                target: ".idle",
                actions: assign({
                  selectedProjectId: null,
                  repositories: [],
                  vcsSettings: null,
                  vcsProviders: [],
                  board: null,
                  dag: null,
                  inbox: null,
                  telemetry: null,
                  workerClients: null,
                }),
              },
            ],
            MUTATION_SUCCESS: [
              {
                guard: "hasSelectedProject",
                target: ".loadingProject",
                reenter: true,
                actions: [
                  assign({
                    banner: ({ event }) => ({
                      tone: "success" as const,
                      text: event.message,
                    }),
                  }),
                  emit(({ event }) => ({
                    type: "NOTIFY" as const,
                    tone: "success" as const,
                    title: "Action completed",
                    description: event.message,
                  })),
                ],
              },
              {
                actions: [
                  assign({
                    banner: ({ event }) => ({
                      tone: "success" as const,
                      text: event.message,
                    }),
                  }),
                  emit(({ event }) => ({
                    type: "NOTIFY" as const,
                    tone: "success" as const,
                    title: "Action completed",
                    description: event.message,
                  })),
                ],
              },
            ],
          },
          states: {
            idle: {
              on: {
                WS_BOARD_EVENT: {
                  guard: "hasSelectedProject",
                  target: "debouncingRefresh",
                },
                SEED_DEMO: {
                  target: "seeding",
                  actions: assign({ banner: null }),
                },
              },
            },
            debouncingRefresh: {
              after: {
                150: [
                  {
                    guard: "hasSelectedProject",
                    target: "loadingProject",
                  },
                  {
                    target: "idle",
                  },
                ],
              },
              on: {
                WS_BOARD_EVENT: {
                  guard: "hasSelectedProject",
                  target: "debouncingRefresh",
                  reenter: true,
                },
                SEED_DEMO: {
                  target: "seeding",
                  actions: assign({ banner: null }),
                },
              },
            },
            loadingProject: {
              invoke: {
                src: "loadProjectData",
                input: ({ context }) => ({
                  projectId: context.selectedProjectId ?? "",
                }),
                onDone: {
                  target: "idle",
                  actions: assign(({ context, event }) => ({
                    repositories: event.output.repositories,
                    vcsSettings: event.output.vcsSettings,
                    vcsProviders: event.output.vcsProviders,
                    board: event.output.board,
                    dag: event.output.dag,
                    inbox: event.output.inbox,
                    telemetry: event.output.telemetry,
                    workerClients: event.output.workerClients,
                    refreshNonce: context.refreshNonce + 1,
                  })),
                },
                onError: {
                  target: "idle",
                  actions: [
                    assign({
                      banner: ({ event }) => ({
                        tone: "error" as const,
                        text: getErrorMessage(event.error, "Failed to load project workspace"),
                      }),
                    }),
                    emit(({ event }) => ({
                      type: "NOTIFY" as const,
                      tone: "error" as const,
                      title: "Workspace load failed",
                      description: getErrorMessage(
                        event.error,
                        "Failed to load project workspace"
                      ),
                    })),
                  ],
                },
              },
              on: {
                WS_BOARD_EVENT: {
                  guard: "hasSelectedProject",
                  target: "debouncingRefresh",
                },
                SEED_DEMO: {
                  target: "seeding",
                  actions: assign({ banner: null }),
                },
              },
            },
            seeding: {
              invoke: {
                src: "seedDemoProject",
                onDone: {
                  target: "loadingProject",
                  actions: [
                    assign(({ event }) => {
                      const message = event.output.seedRes.seeded
                        ? "Seeded CORE demo project with 8 DAG work items, approval gate, R2 verification packet, and quarantined incident."
                        : "CORE demo project already exists — loaded existing project.";
                      return {
                        projects: event.output.projects,
                        selectedProjectId: event.output.seedRes.projectId,
                        banner: {
                          tone: "success" as const,
                          text: message,
                        },
                      };
                    }),
                    emit(({ event }) => {
                      const message = event.output.seedRes.seeded
                        ? "Seeded CORE demo project with 8 DAG work items, approval gate, R2 verification packet, and quarantined incident."
                        : "CORE demo project already exists — loaded existing project.";
                      return {
                        type: "NOTIFY" as const,
                        tone: "success" as const,
                        title: event.output.seedRes.seeded
                          ? "Demo data loaded"
                          : "Demo project ready",
                        description: message,
                      };
                    }),
                  ],
                },
                onError: {
                  target: "idle",
                  actions: [
                    assign({
                      banner: ({ event }) => ({
                        tone: "error" as const,
                        text: getErrorMessage(event.error, "Failed to seed demo data"),
                      }),
                    }),
                    emit(({ event }) => ({
                      type: "NOTIFY" as const,
                      tone: "error" as const,
                      title: "Failed to load demo data",
                      description: getErrorMessage(event.error, "Failed to seed demo data"),
                    })),
                  ],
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
          entry: assign({
            socketConnected: false,
            reconnectAttempt: 0,
          }),
          always: {
            guard: "hasSelectedProject",
            target: "session",
          },
        },
        session: {
          initial: "connecting",
          always: {
            guard: not("hasSelectedProject"),
            target: "offline",
          },
          invoke: {
            src: "projectSocket",
            input: ({ context }) => ({
              projectId: context.selectedProjectId ?? "",
            }),
          },
          on: {
            SOCKET_CLOSED: {
              target: "reconnecting",
              actions: assign(({ context }) => ({
                socketConnected: false,
                reconnectAttempt: context.reconnectAttempt + 1,
              })),
            },
            SELECT_PROJECT: [
              {
                guard: ({ event }) => event.projectId === null,
                target: "offline",
                actions: assign({
                  socketConnected: false,
                  reconnectAttempt: 0,
                }),
              },
              {
                guard: ({ context, event }) =>
                  event.projectId !== null && event.projectId !== context.selectedProjectId,
                target: "session",
                reenter: true,
                actions: assign({
                  socketConnected: false,
                  reconnectAttempt: 0,
                }),
              },
            ],
            PROJECT_CREATED: {
              guard: ({ context, event }) => event.project.id !== context.selectedProjectId,
              target: "session",
              reenter: true,
              actions: assign({
                socketConnected: false,
                reconnectAttempt: 0,
              }),
            },
          },
          states: {
            connecting: {
              entry: assign({
                socketConnected: false,
              }),
              on: {
                SOCKET_OPEN: {
                  target: "live",
                  actions: assign({
                    socketConnected: true,
                    reconnectAttempt: 0,
                  }),
                },
              },
            },
            live: {},
          },
        },
        reconnecting: {
          always: {
            guard: not("hasSelectedProject"),
            target: "offline",
          },
          after: {
            reconnectDelay: [
              {
                guard: "hasSelectedProject",
                target: "session",
              },
              {
                target: "offline",
              },
            ],
          },
          on: {
            SELECT_PROJECT: [
              {
                guard: ({ event }) => event.projectId === null,
                target: "offline",
                actions: assign({
                  socketConnected: false,
                  reconnectAttempt: 0,
                }),
              },
              {
                guard: ({ event }) => event.projectId !== null,
                target: "session",
                actions: assign({
                  socketConnected: false,
                  reconnectAttempt: 0,
                }),
              },
            ],
            PROJECT_CREATED: {
              target: "session",
              actions: assign({
                socketConnected: false,
                reconnectAttempt: 0,
              }),
            },
          },
        },
      },
    },
  },
});

export const workspaceMachine: WithInput<
  typeof rawWorkspaceMachine,
  WorkspaceMachineInput | undefined
> = rawWorkspaceMachine;

export type WorkspaceSnapshot = SnapshotFrom<typeof workspaceMachine>;

export function getSocketDisplayStatus(snapshot: WorkspaceSnapshot): SocketStatus {
  if (snapshot.matches({ socket: { session: "live" } })) {
    return "connected";
  }
  if (
    snapshot.matches({ socket: "offline" }) ||
    (snapshot.matches({ socket: "reconnecting" }) && snapshot.context.reconnectAttempt > 3)
  ) {
    return "offline";
  }
  return "reconnecting";
}
