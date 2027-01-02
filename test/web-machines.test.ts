import { afterEach, describe, expect, it, vi } from "vitest";
import { createActor, createAsyncLogic, createCallbackLogic, waitFor } from "xstate";
import { ALL_WORK_ITEM_STATUSES } from "../src/domain/state-machine";
import type { WorkItemStatus } from "../src/domain/types";
import {
  type ActorRecord,
  ApiError,
  type AuthenticatedActor,
  AuthenticatedActorSchema,
  BOARD_EVENT_KINDS,
  BoardEventSchema,
  createActorToken,
  createProject,
  createProjectRepository,
  deleteProjectRepository,
  fetchActors,
  fetchProjectVcsSettings,
  fetchProjectWorkerLogs,
  fetchProjectWorkers,
  getTrustBoundaryMatches,
  hasScope,
  type ProjectBoard,
  type ProjectDag,
  type ProjectInbox,
  type ProjectRecord,
  type ProjectRepositoryRecord,
  type ProjectTelemetry,
  type ProjectVcsSettings,
  revokeActorToken,
  rotateActorToken,
  type UpdateWorkItemPayload,
  updateActorRecord,
  updateProjectRepository,
  updateProjectVcsSettings,
  updateWorkItem,
  type VcsProviderMetadata,
  type VerificationPacket,
  WorkerActiveJobSchema,
  WorkerAgentRuntimeSchema,
  WorkerClientRecordSchema,
  WorkerClientStatusSchema,
  type WorkerClientsResponse,
  WorkerClientsResponseSchema,
  type WorkerLogEntry,
  WorkerLogEntrySchema,
  WorkerLogsAppendedEventSchema,
  WorkerLogsResponseSchema,
  type WorkItemBudget,
  type WorkItemDetail,
  WorkItemDetailSchema,
  type WorkItemMergeEligibility,
  type WorkItemRecord,
  WorkItemRecordSchema,
} from "../web/src/api";
import {
  validateAndBuildCreateActorPayload,
  validateAndBuildUpdateActorPayload,
} from "../web/src/lib/actorTokenValidation";
import {
  canDragWorkItem,
  getCardAllowedTargets,
  getColumnDropTargets,
  isTerminalWorkItemStatus,
  KANBAN_COLUMNS,
  resolveColumnDropMode,
} from "../web/src/lib/boardDnd";
import {
  ALL_LANES_VALUE,
  ALL_STATUSES_VALUE,
  buildStatusFilterOptions,
  DEFAULT_BOARD_LIST_SORT,
  filterBoardItems,
  OPEN_STATUSES_VALUE,
  sortBoardListItems,
  toggleBoardListSort,
} from "../web/src/lib/boardItems";
import { copyTextToClipboard } from "../web/src/lib/clipboard";
import {
  buildOnboardingCommands,
  buildRemoteMcpConfigJson,
  computeOnboardingProgress,
  FALLBACK_ORIGIN,
  resolveOrigin,
} from "../web/src/lib/onboardingProgress";
import { validateAndBuildCreateProjectPayload } from "../web/src/lib/projectValidation";
import { buildVcsSyncKey } from "../web/src/lib/vcsSettingsSync";
import {
  MIXED_WORK_ITEM_PATCH_MESSAGE,
  type TicketBundleOutput,
  type TicketPageEmittedEvent,
  ticketPageMachine,
  workItemCommandFromPatch,
} from "../web/src/machines/ticketPageMachine";
import {
  type WorkItemDialogEmittedEvent,
  workItemDialogMachine,
} from "../web/src/machines/workItemDialogMachine";
import {
  type BootWorkspaceOutput,
  getSocketDisplayStatus,
  type ProjectDataOutput,
  type SeedDemoOutput,
  type WorkspaceMachineEmittedEvent,
  workspaceMachine,
} from "../web/src/machines/workspaceMachine";
import {
  buildAdminPath,
  buildTicketPath,
  buildTicketPermalink,
  buildWorkspaceUrl,
  isPlainLeftClick,
  isSafeHttpUrl,
  isSafeLinkUrl,
  parseLocation,
  toArtifactHref,
} from "../web/src/router";

function emptyStatusCounts(
  overrides?: Partial<Record<WorkItemStatus, number>>
): Record<WorkItemStatus, number> {
  return {
    backlog: 0,
    specifying: 0,
    awaiting_spec_approval: 0,
    ready: 0,
    leased: 0,
    in_progress: 0,
    awaiting_external: 0,
    in_review: 0,
    changes_requested: 0,
    awaiting_human_approval: 0,
    blocked: 0,
    done: 0,
    quarantined: 0,
    canceled: 0,
    ...overrides,
  };
}

function makeProject(overrides?: Partial<ProjectRecord>): ProjectRecord {
  return {
    id: "proj-1",
    key: "CORE",
    name: "Core Platform",
    description: "Control plane project",
    defaultBudget: {
      maxAttempts: 3,
      maxFixRounds: 2,
      maxAgentTurns: 10,
      maxCostUsd: 2.5,
    },
    trustBoundaryGlobs: ["src/auth/**"],
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

function makeWorkItem(overrides?: Partial<WorkItemRecord>): WorkItemRecord {
  return {
    id: "wi-1",
    projectId: "proj-1",
    itemKey: "CORE-1",
    parentId: null,
    type: "feature",
    title: "Implement statechart verification",
    specMarkdown: "Add tests",
    acceptanceCriteria: ["Typecheck passes"],
    specFeedback: null,
    status: "ready",
    priority: 1,
    targetRepoId: "repo-1",
    labels: ["xstate"],
    lane: null,
    isBrief: false,
    externalWait: null,
    budget: {
      maxAttempts: 3,
      maxFixRounds: 2,
      maxAgentTurns: 10,
      maxCostUsd: 2.5,
    },
    attemptsUsed: 0,
    fixRoundsUsed: 0,
    turnsUsed: 5,
    costUsdUsed: 1.0,
    activeLeaseActorId: null,
    activeFencingToken: 0,
    leaseExpiresAt: null,
    reviewLeases: [],
    createdBy: "human-1",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

function makeActorUser(): AuthenticatedActor {
  return {
    id: "human-1",
    displayName: "Operator",
    role: "human",
    scopes: ["*"],
    authSource: "dev_bypass",
  };
}

function makeVcsProviders(): VcsProviderMetadata[] {
  return [
    {
      id: "none",
      displayName: "None (Disabled)",
      description: "Disable external VCS webhook ingestion.",
      supportsWebhooks: false,
      supportsPrComments: false,
      supportsAutoMerge: false,
    },
    {
      id: "github",
      displayName: "GitHub",
      description: "Receive GitHub webhooks and post PR comments.",
      supportsWebhooks: true,
      supportsPrComments: true,
      supportsAutoMerge: true,
    },
  ];
}

function makeProjectData(project: ProjectRecord, items: WorkItemRecord[] = []): ProjectDataOutput {
  const repositories: ProjectRepositoryRecord[] = [
    {
      id: "repo-1",
      projectId: project.id,
      provider: "github",
      owner: "acme",
      repo: "projectz",
      defaultBranch: "main",
      installationId: 101,
      autoMergeEnabled: false,
    },
  ];
  const vcsProviders = makeVcsProviders();
  const vcsSettings: ProjectVcsSettings = {
    projectId: project.id,
    provider: "none",
    enabled: false,
    webhookUrl: null,
    config: {},
    secretsStatus: {},
    updatedAt: null,
  };
  const countsByStatus = emptyStatusCounts({ ready: items.length });
  const board: ProjectBoard = {
    project,
    items,
    countsByStatus,
    verdictsByWorkItemId: {},
    usageByWorkItemId: {},
  };
  const dag: ProjectDag = {
    projectId: project.id,
    nodes: items.map((item) => ({
      id: item.id,
      itemKey: item.itemKey,
      title: item.title,
      status: item.status,
      priority: item.priority,
      type: item.type,
    })),
    edges: [],
    metrics: { layers: {}, criticalPathIds: [], unlockImpact: {} },
  };
  const inbox: ProjectInbox = {
    projectId: project.id,
    trustBoundaryGlobs: project.trustBoundaryGlobs,
    pendingGates: [],
    quarantinedItems: [],
    awaitingSpecApprovalItems: [],
    verdictsByWorkItemId: {},
  };
  const telemetry: ProjectTelemetry = {
    projectId: project.id,
    totalWorkItems: items.length,
    countsByStatus,
    activeLeases: 0,
    pendingApprovals: 0,
    openPullRequests: 0,
    totals: {
      attemptsUsed: 0,
      fixRoundsUsed: 0,
      turnsUsed: 0,
      costUsdUsed: 0,
      runCount: 0,
      inputTokens: 0,
      outputTokens: 0,
      cachedTokens: 0,
      unpricedRunCount: 0,
      costSources: { reported: 0, estimated: 0, unpriced: 0 },
    },
    modelUsageBreakdown: [],
    modelsByWorkItemId: {},
    usageByWorkItemId: {},
  };
  const workerClients: WorkerClientsResponse = {
    projectId: project.id,
    connectedCount: 0,
    idleCount: 0,
    busyCount: 0,
    drainingCount: 0,
    dispatchPaused: false,
    dispatchPausedAt: null,
    dispatchPausedBy: null,
    dispatchPausedReason: null,
    workers: [],
  };
  return {
    repositories,
    vcsSettings,
    vcsProviders,
    board,
    dag,
    inbox,
    telemetry,
    workerClients,
  };
}

function makeWorkItemDetail(overrides?: Partial<WorkItemDetail>): WorkItemDetail {
  const project = makeProject();
  const workItem = makeWorkItem();
  return {
    workItem,
    project,
    parent: null,
    children: [],
    targetRepo: null,
    checkpoints: [],
    blockers: [],
    blockedItems: [],
    pullRequests: [],
    reviewFindings: [],
    reviewVerdicts: [],
    lastReviewedSha: null,
    openBlockers: [],
    media: [],
    approvalGates: [],
    allowedActions: [],
    events: [],
    roleMessages: [],
    usageEvents: [],
    artifactUris: [],
    ...overrides,
  };
}

describe("workspaceMachine", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("boots, auto-selects the first project, loads project data, and settles in ready.idle", async () => {
    const proj1 = makeProject({ id: "proj-1", key: "CORE" });
    const proj2 = makeProject({ id: "proj-2", key: "INFRA" });
    const item1 = makeWorkItem({ projectId: proj1.id });
    const actorUser = makeActorUser();

    const loadProjectData = vi.fn(
      async ({ input }: { input: { projectId: string } }): Promise<ProjectDataOutput> => {
        expect(input.projectId).toBe(proj1.id);
        return makeProjectData(proj1, [item1]);
      }
    );

    const machine = workspaceMachine.provide({
      actors: {
        bootWorkspace: createAsyncLogic({
          run: async (): Promise<BootWorkspaceOutput> => ({
            devMode: true,
            actor: actorUser,
            projects: [proj1, proj2],
          }),
        }),
        loadProjectData: createAsyncLogic({ run: loadProjectData }),
        seedDemoProject: createAsyncLogic({
          run: async (): Promise<SeedDemoOutput> => ({
            seedRes: { ok: true, seeded: false, projectId: proj1.id },
            projects: [proj1, proj2],
          }),
        }),
        projectSocket: createCallbackLogic(() => () => {}),
      },
    });

    const actor = createActor(machine).start();
    const snapshot = await waitFor(actor, (s) => s.matches({ workspace: { ready: "idle" } }));

    expect(loadProjectData).toHaveBeenCalledTimes(1);
    expect(snapshot.context.devMode).toBe(true);
    expect(snapshot.context.actor).toEqual(actorUser);
    expect(snapshot.context.projects).toEqual([proj1, proj2]);
    expect(snapshot.context.selectedProjectId).toBe(proj1.id);
    expect(snapshot.context.repositories).toHaveLength(1);
    expect(snapshot.context.vcsSettings?.provider).toBe("none");
    expect(snapshot.context.vcsProviders).toHaveLength(2);
    expect(snapshot.context.board?.items).toEqual([item1]);
    expect(snapshot.context.dag?.nodes).toHaveLength(1);
    expect(snapshot.context.inbox?.projectId).toBe(proj1.id);
    expect(snapshot.context.telemetry?.totalWorkItems).toBe(1);
    expect(snapshot.context.workerClients).toEqual({
      projectId: proj1.id,
      connectedCount: 0,
      idleCount: 0,
      busyCount: 0,
      drainingCount: 0,
      dispatchPaused: false,
      dispatchPausedAt: null,
      dispatchPausedBy: null,
      dispatchPausedReason: null,
      workers: [],
    });
    expect(snapshot.context.refreshNonce).toBe(1);
    expect(snapshot.matches({ socket: { session: "connecting" } })).toBe(true);
  });

  it("debounces WS_BOARD_EVENT for 150ms, reloads project data, and increments refreshNonce", async () => {
    vi.useFakeTimers();

    const proj1 = makeProject({ id: "proj-1" });
    const loadProjectData = vi.fn(
      async (): Promise<ProjectDataOutput> => makeProjectData(proj1, [makeWorkItem()])
    );

    const machine = workspaceMachine.provide({
      actors: {
        bootWorkspace: createAsyncLogic({
          run: async (): Promise<BootWorkspaceOutput> => ({
            devMode: false,
            actor: makeActorUser(),
            projects: [proj1],
          }),
        }),
        loadProjectData: createAsyncLogic({ run: loadProjectData }),
        seedDemoProject: createAsyncLogic({
          run: async (): Promise<SeedDemoOutput> => ({
            seedRes: { ok: true, seeded: false, projectId: proj1.id },
            projects: [proj1],
          }),
        }),
        projectSocket: createCallbackLogic(() => () => {}),
      },
    });

    const actor = createActor(machine).start();
    await vi.advanceTimersByTimeAsync(0);

    expect(actor.getSnapshot().matches({ workspace: { ready: "idle" } })).toBe(true);
    expect(loadProjectData).toHaveBeenCalledTimes(1);
    expect(actor.getSnapshot().context.refreshNonce).toBe(1);

    actor.send({
      type: "WS_BOARD_EVENT",
      event: {
        kind: "work_item_updated",
        projectId: proj1.id,
        workItemId: "wi-1",
        timestamp: "2026-01-01T00:00:01.000Z",
      },
    });
    expect(actor.getSnapshot().matches({ workspace: { ready: "debouncingRefresh" } })).toBe(true);

    await vi.advanceTimersByTimeAsync(100);
    expect(loadProjectData).toHaveBeenCalledTimes(1);

    actor.send({
      type: "WS_BOARD_EVENT",
      event: {
        kind: "work_item_updated",
        projectId: proj1.id,
        workItemId: "wi-1",
        timestamp: "2026-01-01T00:00:02.000Z",
      },
    });
    expect(actor.getSnapshot().matches({ workspace: { ready: "debouncingRefresh" } })).toBe(true);

    await vi.advanceTimersByTimeAsync(100);
    expect(actor.getSnapshot().matches({ workspace: { ready: "debouncingRefresh" } })).toBe(true);
    expect(loadProjectData).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(50);
    expect(actor.getSnapshot().matches({ workspace: { ready: "idle" } })).toBe(true);
    expect(loadProjectData).toHaveBeenCalledTimes(2);
    expect(actor.getSnapshot().context.refreshNonce).toBe(2);
  });

  it("tracks socket lifecycle across SOCKET_OPEN, SOCKET_CLOSED exponential backoff, reconnecting status beyond 3 disconnects, and offline when no project is selected", async () => {
    vi.useFakeTimers();

    const proj1 = makeProject({ id: "proj-1" });
    const machine = workspaceMachine.provide({
      actors: {
        bootWorkspace: createAsyncLogic({
          run: async (): Promise<BootWorkspaceOutput> => ({
            devMode: false,
            actor: makeActorUser(),
            projects: [proj1],
          }),
        }),
        loadProjectData: createAsyncLogic({
          run: async (): Promise<ProjectDataOutput> => makeProjectData(proj1),
        }),
        seedDemoProject: createAsyncLogic({
          run: async (): Promise<SeedDemoOutput> => ({
            seedRes: { ok: true, seeded: false, projectId: proj1.id },
            projects: [proj1],
          }),
        }),
        projectSocket: createCallbackLogic(() => () => {}),
      },
    });

    const actor = createActor(machine).start();
    await vi.advanceTimersByTimeAsync(0);

    expect(actor.getSnapshot().matches({ socket: { session: "connecting" } })).toBe(true);
    expect(getSocketDisplayStatus(actor.getSnapshot())).toBe("reconnecting");

    actor.send({ type: "SOCKET_OPEN" });
    expect(actor.getSnapshot().matches({ socket: { session: "live" } })).toBe(true);
    expect(getSocketDisplayStatus(actor.getSnapshot())).toBe("connected");
    expect(actor.getSnapshot().context.reconnectAttempt).toBe(0);

    const expectedBackoffsMs = [2000, 4000, 8000, 16000, 30000, 30000];
    for (const [i, delayMs] of expectedBackoffsMs.entries()) {
      const attempt = i + 1;

      actor.send({ type: "SOCKET_CLOSED" });
      const snap = actor.getSnapshot();
      expect(snap.matches({ socket: "reconnecting" })).toBe(true);
      expect(snap.context.reconnectAttempt).toBe(attempt);
      expect(getSocketDisplayStatus(snap)).toBe("reconnecting");

      await vi.advanceTimersByTimeAsync(delayMs - 1);
      expect(actor.getSnapshot().matches({ socket: "reconnecting" })).toBe(true);

      await vi.advanceTimersByTimeAsync(1);
      expect(actor.getSnapshot().matches({ socket: { session: "connecting" } })).toBe(true);
    }

    actor.send({ type: "SOCKET_OPEN" });
    expect(getSocketDisplayStatus(actor.getSnapshot())).toBe("connected");
    expect(actor.getSnapshot().context.reconnectAttempt).toBe(0);

    actor.send({ type: "SELECT_PROJECT", projectId: null });
    expect(actor.getSnapshot().matches({ socket: "offline" })).toBe(true);
    expect(getSocketDisplayStatus(actor.getSnapshot())).toBe("offline");
  });

  it("does not double-fetch on initial SOCKET_OPEN, and resyncs once on SOCKET_OPEN after SOCKET_CLOSED", async () => {
    vi.useFakeTimers();

    const proj1 = makeProject({ id: "proj-1" });
    const loadProjectData = vi.fn(
      async (): Promise<ProjectDataOutput> => makeProjectData(proj1, [makeWorkItem()])
    );

    const machine = workspaceMachine.provide({
      actors: {
        bootWorkspace: createAsyncLogic({
          run: async (): Promise<BootWorkspaceOutput> => ({
            devMode: false,
            actor: makeActorUser(),
            projects: [proj1],
          }),
        }),
        loadProjectData: createAsyncLogic({ run: loadProjectData }),
        seedDemoProject: createAsyncLogic({
          run: async (): Promise<SeedDemoOutput> => ({
            seedRes: { ok: true, seeded: false, projectId: proj1.id },
            projects: [proj1],
          }),
        }),
        projectSocket: createCallbackLogic(() => () => {}),
      },
    });

    const actor = createActor(machine).start();
    await vi.advanceTimersByTimeAsync(0);

    expect(actor.getSnapshot().matches({ workspace: { ready: "idle" } })).toBe(true);
    expect(loadProjectData).toHaveBeenCalledTimes(1);

    actor.send({ type: "SOCKET_OPEN" });
    expect(actor.getSnapshot().matches({ socket: { session: "live" } })).toBe(true);
    expect(actor.getSnapshot().matches({ workspace: { ready: "idle" } })).toBe(true);
    expect(loadProjectData).toHaveBeenCalledTimes(1);

    actor.send({ type: "SOCKET_CLOSED" });
    expect(actor.getSnapshot().matches({ socket: "reconnecting" })).toBe(true);

    await vi.advanceTimersByTimeAsync(2000);
    expect(actor.getSnapshot().matches({ socket: { session: "connecting" } })).toBe(true);

    actor.send({ type: "SOCKET_OPEN" });
    expect(actor.getSnapshot().matches({ socket: { session: "live" } })).toBe(true);
    expect(actor.getSnapshot().matches({ workspace: { ready: "loadingProject" } })).toBe(true);

    await vi.advanceTimersByTimeAsync(0);
    expect(actor.getSnapshot().matches({ workspace: { ready: "idle" } })).toBe(true);
    expect(loadProjectData).toHaveBeenCalledTimes(2);
    expect(actor.getSnapshot().context.refreshNonce).toBe(2);

    actor.send({ type: "SOCKET_OPEN" });
    expect(actor.getSnapshot().matches({ workspace: { ready: "idle" } })).toBe(true);
    expect(loadProjectData).toHaveBeenCalledTimes(2);
  });

  it("does not abort in-flight loadProjectData on SOCKET_OPEN after SOCKET_CLOSED and queues one coalesced refresh", async () => {
    vi.useFakeTimers();

    const proj1 = makeProject({ id: "proj-1" });
    const item1 = makeWorkItem({ id: "wi-1" });
    const item2 = makeWorkItem({ id: "wi-2" });
    const item3 = makeWorkItem({ id: "wi-3" });
    const deferreds: Array<(data: ProjectDataOutput) => void> = [];
    let callCount = 0;

    const loadProjectData = vi.fn(async (): Promise<ProjectDataOutput> => {
      callCount += 1;
      if (callCount === 1) {
        return makeProjectData(proj1, [item1]);
      }
      return new Promise<ProjectDataOutput>((resolve) => {
        deferreds.push(resolve);
      });
    });

    const machine = workspaceMachine.provide({
      actors: {
        bootWorkspace: createAsyncLogic({
          run: async (): Promise<BootWorkspaceOutput> => ({
            devMode: false,
            actor: makeActorUser(),
            projects: [proj1],
          }),
        }),
        loadProjectData: createAsyncLogic({ run: loadProjectData }),
        seedDemoProject: createAsyncLogic({
          run: async (): Promise<SeedDemoOutput> => ({
            seedRes: { ok: true, seeded: false, projectId: proj1.id },
            projects: [proj1],
          }),
        }),
        projectSocket: createCallbackLogic(() => () => {}),
      },
    });

    const actor = createActor(machine).start();
    await vi.advanceTimersByTimeAsync(0);
    expect(loadProjectData).toHaveBeenCalledTimes(1);

    actor.send({ type: "SOCKET_CLOSED" });
    await vi.advanceTimersByTimeAsync(2000);
    expect(actor.getSnapshot().matches({ socket: { session: "connecting" } })).toBe(true);

    actor.send({ type: "RESUME_SYNC" });
    expect(actor.getSnapshot().matches({ workspace: { ready: "loadingProject" } })).toBe(true);
    expect(loadProjectData).toHaveBeenCalledTimes(2);
    expect(deferreds).toHaveLength(1);

    actor.send({ type: "SOCKET_OPEN" });
    expect(actor.getSnapshot().matches({ socket: { session: "live" } })).toBe(true);
    expect(actor.getSnapshot().matches({ workspace: { ready: "loadingProject" } })).toBe(true);
    expect(loadProjectData).toHaveBeenCalledTimes(2);

    deferreds[0]?.(makeProjectData(proj1, [item2]));
    await vi.advanceTimersByTimeAsync(0);
    expect(actor.getSnapshot().matches({ workspace: { ready: "debouncingRefresh" } })).toBe(true);
    expect(actor.getSnapshot().context.board?.items).toEqual([item2]);
    expect(actor.getSnapshot().context.refreshNonce).toBe(2);

    await vi.advanceTimersByTimeAsync(149);
    expect(actor.getSnapshot().matches({ workspace: { ready: "debouncingRefresh" } })).toBe(true);
    expect(loadProjectData).toHaveBeenCalledTimes(2);

    await vi.advanceTimersByTimeAsync(1);
    expect(actor.getSnapshot().matches({ workspace: { ready: "loadingProject" } })).toBe(true);
    expect(loadProjectData).toHaveBeenCalledTimes(3);
    expect(deferreds).toHaveLength(2);

    deferreds[1]?.(makeProjectData(proj1, [item3]));
    await vi.advanceTimersByTimeAsync(0);
    expect(actor.getSnapshot().matches({ workspace: { ready: "idle" } })).toBe(true);
    expect(actor.getSnapshot().context.board?.items).toEqual([item3]);
    expect(actor.getSnapshot().context.refreshNonce).toBe(3);

    actor.send({ type: "SOCKET_OPEN" });
    expect(actor.getSnapshot().matches({ workspace: { ready: "idle" } })).toBe(true);
    expect(loadProjectData).toHaveBeenCalledTimes(3);
  });

  it("coalesces multiple WS_BOARD_EVENTs during loadingProject without aborting the in-flight batch", async () => {
    vi.useFakeTimers();

    const proj1 = makeProject({ id: "proj-1" });
    const item1 = makeWorkItem({ id: "wi-1" });
    const item2 = makeWorkItem({ id: "wi-2" });
    const item3 = makeWorkItem({ id: "wi-3" });
    const deferreds: Array<(data: ProjectDataOutput) => void> = [];
    let callCount = 0;

    const loadProjectData = vi.fn(async (): Promise<ProjectDataOutput> => {
      callCount += 1;
      if (callCount === 1) {
        return makeProjectData(proj1, [item1]);
      }
      return new Promise<ProjectDataOutput>((resolve) => {
        deferreds.push(resolve);
      });
    });

    const machine = workspaceMachine.provide({
      actors: {
        bootWorkspace: createAsyncLogic({
          run: async (): Promise<BootWorkspaceOutput> => ({
            devMode: false,
            actor: makeActorUser(),
            projects: [proj1],
          }),
        }),
        loadProjectData: createAsyncLogic({ run: loadProjectData }),
        seedDemoProject: createAsyncLogic({
          run: async (): Promise<SeedDemoOutput> => ({
            seedRes: { ok: true, seeded: false, projectId: proj1.id },
            projects: [proj1],
          }),
        }),
        projectSocket: createCallbackLogic(() => () => {}),
      },
    });

    const actor = createActor(machine).start();
    await vi.advanceTimersByTimeAsync(0);
    expect(loadProjectData).toHaveBeenCalledTimes(1);

    actor.send({ type: "RESUME_SYNC" });
    expect(actor.getSnapshot().matches({ workspace: { ready: "loadingProject" } })).toBe(true);
    expect(loadProjectData).toHaveBeenCalledTimes(2);
    expect(deferreds).toHaveLength(1);

    for (const seq of [1, 2, 3]) {
      actor.send({
        type: "WS_BOARD_EVENT",
        event: {
          kind: "work_item_updated",
          projectId: proj1.id,
          workItemId: `wi-${seq}`,
          timestamp: `2026-01-01T00:00:0${seq}.000Z`,
        },
      });
    }

    expect(actor.getSnapshot().matches({ workspace: { ready: "loadingProject" } })).toBe(true);
    expect(loadProjectData).toHaveBeenCalledTimes(2);

    deferreds[0]?.(makeProjectData(proj1, [item2]));
    await vi.advanceTimersByTimeAsync(0);
    expect(actor.getSnapshot().matches({ workspace: { ready: "debouncingRefresh" } })).toBe(true);
    expect(actor.getSnapshot().context.board?.items).toEqual([item2]);
    expect(actor.getSnapshot().context.refreshNonce).toBe(2);

    await vi.advanceTimersByTimeAsync(149);
    expect(actor.getSnapshot().matches({ workspace: { ready: "debouncingRefresh" } })).toBe(true);
    expect(loadProjectData).toHaveBeenCalledTimes(2);

    await vi.advanceTimersByTimeAsync(1);
    expect(actor.getSnapshot().matches({ workspace: { ready: "loadingProject" } })).toBe(true);
    expect(loadProjectData).toHaveBeenCalledTimes(3);

    deferreds[1]?.(makeProjectData(proj1, [item3]));
    await vi.advanceTimersByTimeAsync(0);
    expect(actor.getSnapshot().matches({ workspace: { ready: "idle" } })).toBe(true);
    expect(actor.getSnapshot().context.board?.items).toEqual([item3]);
    expect(actor.getSnapshot().context.refreshNonce).toBe(3);
  });

  it("cancels debounce wait and loads immediately on RESUME_SYNC during debouncingRefresh", async () => {
    vi.useFakeTimers();

    const proj1 = makeProject({ id: "proj-1" });
    const loadProjectData = vi.fn(
      async (): Promise<ProjectDataOutput> => makeProjectData(proj1, [makeWorkItem()])
    );

    const machine = workspaceMachine.provide({
      actors: {
        bootWorkspace: createAsyncLogic({
          run: async (): Promise<BootWorkspaceOutput> => ({
            devMode: false,
            actor: makeActorUser(),
            projects: [proj1],
          }),
        }),
        loadProjectData: createAsyncLogic({ run: loadProjectData }),
        seedDemoProject: createAsyncLogic({
          run: async (): Promise<SeedDemoOutput> => ({
            seedRes: { ok: true, seeded: false, projectId: proj1.id },
            projects: [proj1],
          }),
        }),
        projectSocket: createCallbackLogic(() => () => {}),
      },
    });

    const actor = createActor(machine).start();
    await vi.advanceTimersByTimeAsync(0);
    expect(loadProjectData).toHaveBeenCalledTimes(1);

    actor.send({
      type: "WS_BOARD_EVENT",
      event: {
        kind: "work_item_updated",
        projectId: proj1.id,
        workItemId: "wi-1",
        timestamp: "2026-01-01T00:00:01.000Z",
      },
    });
    expect(actor.getSnapshot().matches({ workspace: { ready: "debouncingRefresh" } })).toBe(true);

    await vi.advanceTimersByTimeAsync(50);
    expect(actor.getSnapshot().matches({ workspace: { ready: "debouncingRefresh" } })).toBe(true);
    expect(loadProjectData).toHaveBeenCalledTimes(1);

    actor.send({ type: "RESUME_SYNC" });
    expect(actor.getSnapshot().matches({ workspace: { ready: "loadingProject" } })).toBe(true);

    await vi.advanceTimersByTimeAsync(0);
    expect(actor.getSnapshot().matches({ workspace: { ready: "idle" } })).toBe(true);
    expect(loadProjectData).toHaveBeenCalledTimes(2);
    expect(actor.getSnapshot().context.refreshNonce).toBe(2);

    await vi.advanceTimersByTimeAsync(200);
    expect(actor.getSnapshot().matches({ workspace: { ready: "idle" } })).toBe(true);
    expect(loadProjectData).toHaveBeenCalledTimes(2);
  });

  it("surfaces fetchMe and fetchConfig failures in bootWorkspace without blocking project loading", async () => {
    const proj1 = makeProject({ id: "proj-1", key: "CORE" });

    const runBootCase = async (options: {
      configResponse: () => Response;
      meResponse: () => Response;
    }) => {
      vi.stubGlobal(
        "fetch",
        vi.fn(async (input: RequestInfo | URL) => {
          const url = String(input);
          if (url === "/api/v1/config") {
            return options.configResponse();
          }
          if (url === "/api/v1/me") {
            return options.meResponse();
          }
          if (url === "/api/v1/projects") {
            return new Response(JSON.stringify({ projects: [proj1] }), {
              status: 200,
              headers: { "Content-Type": "application/json" },
            });
          }
          throw new Error(`Unexpected fetch: ${url}`);
        })
      );

      const machine = workspaceMachine.provide({
        actors: {
          loadProjectData: createAsyncLogic({
            run: async (): Promise<ProjectDataOutput> => makeProjectData(proj1),
          }),
          projectSocket: createCallbackLogic(() => () => {}),
        },
      });

      const emitted: WorkspaceMachineEmittedEvent[] = [];
      const actor = createActor(machine);
      actor.on("NOTIFY", (event) => emitted.push(event));
      actor.start();

      const snapshot = await waitFor(actor, (s) => s.matches({ workspace: { ready: "idle" } }));
      return { snapshot, emitted };
    };

    const meFail = await runBootCase({
      configResponse: () =>
        new Response(JSON.stringify({ devMode: false }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      meResponse: () =>
        new Response(
          JSON.stringify({ error: { code: "INTERNAL_ERROR", message: "Auth service down" } }),
          { status: 500, headers: { "Content-Type": "application/json" } }
        ),
    });

    expect(meFail.snapshot.context.controlPlaneVersion).toBe("");
    expect(meFail.snapshot.context.actor).toBeNull();
    expect(meFail.snapshot.context.projects).toEqual([proj1]);
    expect(meFail.snapshot.context.selectedProjectId).toBe(proj1.id);
    expect(meFail.snapshot.context.banner?.tone).toBe("error");
    expect(meFail.snapshot.context.banner?.text).toContain("Failed to load current actor");
    expect(meFail.snapshot.context.banner?.text).toContain("Auth service down");
    expect(meFail.emitted).toContainEqual({
      type: "NOTIFY",
      tone: "error",
      title: "Workspace initialization error",
      description: meFail.snapshot.context.banner?.text,
    });

    const bothFail = await runBootCase({
      configResponse: () =>
        new Response(
          JSON.stringify({ error: { code: "UNAVAILABLE", message: "Config unavailable" } }),
          { status: 503, headers: { "Content-Type": "application/json" } }
        ),
      meResponse: () =>
        new Response(
          JSON.stringify({ error: { code: "UNAUTHORIZED", message: "Session expired" } }),
          { status: 401, headers: { "Content-Type": "application/json" } }
        ),
    });

    expect(bothFail.snapshot.context.controlPlaneVersion).toBe("");
    expect(bothFail.snapshot.context.actor).toBeNull();
    expect(bothFail.snapshot.context.projects).toEqual([proj1]);
    expect(bothFail.snapshot.context.selectedProjectId).toBe(proj1.id);
    expect(bothFail.snapshot.context.banner?.tone).toBe("error");
    expect(bothFail.snapshot.context.banner?.text).toContain("Failed to load workspace config");
    expect(bothFail.snapshot.context.banner?.text).toContain("Config unavailable");
    expect(bothFail.snapshot.context.banner?.text).toContain("Failed to load current actor");
    expect(bothFail.snapshot.context.banner?.text).toContain("Session expired");
    expect(bothFail.emitted).toContainEqual({
      type: "NOTIFY",
      tone: "error",
      title: "Workspace initialization error",
      description: bothFail.snapshot.context.banner?.text,
    });

    const withVersion = await runBootCase({
      configResponse: () =>
        new Response(JSON.stringify({ devMode: false, version: " v0.9.0 " }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      meResponse: () =>
        new Response(
          JSON.stringify({ error: { code: "UNAUTHORIZED", message: "Session expired" } }),
          { status: 401, headers: { "Content-Type": "application/json" } }
        ),
    });
    expect(withVersion.snapshot.context.controlPlaneVersion).toBe("v0.9.0");
    expect(withVersion.snapshot.context.devMode).toBe(false);

    vi.unstubAllGlobals();
  });

  it("handles RESUME_SYNC during exponential backoff by reconnecting immediately, resetting attempt, and reloading project data", async () => {
    vi.useFakeTimers();

    const proj1 = makeProject({ id: "proj-1" });
    const loadProjectData = vi.fn(
      async (): Promise<ProjectDataOutput> => makeProjectData(proj1, [makeWorkItem()])
    );

    const machine = workspaceMachine.provide({
      actors: {
        bootWorkspace: createAsyncLogic({
          run: async (): Promise<BootWorkspaceOutput> => ({
            devMode: false,
            actor: makeActorUser(),
            projects: [proj1],
          }),
        }),
        loadProjectData: createAsyncLogic({ run: loadProjectData }),
        seedDemoProject: createAsyncLogic({
          run: async (): Promise<SeedDemoOutput> => ({
            seedRes: { ok: true, seeded: false, projectId: proj1.id },
            projects: [proj1],
          }),
        }),
        projectSocket: createCallbackLogic(() => () => {}),
      },
    });

    const actor = createActor(machine).start();
    await vi.advanceTimersByTimeAsync(0);

    expect(actor.getSnapshot().matches({ workspace: { ready: "idle" } })).toBe(true);
    expect(loadProjectData).toHaveBeenCalledTimes(1);

    actor.send({ type: "SOCKET_CLOSED" });
    await vi.advanceTimersByTimeAsync(2000);
    expect(actor.getSnapshot().matches({ socket: { session: "connecting" } })).toBe(true);

    actor.send({ type: "SOCKET_CLOSED" });
    await vi.advanceTimersByTimeAsync(4000);
    expect(actor.getSnapshot().matches({ socket: { session: "connecting" } })).toBe(true);

    actor.send({ type: "SOCKET_CLOSED" });
    const backoffSnap = actor.getSnapshot();
    expect(backoffSnap.matches({ socket: "reconnecting" })).toBe(true);
    expect(backoffSnap.context.reconnectAttempt).toBe(3);

    actor.send({ type: "RESUME_SYNC" });
    const immediateSnap = actor.getSnapshot();
    expect(immediateSnap.matches({ socket: { session: "connecting" } })).toBe(true);
    expect(immediateSnap.context.reconnectAttempt).toBe(0);
    expect(immediateSnap.matches({ workspace: { ready: "loadingProject" } })).toBe(true);

    await vi.advanceTimersByTimeAsync(0);
    expect(loadProjectData).toHaveBeenCalledTimes(2);
    expect(actor.getSnapshot().matches({ workspace: { ready: "idle" } })).toBe(true);
  });

  it("handles SEED_DEMO by updating projects, selecting the seeded project, emitting NOTIFY, and reloading data", async () => {
    const seededProject = makeProject({ id: "proj-core", key: "CORE", name: "Seeded Core" });
    const seededItem = makeWorkItem({ id: "wi-seeded", projectId: seededProject.id });

    const loadProjectData = vi.fn(
      async ({ input }: { input: { projectId: string } }): Promise<ProjectDataOutput> =>
        makeProjectData(seededProject, input.projectId === seededProject.id ? [seededItem] : [])
    );

    const machine = workspaceMachine.provide({
      actors: {
        bootWorkspace: createAsyncLogic({
          run: async (): Promise<BootWorkspaceOutput> => ({
            devMode: true,
            actor: makeActorUser(),
            projects: [],
          }),
        }),
        loadProjectData: createAsyncLogic({ run: loadProjectData }),
        seedDemoProject: createAsyncLogic({
          run: async (): Promise<SeedDemoOutput> => ({
            seedRes: { ok: true, seeded: true, projectId: seededProject.id },
            projects: [seededProject],
          }),
        }),
        projectSocket: createCallbackLogic(() => () => {}),
      },
    });

    const emitted: WorkspaceMachineEmittedEvent[] = [];
    const actor = createActor(machine);
    actor.on("NOTIFY", (event) => emitted.push(event));
    actor.start();

    await waitFor(actor, (s) => s.matches({ workspace: { ready: "idle" } }));
    expect(actor.getSnapshot().context.selectedProjectId).toBeNull();
    expect(actor.getSnapshot().matches({ socket: "offline" })).toBe(true);

    actor.send({ type: "SEED_DEMO" });
    const snap = await waitFor(
      actor,
      (s) => s.matches({ workspace: { ready: "idle" } }) && s.context.refreshNonce === 1
    );

    expect(snap.context.projects).toEqual([seededProject]);
    expect(snap.context.selectedProjectId).toBe(seededProject.id);
    expect(snap.context.board?.items).toEqual([seededItem]);
    expect(snap.context.banner?.tone).toBe("success");
    expect(loadProjectData).toHaveBeenCalledWith(
      expect.objectContaining({
        input: { projectId: seededProject.id },
      }),
      expect.anything()
    );
    expect(emitted).toContainEqual({
      type: "NOTIFY",
      tone: "success",
      title: "Demo data loaded",
      description:
        "Seeded CORE demo project with 8 DAG work items, approval gate, R2 verification packet, and quarantined incident.",
    });
  });

  it("applies initialTab and initialProjectKey by key, id, or fallback on boot", async () => {
    const proj1 = makeProject({ id: "proj-1", key: "CORE" });
    const proj2 = makeProject({ id: "proj-2", key: "INFRA" });

    const makeTestMachine = () =>
      workspaceMachine.provide({
        actors: {
          bootWorkspace: createAsyncLogic({
            run: async (): Promise<BootWorkspaceOutput> => ({
              devMode: false,
              actor: makeActorUser(),
              projects: [proj1, proj2],
            }),
          }),
          loadProjectData: createAsyncLogic({
            run: async ({ input }: { input: { projectId: string } }): Promise<ProjectDataOutput> =>
              makeProjectData(input.projectId === proj2.id ? proj2 : proj1),
          }),
          seedDemoProject: createAsyncLogic({
            run: async (): Promise<SeedDemoOutput> => ({
              seedRes: { ok: true, seeded: false, projectId: proj1.id },
              projects: [proj1, proj2],
            }),
          }),
          projectSocket: createCallbackLogic(() => () => {}),
        },
      });

    const byKeyActor = createActor(makeTestMachine(), {
      input: { initialTab: "inbox", initialProjectKey: "infra" },
    }).start();
    const byKeySnap = await waitFor(byKeyActor, (s) => s.matches({ workspace: { ready: "idle" } }));
    expect(byKeySnap.context.activeTab).toBe("inbox");
    expect(byKeySnap.context.selectedProjectId).toBe(proj2.id);

    const byIdActor = createActor(makeTestMachine(), {
      input: { initialTab: "dag", initialProjectKey: "proj-2" },
    }).start();
    const byIdSnap = await waitFor(byIdActor, (s) => s.matches({ workspace: { ready: "idle" } }));
    expect(byIdSnap.context.activeTab).toBe("dag");
    expect(byIdSnap.context.selectedProjectId).toBe(proj2.id);

    const fallbackActor = createActor(makeTestMachine(), {
      input: { initialProjectKey: "MISSING" },
    }).start();
    const fallbackSnap = await waitFor(fallbackActor, (s) =>
      s.matches({ workspace: { ready: "idle" } })
    );
    expect(fallbackSnap.context.activeTab).toBe("board");
    expect(fallbackSnap.context.selectedProjectId).toBe(proj1.id);

    const settingsActor = createActor(makeTestMachine(), {
      input: { initialTab: "settings", initialProjectKey: "CORE" },
    }).start();
    const settingsSnap = await waitFor(settingsActor, (s) =>
      s.matches({ workspace: { ready: "idle" } })
    );
    expect(settingsSnap.context.activeTab).toBe("settings");
    expect(settingsSnap.context.vcsSettings?.projectId).toBe(proj1.id);
    expect(settingsSnap.context.workerClients?.projectId).toBe(proj1.id);

    settingsActor.send({ type: "SELECT_PROJECT", projectId: proj2.id });
    expect(settingsActor.getSnapshot().context.workerClients).toBeNull();
    const switchedSnap = await waitFor(
      settingsActor,
      (s) =>
        s.matches({ workspace: { ready: "idle" } }) &&
        s.context.workerClients?.projectId === proj2.id
    );
    expect(switchedSnap.context.selectedProjectId).toBe(proj2.id);

    settingsActor.send({ type: "SELECT_PROJECT", projectId: null });
    expect(settingsActor.getSnapshot().context.vcsSettings).toBeNull();
    expect(settingsActor.getSnapshot().context.vcsProviders).toEqual([]);
    expect(settingsActor.getSnapshot().context.workerClients).toBeNull();
  });

  it("handles SET_NEW_PROJECT_DIALOG and PROJECT_CREATED from 0 projects", async () => {
    const newProject = makeProject({ id: "proj-new", key: "ALPHA", name: "Alpha Project" });
    const loadProjectData = vi.fn(
      async ({ input }: { input: { projectId: string } }): Promise<ProjectDataOutput> =>
        makeProjectData(newProject, [makeWorkItem({ projectId: input.projectId })])
    );

    const machine = workspaceMachine.provide({
      actors: {
        bootWorkspace: createAsyncLogic({
          run: async (): Promise<BootWorkspaceOutput> => ({
            devMode: false,
            actor: makeActorUser(),
            projects: [],
          }),
        }),
        loadProjectData: createAsyncLogic({ run: loadProjectData }),
        seedDemoProject: createAsyncLogic({
          run: async (): Promise<SeedDemoOutput> => ({
            seedRes: { ok: true, seeded: false, projectId: newProject.id },
            projects: [newProject],
          }),
        }),
        projectSocket: createCallbackLogic(() => () => {}),
      },
    });

    const emitted: WorkspaceMachineEmittedEvent[] = [];
    const actor = createActor(machine);
    actor.on("NOTIFY", (event) => emitted.push(event));
    actor.start();

    await waitFor(actor, (s) => s.matches({ workspace: { ready: "idle" } }));
    expect(actor.getSnapshot().context.selectedProjectId).toBeNull();
    expect(actor.getSnapshot().matches({ socket: "offline" })).toBe(true);

    actor.send({ type: "SET_NEW_PROJECT_DIALOG", open: true });
    expect(actor.getSnapshot().context.newProjectDialogOpen).toBe(true);

    actor.send({ type: "PROJECT_CREATED", project: newProject });
    expect(actor.getSnapshot().context.newProjectDialogOpen).toBe(false);
    expect(actor.getSnapshot().context.selectedProjectId).toBe(newProject.id);
    expect(actor.getSnapshot().context.activeTab).toBe("get-started");
    expect(actor.getSnapshot().matches({ socket: { session: "connecting" } })).toBe(true);

    const readySnap = await waitFor(
      actor,
      (s) => s.matches({ workspace: { ready: "idle" } }) && s.context.refreshNonce === 1
    );
    expect(readySnap.context.projects).toEqual([newProject]);
    expect(readySnap.context.board?.project.id).toBe(newProject.id);
    expect(readySnap.context.banner).toEqual({
      tone: "success",
      text: "Created project ALPHA: Alpha Project",
    });
    expect(loadProjectData).toHaveBeenCalledWith(
      expect.objectContaining({ input: { projectId: newProject.id } }),
      expect.anything()
    );
    expect(emitted).toContainEqual({
      type: "NOTIFY",
      tone: "success",
      title: "Project created",
      description: "Created project ALPHA: Alpha Project",
    });

    actor.send({ type: "SOCKET_OPEN" });
    expect(actor.getSnapshot().matches({ socket: { session: "live" } })).toBe(true);
  });

  it("tracks createWorkItemDialog mutually exclusively across all modes", async () => {
    const machine = workspaceMachine.provide({
      actors: {
        bootWorkspace: createAsyncLogic({
          run: async (): Promise<BootWorkspaceOutput> => ({
            devMode: false,
            actor: makeActorUser(),
            projects: [],
          }),
        }),
        loadProjectData: createAsyncLogic({
          run: async ({ input }: { input: { projectId: string } }): Promise<ProjectDataOutput> =>
            makeProjectData(makeProject({ id: input.projectId }), []),
        }),
        seedDemoProject: createAsyncLogic({
          run: async (): Promise<SeedDemoOutput> => ({
            seedRes: { ok: true, seeded: false, projectId: "proj-1" },
            projects: [],
          }),
        }),
        projectSocket: createCallbackLogic(() => () => {}),
      },
    });

    const actor = createActor(machine);
    actor.start();
    await waitFor(actor, (s) => s.matches({ workspace: { ready: "idle" } }));

    expect(actor.getSnapshot().context.createWorkItemDialog).toBeNull();

    for (const mode of ["bug", "feature", "improvement", "full", null] as const) {
      actor.send({ type: "SET_CREATE_WORK_ITEM_DIALOG", mode });
      expect(actor.getSnapshot().context.createWorkItemDialog).toBe(mode);
    }

    actor.stop();
  });

  it("handles PROJECT_CREATED from an existing project by prepending, clearing stale data, and re-entering socket.session", async () => {
    const existingProject = makeProject({ id: "proj-1", key: "CORE", name: "Core Platform" });
    const createdProject = makeProject({ id: "proj-2", key: "BETA", name: "Beta Platform" });
    const secondLoadDeferred: { resolve: ((data: ProjectDataOutput) => void) | null } = {
      resolve: null,
    };

    const loadProjectData = vi.fn(
      async ({ input }: { input: { projectId: string } }): Promise<ProjectDataOutput> => {
        if (input.projectId === existingProject.id) {
          return makeProjectData(existingProject, [
            makeWorkItem({ projectId: existingProject.id }),
          ]);
        }
        return new Promise<ProjectDataOutput>((resolve) => {
          secondLoadDeferred.resolve = resolve;
        });
      }
    );

    const machine = workspaceMachine.provide({
      actors: {
        bootWorkspace: createAsyncLogic({
          run: async (): Promise<BootWorkspaceOutput> => ({
            devMode: false,
            actor: makeActorUser(),
            projects: [existingProject],
          }),
        }),
        loadProjectData: createAsyncLogic({ run: loadProjectData }),
        seedDemoProject: createAsyncLogic({
          run: async (): Promise<SeedDemoOutput> => ({
            seedRes: { ok: true, seeded: false, projectId: existingProject.id },
            projects: [existingProject],
          }),
        }),
        projectSocket: createCallbackLogic(() => () => {}),
      },
    });

    const emitted: WorkspaceMachineEmittedEvent[] = [];
    const actor = createActor(machine);
    actor.on("NOTIFY", (event) => emitted.push(event));
    actor.start();

    await waitFor(actor, (s) => s.matches({ workspace: { ready: "idle" } }));
    actor.send({ type: "SOCKET_OPEN" });
    expect(actor.getSnapshot().matches({ socket: { session: "live" } })).toBe(true);

    actor.send({ type: "SET_NEW_PROJECT_DIALOG", open: true });
    actor.send({ type: "PROJECT_CREATED", project: createdProject });

    const transitionSnap = actor.getSnapshot();
    expect(transitionSnap.matches({ workspace: { ready: "loadingProject" } })).toBe(true);
    expect(transitionSnap.matches({ socket: { session: "connecting" } })).toBe(true);
    expect(transitionSnap.context.socketConnected).toBe(false);
    expect(transitionSnap.context.reconnectAttempt).toBe(0);
    expect(transitionSnap.context.newProjectDialogOpen).toBe(false);
    expect(transitionSnap.context.projects).toEqual([createdProject, existingProject]);
    expect(transitionSnap.context.selectedProjectId).toBe(createdProject.id);
    expect(transitionSnap.context.activeTab).toBe("get-started");
    expect(transitionSnap.context.repositories).toEqual([]);
    expect(transitionSnap.context.vcsSettings).toBeNull();
    expect(transitionSnap.context.vcsProviders).toEqual([]);
    expect(transitionSnap.context.board).toBeNull();
    expect(transitionSnap.context.dag).toBeNull();
    expect(transitionSnap.context.inbox).toBeNull();
    expect(transitionSnap.context.telemetry).toBeNull();
    expect(transitionSnap.context.workerClients).toBeNull();

    expect(secondLoadDeferred.resolve).not.toBeNull();
    secondLoadDeferred.resolve?.(makeProjectData(createdProject));
    const settledSnap = await waitFor(
      actor,
      (s) => s.matches({ workspace: { ready: "idle" } }) && s.context.refreshNonce === 2
    );
    expect(settledSnap.context.board?.project.id).toBe(createdProject.id);
    expect(emitted).toContainEqual({
      type: "NOTIFY",
      tone: "success",
      title: "Project created",
      description: "Created project BETA: Beta Platform",
    });
  });
});

describe("hasScope and createProject", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("checks wildcard, domain wildcard, exact, and missing scopes", () => {
    expect(hasScope({ scopes: ["*"] }, "projects:write")).toBe(true);
    expect(hasScope({ scopes: ["projects:*"] }, "projects:write")).toBe(true);
    expect(hasScope({ scopes: ["projects:write"] }, "projects:write")).toBe(true);
    expect(hasScope({ scopes: ["projects:read", "tasks:write"] }, "projects:write")).toBe(false);
    expect(hasScope({ scopes: [] }, "projects:write")).toBe(false);
  });

  it("posts to /api/v1/projects and surfaces 409 CONFLICT as ApiError", async () => {
    const created = makeProject({ id: "proj-api", key: "APIX", name: "API Project" });
    const fetchMock = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ project: created }), {
          status: 201,
          headers: { "Content-Type": "application/json" },
        })
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            error: { code: "CONFLICT", message: "Project key 'APIX' already exists" },
          }),
          {
            status: 409,
            headers: { "Content-Type": "application/json" },
          }
        )
      );

    const result = await createProject({
      key: "APIX",
      name: "API Project",
      description: "Created from UI",
      trustBoundaryGlobs: ["src/auth/**"],
    });
    expect(result).toEqual(created);
    expect(fetchMock).toHaveBeenNthCalledWith(
      1,
      "/api/v1/projects",
      expect.objectContaining({
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          key: "APIX",
          name: "API Project",
          description: "Created from UI",
          trustBoundaryGlobs: ["src/auth/**"],
        }),
      })
    );

    await expect(createProject({ key: "APIX", name: "Duplicate" })).rejects.toMatchObject({
      name: "Error",
      status: 409,
      code: "CONFLICT",
      message: "Project key 'APIX' already exists",
    });
  });
});

describe("NewProjectDialog", () => {
  it("validates and builds CreateProjectPayload and catches invalid budget numbers", () => {
    const minimal = validateAndBuildCreateProjectPayload({
      key: " CORE ",
      name: " Core Platform ",
      description: "   ",
      trustBoundaryGlobsText: "\n   \n",
      maxAttempts: "",
      maxFixRounds: "",
      maxAgentTurns: "",
      maxCostUsd: "",
    });
    expect(minimal).toEqual({
      payload: {
        key: "CORE",
        name: "Core Platform",
      },
      fieldErrors: {},
      firstInvalidField: null,
    });

    const full = validateAndBuildCreateProjectPayload({
      key: "OPS_1",
      name: "Operations",
      description: "Ops automation",
      trustBoundaryGlobsText: " src/auth/** \n\n infra/** ",
      maxAttempts: "4",
      maxFixRounds: "2",
      maxAgentTurns: "250",
      maxCostUsd: "12.5",
    });
    expect(full).toEqual({
      payload: {
        key: "OPS_1",
        name: "Operations",
        description: "Ops automation",
        trustBoundaryGlobs: ["src/auth/**", "infra/**"],
        defaultBudget: {
          maxAttempts: 4,
          maxFixRounds: 2,
          maxAgentTurns: 250,
          maxCostUsd: 12.5,
        },
      },
      fieldErrors: {},
      firstInvalidField: null,
    });

    const invalidKeyAndName = validateAndBuildCreateProjectPayload({
      key: "a",
      name: "  ",
      description: "",
      trustBoundaryGlobsText: "",
      maxAttempts: "",
      maxFixRounds: "",
      maxAgentTurns: "",
      maxCostUsd: "",
    });
    expect(invalidKeyAndName.payload).toBeNull();
    expect(invalidKeyAndName.firstInvalidField).toBe("key");
    expect(invalidKeyAndName.fieldErrors.key).toBeDefined();
    expect(invalidKeyAndName.fieldErrors.name).toBeDefined();

    const lowercaseKey = validateAndBuildCreateProjectPayload({
      key: "core",
      name: "Core",
      description: "",
      trustBoundaryGlobsText: "",
      maxAttempts: "",
      maxFixRounds: "",
      maxAgentTurns: "",
      maxCostUsd: "",
    });
    expect(lowercaseKey.payload).toBeNull();
    expect(lowercaseKey.fieldErrors.key).toBeDefined();

    const invalidBudgets = validateAndBuildCreateProjectPayload({
      key: "CORE",
      name: "Core Platform",
      description: "",
      trustBoundaryGlobsText: "",
      maxAttempts: "0",
      maxFixRounds: "-5",
      maxAgentTurns: "1.5",
      maxCostUsd: "0",
    });
    expect(invalidBudgets.payload).toBeNull();
    expect(invalidBudgets.firstInvalidField).toBe("maxAttempts");
    expect(invalidBudgets.fieldErrors.maxAttempts).toBeDefined();
    expect(invalidBudgets.fieldErrors.maxFixRounds).toBeDefined();
    expect(invalidBudgets.fieldErrors.maxAgentTurns).toBeDefined();
    expect(invalidBudgets.fieldErrors.maxCostUsd).toBeDefined();
  });

  it("checks projects:write scope for writer vs viewer actors", () => {
    const writerActor: AuthenticatedActor = {
      id: "writer-1",
      displayName: "Writer",
      role: "human",
      scopes: ["projects:write"],
      authSource: "bearer",
    };
    const viewerActor: AuthenticatedActor = {
      id: "viewer-1",
      displayName: "Viewer",
      role: "builder_agent",
      scopes: ["projects:read", "tasks:read"],
      authSource: "bearer",
    };
    expect(hasScope(writerActor, "projects:write")).toBe(true);
    expect(hasScope(viewerActor, "projects:write")).toBe(false);
  });
});

describe("workItemDialogMachine", () => {
  function setupDialogTest(options?: {
    initialDetail?: WorkItemDetail;
    reloadedDetail?: WorkItemDetail;
    changeStatusImpl?: (arg: {
      input: { workItemId: string; status: WorkItemStatus };
    }) => Promise<{ status: WorkItemStatus }>;
  }) {
    let fetchCount = 0;
    const initialDetail = options?.initialDetail ?? makeWorkItemDetail();
    const reloadedDetail = options?.reloadedDetail ?? makeWorkItemDetail();

    const fetchDetail = vi.fn(async (_arg: { input: { workItemId: string } }) => {
      fetchCount += 1;
      return fetchCount === 1 ? initialDetail : reloadedDetail;
    });
    const decideGate = vi.fn(
      async ({
        input,
      }: {
        input: { gateId: string; decision: "approved" | "rejected"; decisionNote: string };
      }) => ({ decision: input.decision })
    );
    const resetQuarantine = vi.fn(
      async (_arg: {
        input: { workItemId: string; budgetOverride?: Partial<WorkItemBudget> };
      }): Promise<unknown> => ({ ok: true })
    );
    const resumeExternal = vi.fn(
      async (_arg: { input: { workItemId: string } }): Promise<unknown> => ({ ok: true })
    );
    const changeStatus = vi.fn(
      options?.changeStatusImpl ??
        (async ({
          input,
        }: {
          input: { workItemId: string; status: WorkItemStatus };
        }): Promise<{ status: WorkItemStatus }> => ({ status: input.status }))
    );
    const approveSpec = vi.fn(
      async (_arg: { input: { workItemId: string } }): Promise<{ itemKey: string }> => ({
        itemKey: initialDetail.workItem.itemKey,
      })
    );

    const machine = workItemDialogMachine.provide({
      actors: {
        fetchDetail: createAsyncLogic({ run: fetchDetail }),
        decideGate: createAsyncLogic({ run: decideGate }),
        resetQuarantine: createAsyncLogic({ run: resetQuarantine }),
        resumeExternal: createAsyncLogic({ run: resumeExternal }),
        changeStatus: createAsyncLogic({ run: changeStatus }),
        approveSpec: createAsyncLogic({ run: approveSpec }),
      },
    });

    const emitted: WorkItemDialogEmittedEvent[] = [];
    const actor = createActor(machine);
    actor.on("MUTATED", (event) => emitted.push(event));
    actor.on("NOTIFY_ERROR", (event) => emitted.push(event));
    actor.start();

    return {
      actor,
      emitted,
      fetchDetail,
      decideGate,
      resetQuarantine,
      resumeExternal,
      changeStatus,
      approveSpec,
      getFetchCount: () => fetchCount,
    };
  }

  it("loads detail on OPEN and initializes maxTurnsInput and maxCostInput", async () => {
    const detail = makeWorkItemDetail({
      workItem: makeWorkItem({
        id: "wi-1",
        itemKey: "CORE-1",
        budget: { maxAttempts: 3, maxFixRounds: 2, maxAgentTurns: 10, maxCostUsd: 2.5 },
        turnsUsed: 5,
        costUsdUsed: 1.0,
      }),
    });
    const { actor, fetchDetail } = setupDialogTest({ initialDetail: detail });

    expect(actor.getSnapshot().matches("closed")).toBe(true);

    actor.send({ type: "OPEN", workItemId: "wi-1" });
    const snap = await waitFor(actor, (s) => s.matches("ready"));

    expect(fetchDetail).toHaveBeenCalledTimes(1);
    expect(fetchDetail).toHaveBeenCalledWith(
      expect.objectContaining({ input: { workItemId: "wi-1" } }),
      expect.anything()
    );
    expect(snap.context.workItemId).toBe("wi-1");
    expect(snap.context.detail).toEqual(detail);
    expect(snap.context.maxAttemptsInput).toBe("3");
    expect(snap.context.maxFixRoundsInput).toBe("2");
    expect(snap.context.maxTurnsInput).toBe("10");
    expect(snap.context.maxCostInput).toBe("2.50");
  });

  it("handles DECIDE_GATE by emitting MUTATED, clearing decisionNote, and reloading detail", async () => {
    const reloadedDetail = makeWorkItemDetail({
      workItem: makeWorkItem({ id: "wi-1", itemKey: "CORE-1", status: "in_review" }),
    });
    const { actor, emitted, decideGate, getFetchCount } = setupDialogTest({ reloadedDetail });

    actor.send({ type: "OPEN", workItemId: "wi-1" });
    await waitFor(actor, (s) => s.matches("ready"));

    actor.send({ type: "SET_DECISION_NOTE", value: "Reviewed diff" });
    actor.send({ type: "DECIDE_GATE", gateId: "gate-1", decision: "approved" });

    const snap = await waitFor(actor, (s) => s.matches("ready") && getFetchCount() === 2);
    expect(decideGate).toHaveBeenCalledWith(
      expect.objectContaining({
        input: {
          workItemId: "wi-1",
          gateId: "gate-1",
          decision: "approved",
          decisionNote: "Reviewed diff",
        },
      }),
      expect.anything()
    );
    expect(snap.context.decisionNote).toBe("");
    expect(snap.context.detail).toEqual(reloadedDetail);
    expect(emitted).toContainEqual({
      type: "MUTATED",
      message: "Approved gate on CORE-1",
    });
  });

  it("handles RESET_QUARANTINE by emitting MUTATED and reloading detail", async () => {
    const reloadedDetail = makeWorkItemDetail({
      workItem: makeWorkItem({ id: "wi-1", itemKey: "CORE-1", status: "ready" }),
    });
    const { actor, emitted, resetQuarantine, getFetchCount } = setupDialogTest({ reloadedDetail });

    actor.send({ type: "OPEN", workItemId: "wi-1" });
    await waitFor(actor, (s) => s.matches("ready"));

    actor.send({ type: "SET_MAX_TURNS", value: "80" });
    actor.send({ type: "SET_MAX_COST", value: "12.50" });
    actor.send({ type: "RESET_QUARANTINE" });

    const snap = await waitFor(actor, (s) => s.matches("ready") && getFetchCount() === 2);
    expect(resetQuarantine).toHaveBeenCalledWith(
      expect.objectContaining({
        input: {
          workItemId: "wi-1",
          budgetOverride: { maxAgentTurns: 80, maxCostUsd: 12.5 },
        },
      }),
      expect.anything()
    );
    expect(snap.context.detail).toEqual(reloadedDetail);
    expect(emitted).toContainEqual({
      type: "MUTATED",
      message: "Reset quarantine budget for CORE-1",
    });
  });

  it("populates breach-aware defaults and sends minimal or rejects invalid quarantine overrides", async () => {
    const attemptsBreachedDetail = makeWorkItemDetail({
      workItem: makeWorkItem({
        id: "wi-q",
        itemKey: "CORE-Q",
        status: "quarantined",
        budget: { maxAttempts: 3, maxFixRounds: 3, maxAgentTurns: 100, maxCostUsd: 5 },
        attemptsUsed: 3,
        fixRoundsUsed: 0,
        turnsUsed: 10,
        costUsdUsed: 1,
      }),
    });
    const reloadedDetail = makeWorkItemDetail({
      workItem: makeWorkItem({ id: "wi-q", itemKey: "CORE-Q", status: "ready" }),
    });
    const { actor, emitted, resetQuarantine, getFetchCount } = setupDialogTest({
      initialDetail: attemptsBreachedDetail,
      reloadedDetail,
    });

    actor.send({ type: "OPEN", workItemId: "wi-q" });
    const snap = await waitFor(actor, (s) => s.matches("ready"));
    expect(snap.context.maxAttemptsInput).toBe("5");
    expect(snap.context.maxFixRoundsInput).toBe("3");
    expect(snap.context.maxTurnsInput).toBe("100");
    expect(snap.context.maxCostInput).toBe("5.00");

    // Invalid override emits NOTIFY_ERROR and does not invoke resetQuarantine
    actor.send({ type: "SET_MAX_ATTEMPTS", value: "0" });
    actor.send({ type: "RESET_QUARANTINE" });
    expect(actor.getSnapshot().matches("ready")).toBe(true);
    expect(resetQuarantine).not.toHaveBeenCalled();
    expect(emitted).toContainEqual(
      expect.objectContaining({
        type: "NOTIFY_ERROR",
        title: "Invalid budget override",
      })
    );

    // Non-integer rejected
    actor.send({ type: "SET_MAX_ATTEMPTS", value: "3.5" });
    actor.send({ type: "RESET_QUARANTINE" });
    expect(resetQuarantine).not.toHaveBeenCalled();

    // Modified still-breached value rejected
    actor.send({ type: "SET_MAX_ATTEMPTS", value: "2" });
    actor.send({ type: "RESET_QUARANTINE" });
    expect(resetQuarantine).not.toHaveBeenCalled();

    // Default attempts-only override sends minimal payload without turns/cost
    actor.send({ type: "SET_MAX_ATTEMPTS", value: "5" });
    actor.send({ type: "RESET_QUARANTINE" });
    await waitFor(actor, (s) => s.matches("ready") && getFetchCount() === 2);
    expect(resetQuarantine).toHaveBeenCalledTimes(1);
    expect(resetQuarantine).toHaveBeenCalledWith(
      expect.objectContaining({
        input: {
          workItemId: "wi-q",
          budgetOverride: { maxAttempts: 5 },
        },
      }),
      expect.anything()
    );
  });

  it("sends only changed maxAttempts and maxFixRounds overrides on RESET_QUARANTINE", async () => {
    const detail = makeWorkItemDetail({
      workItem: makeWorkItem({
        id: "wi-q2",
        itemKey: "CORE-Q2",
        status: "quarantined",
        budget: { maxAttempts: 3, maxFixRounds: 3, maxAgentTurns: 100, maxCostUsd: 5 },
        attemptsUsed: 0,
        fixRoundsUsed: 0,
        turnsUsed: 0,
        costUsdUsed: 0,
      }),
    });
    const { actor, resetQuarantine, getFetchCount } = setupDialogTest({
      initialDetail: detail,
      reloadedDetail: detail,
    });

    actor.send({ type: "OPEN", workItemId: "wi-q2" });
    await waitFor(actor, (s) => s.matches("ready"));

    actor.send({ type: "SET_MAX_ATTEMPTS", value: "6" });
    actor.send({ type: "SET_MAX_FIX_ROUNDS", value: "4" });
    actor.send({ type: "RESET_QUARANTINE" });
    await waitFor(actor, (s) => s.matches("ready") && getFetchCount() === 2);

    expect(resetQuarantine).toHaveBeenCalledWith(
      expect.objectContaining({
        input: {
          workItemId: "wi-q2",
          budgetOverride: { maxAttempts: 6, maxFixRounds: 4 },
        },
      }),
      expect.anything()
    );
  });

  it("handles RESUME_EXTERNAL by emitting MUTATED and reloading detail", async () => {
    const reloadedDetail = makeWorkItemDetail({
      workItem: makeWorkItem({ id: "wi-1", itemKey: "CORE-1", status: "ready" }),
    });
    const { actor, emitted, resumeExternal, getFetchCount } = setupDialogTest({ reloadedDetail });

    actor.send({ type: "OPEN", workItemId: "wi-1" });
    await waitFor(actor, (s) => s.matches("ready"));

    actor.send({ type: "RESUME_EXTERNAL" });

    const snap = await waitFor(actor, (s) => s.matches("ready") && getFetchCount() === 2);
    expect(resumeExternal).toHaveBeenCalledWith(
      expect.objectContaining({
        input: { workItemId: "wi-1" },
      }),
      expect.anything()
    );
    expect(snap.context.detail).toEqual(reloadedDetail);
    expect(emitted).toContainEqual({
      type: "MUTATED",
      message: "Resumed CORE-1 to ready",
    });
  });

  it("handles APPROVE_SPEC by sending approve_spec and reloading detail", async () => {
    const reloadedDetail = makeWorkItemDetail({
      workItem: makeWorkItem({ id: "wi-1", itemKey: "CORE-1", status: "ready" }),
    });
    const { actor, emitted, approveSpec, changeStatus, getFetchCount } = setupDialogTest({
      reloadedDetail,
    });

    actor.send({ type: "OPEN", workItemId: "wi-1" });
    await waitFor(actor, (s) => s.matches("ready"));

    actor.send({ type: "APPROVE_SPEC" });
    const snap = await waitFor(actor, (s) => s.matches("ready") && getFetchCount() === 2);

    expect(approveSpec).toHaveBeenCalledWith(
      expect.objectContaining({ input: { workItemId: "wi-1" } }),
      expect.anything()
    );
    expect(changeStatus).not.toHaveBeenCalled();
    expect(snap.context.detail).toEqual(reloadedDetail);
    expect(emitted).toContainEqual({
      type: "MUTATED",
      message: "Approved spec on CORE-1",
    });
  });

  it("handles CHANGE_STATUS by invoking mutation, emitting MUTATED with target status label, and reloading detail", async () => {
    const reloadedDetail = makeWorkItemDetail({
      workItem: makeWorkItem({ id: "wi-1", itemKey: "CORE-1", status: "blocked" }),
    });
    const { actor, emitted, changeStatus, getFetchCount } = setupDialogTest({ reloadedDetail });

    actor.send({ type: "OPEN", workItemId: "wi-1" });
    await waitFor(actor, (s) => s.matches("ready"));

    const statesSeen: string[] = [];
    const sub = actor.subscribe((s) => {
      statesSeen.push(String(s.value));
    });

    actor.send({ type: "CHANGE_STATUS", status: "blocked", expectedStatus: "ready" });
    const snap = await waitFor(actor, (s) => s.matches("ready") && getFetchCount() === 2);
    sub.unsubscribe();

    expect(changeStatus).toHaveBeenCalledWith(
      expect.objectContaining({
        input: { workItemId: "wi-1", status: "blocked", expectedStatus: "ready" },
      }),
      expect.anything()
    );
    expect(statesSeen).toContain("updatingStatus");
    expect(statesSeen).toContain("loading");
    expect(snap.context.detail).toEqual(reloadedDetail);
    expect(emitted).toContainEqual({
      type: "MUTATED",
      message: "Moved CORE-1 to Blocked",
    });
  });

  it("handles CHANGE_STATUS errors by emitting NOTIFY_ERROR and returning to ready", async () => {
    const { actor, emitted, changeStatus, getFetchCount } = setupDialogTest({
      changeStatusImpl: async () => {
        throw new Error("Transition rejected by server");
      },
    });

    actor.send({ type: "OPEN", workItemId: "wi-1" });
    await waitFor(actor, (s) => s.matches("ready"));

    actor.send({ type: "CHANGE_STATUS", status: "canceled", expectedStatus: "ready" });
    await waitFor(actor, (s) => s.matches("updatingStatus"));
    const snap = await waitFor(actor, (s) => s.matches("ready"));

    expect(changeStatus).toHaveBeenCalledTimes(1);
    expect(getFetchCount()).toBe(1);
    expect(snap.context.error).toBe("Transition rejected by server");
    expect(emitted).toContainEqual({
      type: "NOTIFY_ERROR",
      title: "Status update failed",
      description: "Transition rejected by server",
    });
  });

  it("resets state to closed on CLOSE", async () => {
    const { actor } = setupDialogTest();

    actor.send({ type: "OPEN", workItemId: "wi-1" });
    await waitFor(actor, (s) => s.matches("ready"));

    actor.send({ type: "SET_DECISION_NOTE", value: "pending note" });
    actor.send({ type: "CLOSE" });

    const snap = actor.getSnapshot();
    expect(snap.matches("closed")).toBe(true);
    expect(snap.context.workItemId).toBeNull();
    expect(snap.context.detail).toBeNull();
    expect(snap.context.error).toBeNull();
    expect(snap.context.decisionNote).toBe("");
  });

  it("ignores MERGE_PR when ineligible and merges via POST /api/v1/work-items/:id/merge-pr when eligible", async () => {
    const eligibleMerge: WorkItemMergeEligibility = {
      eligible: true,
      reasons: [],
      pr: {
        id: "pr-1",
        repoId: "repo-1",
        provider: "github",
        owner: "acme",
        repo: "projectz",
        branchName: "feat/projz-118",
        defaultBranch: "main",
        prNumber: 42,
        prUrl: "https://github.com/acme/projectz/pull/42",
        headSha: "abcdef1234567890",
        ciStatus: "success",
        lastSyncedAt: "2026-01-01T00:00:00.000Z",
        autoMergeEnabled: false,
      },
      vcsProvider: "github",
      vcsEnabled: true,
      defaultMergeMethod: "SQUASH",
    };

    const ineligibleDetail = makeWorkItemDetail({
      workItem: makeWorkItem({ id: "wi-1", itemKey: "CORE-1", status: "in_review" }),
      mergeEligibility: { ...eligibleMerge, eligible: false, reasons: ["ci_not_success"] },
    });
    const ineligibleSetup = setupDialogTest({ initialDetail: ineligibleDetail });
    ineligibleSetup.actor.send({ type: "OPEN", workItemId: "wi-1" });
    await waitFor(ineligibleSetup.actor, (s) => s.matches("ready"));
    ineligibleSetup.actor.send({
      type: "MERGE_PR",
      prNumber: 42,
      headSha: "abcdef1234567890",
      mergeMethod: "SQUASH",
    });
    expect(ineligibleSetup.actor.getSnapshot().matches("ready")).toBe(true);

    const deferred: { resolve: (res: Response) => void } = {
      resolve: () => {
        throw new Error("fetch was not invoked");
      },
    };
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementationOnce(
      () =>
        new Promise<Response>((resolve) => {
          deferred.resolve = resolve;
        })
    );

    const eligibleDetail = makeWorkItemDetail({
      workItem: makeWorkItem({ id: "wi-1", itemKey: "CORE-1", status: "in_review" }),
      mergeEligibility: eligibleMerge,
    });
    const reloadedDetail = makeWorkItemDetail({
      workItem: makeWorkItem({ id: "wi-1", itemKey: "CORE-1", status: "done" }),
      mergeEligibility: { ...eligibleMerge, eligible: false, reasons: ["not_in_review"] },
    });

    let fetchCount = 0;
    const emitted: WorkItemDialogEmittedEvent[] = [];
    const machine = workItemDialogMachine.provide({
      actors: {
        fetchDetail: createAsyncLogic({
          run: async () => {
            fetchCount += 1;
            return fetchCount === 1 ? eligibleDetail : reloadedDetail;
          },
        }),
      },
    });
    const actor = createActor(machine);
    actor.on("MUTATED", (e) => emitted.push(e));
    actor.on("NOTIFY_ERROR", (e) => emitted.push(e));
    actor.start();

    actor.send({ type: "OPEN", workItemId: "wi-1" });
    await waitFor(actor, (s) => s.matches("ready"));

    actor.send({
      type: "MERGE_PR",
      prNumber: 42,
      headSha: "abcdef1234567890",
      mergeMethod: "SQUASH",
    });
    await waitFor(actor, (s) => s.matches("mergingPr"));

    // Duplicate MERGE_PR while busy must be ignored.
    actor.send({
      type: "MERGE_PR",
      prNumber: 42,
      headSha: "abcdef1234567890",
      mergeMethod: "SQUASH",
    });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(fetchSpy).toHaveBeenCalledWith(
      "/api/v1/work-items/wi-1/merge-pr",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({
          prNumber: 42,
          headSha: "abcdef1234567890",
          mergeMethod: "SQUASH",
        }),
      })
    );

    deferred.resolve(
      new Response(
        JSON.stringify({
          merged: true,
          prNumber: 42,
          headSha: "abcdef1234567890",
          mergeCommitSha: "deadbeef12345678",
          status: "done",
          unlockedWorkItemIds: [],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      )
    );

    await waitFor(actor, (s) => s.matches("ready") && fetchCount === 2);
    expect(emitted).toContainEqual({
      type: "MUTATED",
      message: "Merged PR #42 for CORE-1",
    });
    expect(actor.getSnapshot().context.detail?.workItem.status).toBe("done");
  });

  it("emits redacted NOTIFY_ERROR and returns to ready when MERGE_PR fails", async () => {
    const eligibleMerge: WorkItemMergeEligibility = {
      eligible: true,
      reasons: [],
      pr: {
        id: "pr-1",
        repoId: "repo-1",
        provider: "github",
        owner: "acme",
        repo: "projectz",
        branchName: "feat/projz-118",
        defaultBranch: "main",
        prNumber: 42,
        prUrl: "https://github.com/acme/projectz/pull/42",
        headSha: "abcdef1234567890",
        ciStatus: "success",
        lastSyncedAt: "2026-01-01T00:00:00.000Z",
        autoMergeEnabled: false,
      },
      vcsProvider: "github",
      vcsEnabled: true,
      defaultMergeMethod: "MERGE",
    };
    const detail = makeWorkItemDetail({
      workItem: makeWorkItem({ id: "wi-1", itemKey: "CORE-1", status: "in_review" }),
      mergeEligibility: eligibleMerge,
    });
    const emitted: WorkItemDialogEmittedEvent[] = [];
    const machine = workItemDialogMachine.provide({
      actors: {
        fetchDetail: createAsyncLogic({ run: async () => detail }),
        mergePr: createAsyncLogic({
          run: async () => {
            throw new Error("GitHub 403 Bearer ghp_supersecretvalue123 rejected");
          },
        }),
      },
    });
    const actor = createActor(machine);
    actor.on("MUTATED", (e) => emitted.push(e));
    actor.on("NOTIFY_ERROR", (e) => emitted.push(e));
    actor.start();

    actor.send({ type: "OPEN", workItemId: "wi-1" });
    await waitFor(actor, (s) => s.matches("ready"));

    actor.send({ type: "MERGE_PR", prNumber: 42, headSha: "abcdef1234567890" });
    const snap = await waitFor(actor, (s) => s.matches("ready") && s.context.error !== null);

    expect(snap.context.error).not.toContain("ghp_supersecretvalue123");
    expect(snap.context.error).toContain("[REDACTED]");
    expect(emitted).toContainEqual({
      type: "NOTIFY_ERROR",
      title: "Merge PR failed",
      description: snap.context.error ?? "",
    });
  });
});

describe("boardItems", () => {
  const sampleItems = [
    makeWorkItem({
      id: "wi-10",
      itemKey: "CORE-10",
      title: "Zebra task",
      status: "done",
      priority: 1,
      lane: "product",
      type: "feature",
      labels: ["web"],
    }),
    makeWorkItem({
      id: "wi-2",
      itemKey: "CORE-2",
      title: "Alpha bug",
      status: "in_progress",
      priority: 0,
      lane: "platform",
      type: "bug",
      activeLeaseActorId: "builder-1",
      labels: ["api"],
    }),
    makeWorkItem({
      id: "wi-3",
      itemKey: "CORE-3",
      title: "Beta chore",
      status: "ready",
      priority: 2,
      lane: null,
      type: "chore",
      labels: ["docs"],
    }),
    makeWorkItem({
      id: "wi-4",
      itemKey: "CORE-4",
      title: "Canceled experiment",
      status: "canceled",
      priority: 3,
      lane: "product",
      type: "spike",
      labels: [],
    }),
  ];

  it("filters items by search query, lane, and status", () => {
    expect(
      filterBoardItems(sampleItems, {
        query: "",
        lane: ALL_LANES_VALUE,
        statusFilter: ALL_STATUSES_VALUE,
      }).map((i) => i.itemKey)
    ).toEqual(["CORE-10", "CORE-2", "CORE-3", "CORE-4"]);

    expect(
      filterBoardItems(sampleItems, {
        query: "",
        lane: ALL_LANES_VALUE,
        statusFilter: OPEN_STATUSES_VALUE,
      }).map((i) => i.itemKey)
    ).toEqual(["CORE-2", "CORE-3"]);

    expect(
      filterBoardItems(sampleItems, {
        query: "",
        lane: "product",
        statusFilter: "done",
      }).map((i) => i.itemKey)
    ).toEqual(["CORE-10"]);

    expect(
      filterBoardItems(sampleItems, {
        query: "builder-1",
        lane: ALL_LANES_VALUE,
        statusFilter: ALL_STATUSES_VALUE,
      }).map((i) => i.itemKey)
    ).toEqual(["CORE-2"]);

    expect(
      filterBoardItems(sampleItems, {
        query: "in progress",
        lane: ALL_LANES_VALUE,
        statusFilter: ALL_STATUSES_VALUE,
      }).map((i) => i.itemKey)
    ).toEqual(["CORE-2"]);
  });

  it("sorts items across columns and toggles sort direction", () => {
    expect(sortBoardListItems(sampleItems, DEFAULT_BOARD_LIST_SORT).map((i) => i.itemKey)).toEqual([
      "CORE-3",
      "CORE-2",
      "CORE-10",
      "CORE-4",
    ]);

    expect(
      sortBoardListItems(sampleItems, { column: "itemKey", direction: "asc" }).map((i) => i.itemKey)
    ).toEqual(["CORE-2", "CORE-3", "CORE-4", "CORE-10"]);

    expect(
      sortBoardListItems(sampleItems, { column: "priority", direction: "desc" }).map(
        (i) => i.itemKey
      )
    ).toEqual(["CORE-4", "CORE-3", "CORE-10", "CORE-2"]);

    expect(
      sortBoardListItems(sampleItems, { column: "lane", direction: "asc" }).map((i) => i.itemKey)
    ).toEqual(["CORE-2", "CORE-10", "CORE-4", "CORE-3"]);

    const flipped = toggleBoardListSort(DEFAULT_BOARD_LIST_SORT, "status");
    expect(flipped).toEqual({ column: "status", direction: "desc" });
    expect(toggleBoardListSort(flipped, "priority")).toEqual({
      column: "priority",
      direction: "asc",
    });
  });

  it("builds status filter options with open and per-status counts", () => {
    const options = buildStatusFilterOptions(
      emptyStatusCounts({ ready: 2, in_progress: 1, done: 4, canceled: 1 })
    );
    expect(options[0]).toEqual({ value: ALL_STATUSES_VALUE, label: "All statuses" });
    expect(options[1]).toEqual({
      value: OPEN_STATUSES_VALUE,
      label: "Open only (3)",
    });
    expect(options.find((o) => o.value === "done")).toEqual({
      value: "done",
      label: "Done (4)",
    });
    expect(options.find((o) => o.value === "backlog")).toEqual({
      value: "backlog",
      label: "Backlog",
    });
  });
});

describe("router", () => {
  it("parses ticket and workspace routes and builds canonical URLs", () => {
    expect(parseLocation("/tickets/CORE-42", "")).toEqual({
      kind: "ticket",
      idOrKey: "CORE-42",
    });
    expect(parseLocation("/tickets/CORE%2042/", "?tab=inbox")).toEqual({
      kind: "ticket",
      idOrKey: "CORE 42",
    });
    expect(parseLocation("/tickets/%E0%A4%A", "")).toEqual({
      kind: "ticket",
      idOrKey: "%E0%A4%A",
    });
    expect(parseLocation("/", "?project=%20CORE%20&tab=dag")).toEqual({
      kind: "workspace",
      projectKey: "CORE",
      tab: "dag",
      view: null,
    });
    expect(parseLocation("/", "?project=CORE&tab=get-started")).toEqual({
      kind: "workspace",
      projectKey: "CORE",
      tab: "get-started",
      view: null,
    });
    expect(parseLocation("/", "?project=CORE&tab=settings")).toEqual({
      kind: "workspace",
      projectKey: "CORE",
      tab: "settings",
      view: null,
    });
    expect(parseLocation("/", "?project=CORE&tab=coordination")).toEqual({
      kind: "workspace",
      projectKey: "CORE",
      tab: "coordination",
      view: null,
    });
    expect(parseLocation("/", "?project=CORE&tab=board&view=list")).toEqual({
      kind: "workspace",
      projectKey: "CORE",
      tab: "board",
      view: "list",
    });
    expect(parseLocation("/", "?project=&tab=invalid&view=invalid")).toEqual({
      kind: "workspace",
      projectKey: null,
      tab: null,
      view: null,
    });

    expect(buildTicketPath("CORE 1")).toBe("/tickets/CORE%201");
    expect(buildTicketPermalink("CORE-1", "https://pm.example.com///")).toBe(
      "https://pm.example.com/tickets/CORE-1"
    );
    expect(buildTicketPermalink("CORE-1", "")).toBe("/tickets/CORE-1");
    expect(buildWorkspaceUrl({ projectKey: "CORE", tab: "inbox" })).toBe(
      "/?project=CORE&tab=inbox"
    );
    expect(buildWorkspaceUrl({ projectKey: "CORE", tab: "get-started" })).toBe(
      "/?project=CORE&tab=get-started"
    );
    expect(buildWorkspaceUrl({ projectKey: "CORE", tab: "settings" })).toBe(
      "/?project=CORE&tab=settings"
    );
    expect(buildWorkspaceUrl({ projectKey: "CORE", tab: "coordination" })).toBe(
      "/?project=CORE&tab=coordination"
    );
    expect(buildWorkspaceUrl({ projectKey: "CORE", tab: "board", view: "list" })).toBe(
      "/?project=CORE&tab=board&view=list"
    );
    expect(buildWorkspaceUrl({ projectKey: "CORE", tab: "board", view: "board" })).toBe(
      "/?project=CORE&tab=board"
    );
    expect(buildWorkspaceUrl({ projectKey: "CORE", tab: "dag", view: "list" })).toBe(
      "/?project=CORE&tab=dag"
    );
    expect(buildWorkspaceUrl({ projectKey: "  ", tab: null })).toBe("/");

    expect(
      isPlainLeftClick({
        button: 0,
        metaKey: false,
        ctrlKey: false,
        shiftKey: false,
        altKey: false,
      })
    ).toBe(true);
    expect(
      isPlainLeftClick({
        button: 0,
        metaKey: true,
        ctrlKey: false,
        shiftKey: false,
        altKey: false,
      })
    ).toBe(false);
    expect(
      isPlainLeftClick({
        button: 1,
        metaKey: false,
        ctrlKey: false,
        shiftKey: false,
        altKey: false,
      })
    ).toBe(false);
  });
});

describe("clipboard", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("uses navigator.clipboard.writeText when available", async () => {
    const writeText = vi.fn(async () => {});
    vi.stubGlobal("navigator", { clipboard: { writeText } });

    await expect(copyTextToClipboard("https://pm.example.com/tickets/CORE-1")).resolves.toBe(true);
    expect(writeText).toHaveBeenCalledWith("https://pm.example.com/tickets/CORE-1");
  });

  it("falls back to temporary off-screen textarea and execCommand when clipboard API fails", async () => {
    vi.stubGlobal("navigator", {
      clipboard: {
        writeText: vi.fn(async () => {
          throw new Error("denied");
        }),
      },
    });

    const appendChild = vi.fn();
    const remove = vi.fn();
    const select = vi.fn();
    const fakeTextarea = {
      value: "",
      style: {} as Record<string, string>,
      setAttribute: vi.fn(),
      select,
      remove,
    };
    const execCommand = vi.fn(() => true);

    vi.stubGlobal("document", {
      activeElement: null,
      body: { appendChild },
      createElement: vi.fn(() => fakeTextarea),
      execCommand,
    });

    await expect(copyTextToClipboard("CORE-1")).resolves.toBe(true);
    expect(fakeTextarea.value).toBe("CORE-1");
    expect(fakeTextarea.style.position).toBe("fixed");
    expect(fakeTextarea.style.opacity).toBe("0");
    expect(fakeTextarea.style.pointerEvents).toBe("none");
    expect(appendChild).toHaveBeenCalledWith(fakeTextarea);
    expect(select).toHaveBeenCalledTimes(1);
    expect(execCommand).toHaveBeenCalledWith("copy");
    expect(remove).toHaveBeenCalledTimes(1);
  });
});

describe("api extensions", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("keeps legacy WorkItemDetail fixtures valid and parses updateWorkItem responses", async () => {
    const project = makeProject();
    const workItem = makeWorkItem();
    const parsedLegacy = WorkItemDetailSchema.parse({
      workItem,
      project,
      checkpoints: [],
      blockers: [],
      blockedItems: [],
      pullRequests: [],
      reviewFindings: [],
      approvalGates: [],
      allowedActions: [],
      artifactUris: [],
    });

    expect(parsedLegacy.parent).toBeNull();
    expect(parsedLegacy.children).toEqual([]);
    expect(parsedLegacy.targetRepo).toBeNull();
    expect(parsedLegacy.events).toEqual([]);
    expect(parsedLegacy.roleMessages).toEqual([]);

    const updatedItem = makeWorkItem({ title: "Updated title", priority: 0 });
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      new Response(JSON.stringify({ workItem: updatedItem, permalink: "/tickets/CORE-1" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      })
    );

    const res = await updateWorkItem("CORE-1", { title: "Updated title", priority: 0 });
    expect(res).toEqual(updatedItem);
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/v1/work-items/CORE-1",
      expect.objectContaining({
        method: "PATCH",
      })
    );

    for (const kind of [...BOARD_EVENT_KINDS, "pong"] as const) {
      expect(
        BoardEventSchema.safeParse({
          kind,
          projectId: kind === "pong" ? undefined : "proj-1",
          workItemId: kind === "role_message_created" ? null : "wi-1",
          timestamp: "2026-01-01T00:00:00.000Z",
        }).success
      ).toBe(true);
    }
    expect(
      BoardEventSchema.safeParse({
        kind: "unexpected_event",
        projectId: "proj-1",
        timestamp: "2026-01-01T00:00:00.000Z",
      }).success
    ).toBe(false);

    expect(
      AuthenticatedActorSchema.safeParse({
        id: "human-1",
        displayName: "Operator",
        role: "human",
        scopes: ["bad:scope"],
        authSource: "dev_bypass",
      }).success
    ).toBe(false);

    const {
      lane: _lane,
      isBrief: _isBrief,
      externalWait: _externalWait,
      ...legacyWorkItem
    } = makeWorkItem();
    const parsedLegacyWorkItem = WorkItemRecordSchema.parse(legacyWorkItem);
    expect(parsedLegacyWorkItem.lane).toBeNull();
    expect(parsedLegacyWorkItem.isBrief).toBe(false);
    expect(parsedLegacyWorkItem.externalWait).toBeNull();

    expect(
      getTrustBoundaryMatches(["./src\\auth\\jwt.ts", "web/src/App.tsx"], ["src/auth/**"])
    ).toEqual(["src/auth/jwt.ts"]);
  });

  it("parses and calls VCS settings and repository CRUD endpoints", async () => {
    const githubVcs: ProjectVcsSettings = {
      projectId: "proj-1",
      provider: "github",
      enabled: true,
      webhookUrl: "/webhooks/projects/proj-1/github",
      config: {
        apiBaseUrl: "https://api.github.com",
        appId: "42",
        defaultInstallationId: 99,
      },
      secretsStatus: {
        hasPrivateKey: true,
        hasAccessToken: false,
        hasWebhookSecret: true,
      },
      updatedAt: "2026-01-01T00:00:00.000Z",
    };
    const providers = makeVcsProviders();
    const repo: ProjectRepositoryRecord = {
      id: "repo-1",
      projectId: "proj-1",
      provider: "github",
      owner: "acme",
      repo: "projectz",
      defaultBranch: "main",
      installationId: 99,
      autoMergeEnabled: true,
    };

    const fetchMock = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ vcs: githubVcs, providers }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        })
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ vcs: githubVcs, providers }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        })
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ repository: repo }), {
          status: 201,
          headers: { "Content-Type": "application/json" },
        })
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ repository: { ...repo, autoMergeEnabled: false } }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        })
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ deleted: true, repoId: "repo-1" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        })
      );

    const fetched = await fetchProjectVcsSettings("proj-1");
    expect(fetched.vcs).toEqual(githubVcs);
    expect(fetched.providers).toHaveLength(2);

    const updated = await updateProjectVcsSettings("proj-1", {
      provider: "github",
      enabled: true,
      config: { appId: "42", defaultInstallationId: 99 },
    });
    expect(updated.vcs.provider).toBe("github");

    const createdRepo = await createProjectRepository("proj-1", {
      provider: "github",
      owner: "acme",
      repo: "projectz",
      defaultBranch: "main",
      installationId: 99,
      autoMergeEnabled: true,
    });
    expect(createdRepo.owner).toBe("acme");

    const patchedRepo = await updateProjectRepository("proj-1", "repo-1", {
      autoMergeEnabled: false,
    });
    expect(patchedRepo.autoMergeEnabled).toBe(false);

    const deleted = await deleteProjectRepository("proj-1", "repo-1");
    expect(deleted).toEqual({ deleted: true, repoId: "repo-1" });
    expect(fetchMock).toHaveBeenCalledTimes(5);
  });

  it("parses worker client schemas and calls fetchProjectWorkers", async () => {
    const workersPayload: WorkerClientsResponse = {
      projectId: "proj-1",
      connectedCount: 1,
      idleCount: 0,
      busyCount: 1,
      drainingCount: 0,
      dispatchPaused: false,
      dispatchPausedAt: null,
      dispatchPausedBy: null,
      dispatchPausedReason: null,
      workers: [
        {
          clientId: "wrk-mac-101",
          projectId: "proj-1",
          actorId: "builder-1",
          actorDisplayName: "Builder One",
          clientName: "mac-studio",
          hostname: "mac-studio.local",
          lane: "frontend",
          runtime: "agy",
          model: null,
          effort: null,
          maxConcurrency: 2,
          role: "builder",
          reviewFocus: null,
          isAdvisory: false,
          status: "busy",
          connected: true,
          activeJobs: [
            {
              runId: "run-1",
              workItemId: "wi-1",
              itemKey: "CORE-1",
              startedAt: "2026-01-01T00:00:00.000Z",
              fencingToken: 4,
              pid: 4242,
              branch: "feat/core-1",
            },
          ],
          completedCount: 3,
          failedCount: 0,
          version: "0.1.0",
          connectedAt: "2026-01-01T00:00:00.000Z",
          lastHeartbeatAt: "2026-01-01T00:01:00.000Z",
          disconnectedAt: null,
        },
      ],
    };

    expect(WorkerClientStatusSchema.parse("draining")).toBe("draining");
    expect(WorkerAgentRuntimeSchema.parse("claude")).toBe("claude");
    expect(WorkerActiveJobSchema.parse(workersPayload.workers[0]?.activeJobs[0])).toBeDefined();
    expect(WorkerClientRecordSchema.parse(workersPayload.workers[0])).toBeDefined();
    expect(WorkerClientsResponseSchema.parse(workersPayload)).toEqual(workersPayload);

    const fetchMock = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(
        new Response(JSON.stringify(workersPayload), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        })
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ ...workersPayload, workers: [] }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        })
      );

    const withDisconnected = await fetchProjectWorkers("proj-1");
    expect(withDisconnected).toEqual(workersPayload);
    expect(fetchMock).toHaveBeenNthCalledWith(
      1,
      "/api/v1/projects/proj-1/workers?includeDisconnected=true",
      expect.objectContaining({ credentials: "same-origin" })
    );

    const activeOnly = await fetchProjectWorkers("proj-1", false);
    expect(activeOnly.workers).toEqual([]);
    expect(fetchMock).toHaveBeenNthCalledWith(
      2,
      "/api/v1/projects/proj-1/workers?includeDisconnected=false",
      expect.objectContaining({ credentials: "same-origin" })
    );
  });

  it("parses worker log schemas and serializes fetchProjectWorkerLogs query parameters", async () => {
    const entry: WorkerLogEntry = {
      id: 42,
      projectId: "proj-1",
      clientId: "wrk-1",
      clientName: "mac-studio",
      actorId: "builder-1",
      kind: "event",
      level: "info",
      stream: "daemon",
      event: "task_claimed",
      message: "Claimed CORE-1",
      workItemId: "wi-1",
      itemKey: "CORE-1",
      runId: "run-42",
      details: { attempt: 1 },
      timestamp: "2026-01-01T00:05:00.000Z",
    };
    const responsePayload = {
      projectId: "proj-1",
      entries: [entry],
      latestId: 42,
      hasMore: true,
    };

    expect(WorkerLogEntrySchema.parse(entry)).toEqual(entry);
    expect(WorkerLogsResponseSchema.parse(responsePayload)).toEqual(responsePayload);
    expect(
      WorkerLogsAppendedEventSchema.parse({
        kind: "worker_logs_appended",
        projectId: "proj-1",
        clientId: "wrk-1",
        clientName: "mac-studio",
        entries: [entry],
        timestamp: "2026-01-01T00:05:00.000Z",
      })
    ).toBeDefined();

    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      new Response(JSON.stringify(responsePayload), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      })
    );

    const res = await fetchProjectWorkerLogs("proj-1", {
      clientId: "wrk-1",
      kind: "event",
      level: "info",
      beforeId: 100,
      limit: 50,
    });
    expect(res).toEqual(responsePayload);
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/v1/projects/proj-1/worker-logs?clientId=wrk-1&kind=event&level=info&beforeId=100&limit=50",
      expect.objectContaining({ credentials: "same-origin" })
    );
  });

  it("emits WORKER_LOGS without reloading on worker_logs_appended and debounces refresh on worker_event", async () => {
    vi.useFakeTimers();

    class FakeWebSocket {
      static OPEN = 1;
      static CONNECTING = 0;
      static instances: FakeWebSocket[] = [];
      readyState = FakeWebSocket.OPEN;
      url: string;
      listeners = new Map<string, Array<(ev: { data?: unknown }) => void>>();

      constructor(url: string) {
        this.url = url;
        FakeWebSocket.instances.push(this);
      }

      addEventListener(type: string, handler: (ev: { data?: unknown }) => void) {
        const list = this.listeners.get(type) ?? [];
        list.push(handler);
        this.listeners.set(type, list);
      }

      dispatch(type: string, ev: { data?: unknown } = {}) {
        for (const handler of this.listeners.get(type) ?? []) {
          handler(ev);
        }
      }

      send() {}

      close() {
        this.readyState = 3;
        this.dispatch("close");
      }
    }

    vi.stubGlobal("WebSocket", FakeWebSocket);
    if (
      typeof window === "undefined" ||
      typeof window.setInterval !== "function" ||
      typeof window.clearInterval !== "function" ||
      !window.location?.host
    ) {
      vi.stubGlobal("window", {
        location: { protocol: "http:", host: "localhost:8787" },
        setInterval: globalThis.setInterval.bind(globalThis),
        clearInterval: globalThis.clearInterval.bind(globalThis),
      });
    }

    const proj1 = makeProject({ id: "proj-1" });
    const loadProjectData = vi.fn(
      async (): Promise<ProjectDataOutput> => makeProjectData(proj1, [makeWorkItem()])
    );

    const machine = workspaceMachine.provide({
      actors: {
        bootWorkspace: createAsyncLogic({
          run: async (): Promise<BootWorkspaceOutput> => ({
            devMode: false,
            actor: makeActorUser(),
            projects: [proj1],
          }),
        }),
        loadProjectData: createAsyncLogic({ run: loadProjectData }),
        seedDemoProject: createAsyncLogic({
          run: async (): Promise<SeedDemoOutput> => ({
            seedRes: { ok: true, seeded: false, projectId: proj1.id },
            projects: [proj1],
          }),
        }),
      },
    });

    const emittedLogs: WorkspaceMachineEmittedEvent[] = [];
    const actor = createActor(machine);
    actor.on("WORKER_LOGS", (ev) => emittedLogs.push(ev));
    actor.start();

    await vi.advanceTimersByTimeAsync(0);
    expect(loadProjectData).toHaveBeenCalledTimes(1);
    const socket = FakeWebSocket.instances[FakeWebSocket.instances.length - 1];
    expect(socket).toBeDefined();
    socket?.dispatch("open");

    const logEntry: WorkerLogEntry = {
      id: 7,
      projectId: proj1.id,
      clientId: "wrk-log-1",
      clientName: "Builder One",
      actorId: "builder-1",
      kind: "log",
      level: "info",
      stream: "stdout",
      event: "agent_output",
      message: "Running unit tests...",
      workItemId: "wi-1",
      itemKey: "CORE-1",
      runId: "run-7",
      details: null,
      timestamp: "2026-01-01T00:05:00.000Z",
    };

    socket?.dispatch("message", {
      data: JSON.stringify({
        kind: "worker_logs_appended",
        projectId: proj1.id,
        clientId: "wrk-log-1",
        clientName: "Builder One",
        entries: [logEntry],
        timestamp: "2026-01-01T00:05:00.000Z",
      }),
    });

    expect(emittedLogs).toEqual([{ type: "WORKER_LOGS", entries: [logEntry] }]);
    expect(actor.getSnapshot().matches({ workspace: { ready: "idle" } })).toBe(true);

    await vi.advanceTimersByTimeAsync(500);
    expect(loadProjectData).toHaveBeenCalledTimes(1);

    socket?.dispatch("message", {
      data: JSON.stringify({
        kind: "worker_event",
        projectId: proj1.id,
        workItemId: "wi-1",
        timestamp: "2026-01-01T00:05:01.000Z",
      }),
    });
    expect(actor.getSnapshot().matches({ workspace: { ready: "debouncingRefresh" } })).toBe(true);

    await vi.advanceTimersByTimeAsync(150);
    expect(loadProjectData).toHaveBeenCalledTimes(2);
    expect(actor.getSnapshot().matches({ workspace: { ready: "idle" } })).toBe(true);

    actor.stop();
    vi.unstubAllGlobals();
  });
});

describe("ProjectSettingsView helpers", () => {
  it("keeps buildVcsSyncKey stable across cloned settings objects and validates safe PR URLs", () => {
    const baseSettings: Extract<ProjectVcsSettings, { provider: "github" }> = {
      projectId: "proj-1",
      provider: "github",
      enabled: true,
      webhookUrl: "https://pm.example.com/webhooks/projects/proj-1/github",
      config: {
        apiBaseUrl: "https://api.github.com",
        appId: "42",
        defaultInstallationId: 99,
      },
      secretsStatus: {
        hasPrivateKey: true,
        hasAccessToken: false,
        hasWebhookSecret: false,
      },
      updatedAt: "2026-01-01T00:00:00.000Z",
    };
    const clonedSettings: ProjectVcsSettings = {
      ...baseSettings,
      config: { ...baseSettings.config },
      secretsStatus: { ...baseSettings.secretsStatus },
    };

    expect(buildVcsSyncKey("proj-1", baseSettings)).toBe(buildVcsSyncKey("proj-1", clonedSettings));
    expect(
      buildVcsSyncKey("proj-1", {
        ...baseSettings,
        config: { ...baseSettings.config, appId: "43" },
      })
    ).not.toBe(buildVcsSyncKey("proj-1", baseSettings));

    expect(isSafeHttpUrl("https://github.com/acme/projectz/pull/1")).toBe(true);
    expect(isSafeHttpUrl("http://localhost:8787/pull/1")).toBe(true);
    expect(isSafeHttpUrl("javascript:alert(1)")).toBe(false);
    expect(isSafeHttpUrl("data:text/html,<script>alert(1)</script>")).toBe(false);
    expect(isSafeHttpUrl("/relative/path")).toBe(false);
    expect(isSafeHttpUrl("https://example.com/\npath")).toBe(false);
    expect(isSafeHttpUrl("https://example.com/\rpath")).toBe(false);
    expect(isSafeHttpUrl("https://example.com/\tpath")).toBe(false);
    expect(isSafeHttpUrl("https://example.com/\0path")).toBe(false);
    expect(isSafeHttpUrl("https://example.com/\x7fpath")).toBe(false);

    expect(isSafeLinkUrl("http://localhost:8787/pull/1")).toBe(true);
    expect(isSafeLinkUrl("https://github.com/acme/projectz/pull/1")).toBe(true);
    expect(isSafeLinkUrl("/media/a.png")).toBe(true);
    expect(isSafeLinkUrl("/api/v1/artifacts/wi-1/a.json")).toBe(true);
    expect(isSafeLinkUrl("javascript:alert(1)")).toBe(false);
    expect(isSafeLinkUrl("JAVASCRIPT:alert(1)")).toBe(false);
    expect(isSafeLinkUrl("data:text/html,<script>alert(1)</script>")).toBe(false);
    expect(isSafeLinkUrl("vbscript:msgbox(1)")).toBe(false);
    expect(isSafeLinkUrl("//evil.example")).toBe(false);
    expect(isSafeLinkUrl("/\\evil")).toBe(false);
    expect(isSafeLinkUrl("")).toBe(false);
    expect(isSafeLinkUrl("   ")).toBe(false);
    expect(isSafeLinkUrl("relative/path")).toBe(false);
    expect(isSafeLinkUrl("/media/a\n.png")).toBe(false);
    expect(isSafeLinkUrl("/media/a\r.png")).toBe(false);
    expect(isSafeLinkUrl("/media/a\t.png")).toBe(false);
    expect(isSafeLinkUrl("/media/a\0.png")).toBe(false);
    expect(isSafeLinkUrl("/media/a\x7f.png")).toBe(false);
    expect(isSafeLinkUrl("https://example.com/a\nb")).toBe(false);
    expect(isSafeLinkUrl("https://example.com/a\rb")).toBe(false);
    expect(isSafeLinkUrl("https://example.com/a\tb")).toBe(false);
    expect(isSafeLinkUrl("https://example.com/a\0b")).toBe(false);
    expect(isSafeLinkUrl("https://example.com/a\x7fb")).toBe(false);

    expect(toArtifactHref("artifacts/wi-1/report.json")).toBe("/api/v1/artifacts/wi-1/report.json");
    expect(toArtifactHref("wi-1/report.json")).toBe("/api/v1/artifacts/wi-1/report.json");
    expect(toArtifactHref("///wi-1/report.json")).toBe("/api/v1/artifacts/wi-1/report.json");
    expect(toArtifactHref("artifacts//wi-1/report.json")).toBe(
      "/api/v1/artifacts/wi-1/report.json"
    );
    const encodedHref = toArtifactHref("artifacts/wi-1/report #1?.json");
    expect(encodedHref).toBe("/api/v1/artifacts/wi-1/report%20%231%3F.json");
    expect(encodedHref).not.toContain("%2F");
    expect(toArtifactHref("artifacts/100%/a b/c?d#e")).toBe(
      "/api/v1/artifacts/100%25/a%20b/c%3Fd%23e"
    );
  });
});

describe("ticketPageMachine", () => {
  it("builds one command per patch and rejects mixed metadata, status, and spec-change patches", () => {
    expect(workItemCommandFromPatch({ lane: "platform", priority: 1 })).toEqual({
      type: "update_work_item_metadata",
      lane: "platform",
      priority: 1,
    });
    expect(workItemCommandFromPatch({ status: "blocked" })).toEqual({
      type: "change_status",
      toStatus: "blocked",
    });
    expect(workItemCommandFromPatch({ specChangeReason: "Clarify scope" })).toEqual({
      type: "request_spec_changes",
      reason: "Clarify scope",
    });
    expect(() =>
      workItemCommandFromPatch({ title: "Renamed", status: "ready", specChangeReason: "Nope" })
    ).toThrow(MIXED_WORK_ITEM_PATCH_MESSAGE);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  function makePacket(): VerificationPacket {
    return {
      workItemId: "wi-1",
      itemKey: "CORE-1",
      actorId: "builder-1",
      fencingToken: 1,
      summary: "All tests pass",
      testsRun: [{ command: "npm test", passed: true }],
      filesChanged: ["web/src/router.ts"],
      createdAt: "2026-01-01T00:00:00.000Z",
    };
  }

  it("loads ticket bundle, handles packet failure gracefully, and transitions on 404 or error", async () => {
    const detail = makeWorkItemDetail({
      pullRequests: [
        {
          id: "pr-1",
          workItemId: "wi-1",
          repoId: "repo-1",
          prNumber: 7,
          prUrl: "https://github.com/acme/projectz/pull/7",
          branchName: "feat/core-1",
          headSha: "abc123",
          prState: "open",
          ciStatus: "success",
          verificationR2Key: "artifacts/wi-1/verification-1.json",
          lastSyncedAt: "2026-01-01T00:00:00.000Z",
        },
      ],
    });

    vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(
        new Response(JSON.stringify(detail), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        })
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ error: { code: "NOT_FOUND", message: "Missing packet" } }), {
          status: 404,
          headers: { "Content-Type": "application/json" },
        })
      );

    const emitted: TicketPageEmittedEvent[] = [];
    const actor = createActor(ticketPageMachine);
    actor.on("LOADED", (e) => emitted.push(e));
    actor.on("NOTIFY_ERROR", (e) => emitted.push(e));
    actor.start();

    actor.send({ type: "LOAD", idOrKey: "CORE-1" });
    const readySnap = await waitFor(actor, (s) => s.matches("ready"));

    expect(readySnap.context.detail).toEqual(detail);
    expect(readySnap.context.packetEntry).toEqual({
      key: "artifacts/wi-1/verification-1.json",
      packet: null,
      error: "Missing packet",
    });
    expect(readySnap.context.maxAttemptsInput).toBe("3");
    expect(readySnap.context.maxFixRoundsInput).toBe("2");
    expect(readySnap.context.maxTurnsInput).toBe("10");
    expect(readySnap.context.maxCostInput).toBe("2.50");
    expect(emitted).toContainEqual({ type: "LOADED", detail });

    const missingMachine = ticketPageMachine.provide({
      actors: {
        fetchTicketBundle: createAsyncLogic({
          run: async (): Promise<TicketBundleOutput> => {
            throw new ApiError(404, "NOT_FOUND", "Ticket not found");
          },
        }),
      },
    });
    const missingActor = createActor(missingMachine).start();
    missingActor.send({ type: "LOAD", idOrKey: "CORE-404" });
    const notFoundSnap = await waitFor(missingActor, (s) => s.matches("notFound"));
    expect(notFoundSnap.context.detail).toBeNull();
    expect(notFoundSnap.context.packetEntry).toBeNull();
    expect(notFoundSnap.context.error).toBe("Ticket not found");

    const errorEmitted: TicketPageEmittedEvent[] = [];
    const errorMachine = ticketPageMachine.provide({
      actors: {
        fetchTicketBundle: createAsyncLogic({
          run: async (): Promise<TicketBundleOutput> => {
            throw new ApiError(500, "SERVER_ERROR", "Database down");
          },
        }),
      },
    });
    const errorActor = createActor(errorMachine);
    errorActor.on("NOTIFY_ERROR", (e) => errorEmitted.push(e));
    errorActor.start();
    errorActor.send({ type: "LOAD", idOrKey: "CORE-1" });
    const errorSnap = await waitFor(errorActor, (s) => s.matches("error"));
    expect(errorSnap.context.error).toBe("Database down");
    expect(errorEmitted).toContainEqual({
      type: "NOTIFY_ERROR",
      title: "Failed to load work item",
      description: "Database down",
    });
  });

  it("handles SAVE_CONTENT, SAVE_METADATA, DECIDE_GATE, RESET_QUARANTINE, RESUME_EXTERNAL, LOAD switch, and REFRESH", async () => {
    const packet = makePacket();
    let fetchCount = 0;
    const detail1 = makeWorkItemDetail();
    const detail2 = makeWorkItemDetail({
      workItem: makeWorkItem({ id: "wi-2", itemKey: "CORE-2", title: "Second ticket" }),
    });

    const fetchTicketBundle = vi.fn(
      async ({ input }: { input: { idOrKey: string } }): Promise<TicketBundleOutput> => {
        fetchCount += 1;
        return {
          detail: input.idOrKey === "CORE-2" ? detail2 : detail1,
          packetEntry: { key: "artifacts/wi-1/verification-1.json", packet, error: null },
        };
      }
    );
    const updateWorkItemMock = vi.fn(
      async ({
        input,
      }: {
        input: { workItemId: string; patch: UpdateWorkItemPayload };
      }): Promise<WorkItemRecord> =>
        makeWorkItem({
          id: input.workItemId,
          itemKey: "CORE-1",
          title: input.patch.title ?? "Implement statechart verification",
        })
    );
    const decideGateMock = vi.fn(
      async ({
        input,
      }: {
        input: { gateId: string; decision: "approved" | "rejected"; decisionNote: string };
      }) => ({ decision: input.decision })
    );
    const resetQuarantineMock = vi.fn(
      async (_arg: {
        input: { workItemId: string; budgetOverride?: Partial<WorkItemBudget> };
      }): Promise<unknown> => ({ ok: true })
    );
    const resumeExternalMock = vi.fn(
      async (_arg: { input: { workItemId: string } }): Promise<unknown> => ({ ok: true })
    );

    const machine = ticketPageMachine.provide({
      actors: {
        fetchTicketBundle: createAsyncLogic({ run: fetchTicketBundle }),
        updateWorkItem: createAsyncLogic({ run: updateWorkItemMock }),
        decideGate: createAsyncLogic({ run: decideGateMock }),
        resetQuarantine: createAsyncLogic({ run: resetQuarantineMock }),
        resumeExternal: createAsyncLogic({ run: resumeExternalMock }),
      },
    });

    const emitted: TicketPageEmittedEvent[] = [];
    const actor = createActor(machine);
    actor.on("MUTATED", (e) => emitted.push(e));
    actor.on("NOTIFY_ERROR", (e) => emitted.push(e));
    actor.start();

    actor.send({ type: "LOAD", idOrKey: "CORE-1" });
    await waitFor(actor, (s) => s.matches("ready") && fetchCount === 1);

    actor.send({
      type: "SAVE_CONTENT",
      title: "New Title",
      specMarkdown: "Updated spec",
      acceptanceCriteria: ["Criterion 1"],
    });
    await waitFor(actor, (s) => s.matches("ready") && fetchCount === 2);
    expect(updateWorkItemMock).toHaveBeenCalledWith(
      expect.objectContaining({
        input: {
          workItemId: "wi-1",
          patch: {
            title: "New Title",
            specMarkdown: "Updated spec",
            acceptanceCriteria: ["Criterion 1"],
          },
        },
      }),
      expect.anything()
    );

    actor.send({ type: "SAVE_METADATA", patch: { priority: 0, lane: "frontend" } });
    await waitFor(actor, (s) => s.matches("ready") && fetchCount === 3);
    expect(updateWorkItemMock).toHaveBeenCalledWith(
      expect.objectContaining({
        input: {
          workItemId: "wi-1",
          patch: { priority: 0, lane: "frontend" },
        },
      }),
      expect.anything()
    );

    actor.send({ type: "SET_DECISION_NOTE", value: "LGTM" });
    actor.send({ type: "DECIDE_GATE", gateId: "gate-1", decision: "approved" });
    await waitFor(actor, (s) => s.matches("ready") && fetchCount === 4);
    expect(decideGateMock).toHaveBeenCalledWith(
      expect.objectContaining({
        input: {
          workItemId: "wi-1",
          gateId: "gate-1",
          decision: "approved",
          decisionNote: "LGTM",
        },
      }),
      expect.anything()
    );
    expect(actor.getSnapshot().context.decisionNote).toBe("");

    actor.send({ type: "SET_MAX_TURNS", value: "60" });
    actor.send({ type: "SET_MAX_COST", value: "10.00" });
    actor.send({ type: "RESET_QUARANTINE" });
    await waitFor(actor, (s) => s.matches("ready") && fetchCount === 5);
    expect(resetQuarantineMock).toHaveBeenCalledWith(
      expect.objectContaining({
        input: {
          workItemId: "wi-1",
          budgetOverride: { maxAgentTurns: 60, maxCostUsd: 10 },
        },
      }),
      expect.anything()
    );

    actor.send({ type: "RESUME_EXTERNAL" });
    await waitFor(actor, (s) => s.matches("ready") && fetchCount === 6);
    expect(resumeExternalMock).toHaveBeenCalledWith(
      expect.objectContaining({ input: { workItemId: "wi-1" } }),
      expect.anything()
    );

    expect(emitted.filter((e) => e.type === "MUTATED")).toHaveLength(5);

    actor.send({ type: "REFRESH", idOrKey: "CORE-1" });
    expect(actor.getSnapshot().matches("loading")).toBe(true);
    expect(actor.getSnapshot().context.detail).toEqual(detail1);
    await waitFor(actor, (s) => s.matches("ready") && fetchCount === 7);

    actor.send({ type: "LOAD", idOrKey: "CORE-2" });
    expect(actor.getSnapshot().matches("loading")).toBe(true);
    expect(actor.getSnapshot().context.detail).toBeNull();
    expect(actor.getSnapshot().context.packetEntry).toBeNull();
    const secondSnap = await waitFor(actor, (s) => s.matches("ready") && fetchCount === 8);
    expect(secondSnap.context.detail).toEqual(detail2);
  });

  it("returns to ready with error and NOTIFY_ERROR when a mutation fails, and allows LOAD retry from notFound", async () => {
    const detail = makeWorkItemDetail();
    let should404 = true;

    const machine = ticketPageMachine.provide({
      actors: {
        fetchTicketBundle: createAsyncLogic({
          run: async (): Promise<TicketBundleOutput> => {
            if (should404) {
              throw new ApiError(404, "NOT_FOUND", "Missing ticket");
            }
            return { detail, packetEntry: null };
          },
        }),
        updateWorkItem: createAsyncLogic({
          run: async (): Promise<WorkItemRecord> => {
            throw new ApiError(409, "CONFLICT", "Invalid transition");
          },
        }),
      },
    });

    const emitted: TicketPageEmittedEvent[] = [];
    const actor = createActor(machine);
    actor.on("NOTIFY_ERROR", (e) => emitted.push(e));
    actor.start();

    actor.send({ type: "LOAD", idOrKey: "CORE-1" });
    await waitFor(actor, (s) => s.matches("notFound"));

    should404 = false;
    actor.send({ type: "LOAD", idOrKey: "CORE-1" });
    await waitFor(actor, (s) => s.matches("ready"));

    actor.send({ type: "SAVE_METADATA", patch: { status: "done" } });
    const readyAfterErr = await waitFor(
      actor,
      (s) => s.matches("ready") && s.context.error === "Invalid transition"
    );
    expect(readyAfterErr.context.detail).toEqual(detail);
    expect(emitted).toContainEqual({
      type: "NOTIFY_ERROR",
      title: "Update failed",
      description: "Invalid transition",
    });
  });

  it("populates breach-aware defaults and sends minimal or rejects invalid quarantine overrides", async () => {
    const attemptsBreachedDetail = makeWorkItemDetail({
      workItem: makeWorkItem({
        id: "wi-q",
        itemKey: "CORE-Q",
        status: "quarantined",
        budget: { maxAttempts: 3, maxFixRounds: 3, maxAgentTurns: 100, maxCostUsd: 5 },
        attemptsUsed: 3,
        fixRoundsUsed: 0,
        turnsUsed: 10,
        costUsdUsed: 1,
      }),
    });
    const reloadedDetail = makeWorkItemDetail({
      workItem: makeWorkItem({ id: "wi-q", itemKey: "CORE-Q", status: "ready" }),
    });
    let fetchCount = 0;
    const fetchTicketBundle = vi.fn(async (): Promise<TicketBundleOutput> => {
      fetchCount += 1;
      return {
        detail: fetchCount === 1 ? attemptsBreachedDetail : reloadedDetail,
        packetEntry: null,
      };
    });
    const resetQuarantineMock = vi.fn(
      async (_arg: {
        input: { workItemId: string; budgetOverride?: Partial<WorkItemBudget> };
      }): Promise<unknown> => ({ ok: true })
    );

    const machine = ticketPageMachine.provide({
      actors: {
        fetchTicketBundle: createAsyncLogic({ run: fetchTicketBundle }),
        resetQuarantine: createAsyncLogic({ run: resetQuarantineMock }),
      },
    });

    const emitted: TicketPageEmittedEvent[] = [];
    const actor = createActor(machine);
    actor.on("NOTIFY_ERROR", (e) => emitted.push(e));
    actor.start();

    actor.send({ type: "LOAD", idOrKey: "CORE-Q" });
    const snap = await waitFor(actor, (s) => s.matches("ready"));
    expect(snap.context.maxAttemptsInput).toBe("5");
    expect(snap.context.maxFixRoundsInput).toBe("3");
    expect(snap.context.maxTurnsInput).toBe("100");
    expect(snap.context.maxCostInput).toBe("5.00");

    actor.send({ type: "SET_MAX_ATTEMPTS", value: "0" });
    actor.send({ type: "RESET_QUARANTINE" });
    expect(actor.getSnapshot().matches("ready")).toBe(true);
    expect(resetQuarantineMock).not.toHaveBeenCalled();
    expect(emitted).toContainEqual(
      expect.objectContaining({
        type: "NOTIFY_ERROR",
        title: "Invalid budget override",
      })
    );

    actor.send({ type: "SET_MAX_ATTEMPTS", value: "3.5" });
    actor.send({ type: "RESET_QUARANTINE" });
    expect(resetQuarantineMock).not.toHaveBeenCalled();

    actor.send({ type: "SET_MAX_ATTEMPTS", value: "2" });
    actor.send({ type: "RESET_QUARANTINE" });
    expect(resetQuarantineMock).not.toHaveBeenCalled();

    actor.send({ type: "SET_MAX_ATTEMPTS", value: "5" });
    actor.send({ type: "RESET_QUARANTINE" });
    await waitFor(actor, (s) => s.matches("ready") && fetchCount === 2);
    expect(resetQuarantineMock).toHaveBeenCalledTimes(1);
    expect(resetQuarantineMock).toHaveBeenCalledWith(
      expect.objectContaining({
        input: {
          workItemId: "wi-q",
          budgetOverride: { maxAttempts: 5 },
        },
      }),
      expect.anything()
    );
  });

  it("sends only changed maxAttempts and maxFixRounds overrides on RESET_QUARANTINE", async () => {
    const detail = makeWorkItemDetail({
      workItem: makeWorkItem({
        id: "wi-q2",
        itemKey: "CORE-Q2",
        status: "quarantined",
        budget: { maxAttempts: 3, maxFixRounds: 3, maxAgentTurns: 100, maxCostUsd: 5 },
        attemptsUsed: 0,
        fixRoundsUsed: 0,
        turnsUsed: 0,
        costUsdUsed: 0,
      }),
    });
    let fetchCount = 0;
    const resetQuarantineMock = vi.fn(
      async (_arg: {
        input: { workItemId: string; budgetOverride?: Partial<WorkItemBudget> };
      }): Promise<unknown> => ({ ok: true })
    );
    const machine = ticketPageMachine.provide({
      actors: {
        fetchTicketBundle: createAsyncLogic({
          run: async (): Promise<TicketBundleOutput> => {
            fetchCount += 1;
            return { detail, packetEntry: null };
          },
        }),
        resetQuarantine: createAsyncLogic({ run: resetQuarantineMock }),
      },
    });
    const actor = createActor(machine).start();
    actor.send({ type: "LOAD", idOrKey: "CORE-Q2" });
    await waitFor(actor, (s) => s.matches("ready"));

    actor.send({ type: "SET_MAX_ATTEMPTS", value: "6" });
    actor.send({ type: "SET_MAX_FIX_ROUNDS", value: "4" });
    actor.send({ type: "RESET_QUARANTINE" });
    await waitFor(actor, (s) => s.matches("ready") && fetchCount === 2);

    expect(resetQuarantineMock).toHaveBeenCalledWith(
      expect.objectContaining({
        input: {
          workItemId: "wi-q2",
          budgetOverride: { maxAttempts: 6, maxFixRounds: 4 },
        },
      }),
      expect.anything()
    );
  });

  it("ignores MERGE_PR when ineligible, guards duplicate submit, posts payload, reloads on success, and redacts error on failure", async () => {
    const eligibleMerge: WorkItemMergeEligibility = {
      eligible: true,
      reasons: [],
      pr: {
        id: "pr-1",
        repoId: "repo-1",
        provider: "github",
        owner: "acme",
        repo: "projectz",
        branchName: "feat/projz-118",
        defaultBranch: "main",
        prNumber: 17,
        prUrl: "https://github.com/acme/projectz/pull/17",
        headSha: "1234567890abcdef",
        ciStatus: "success",
        lastSyncedAt: "2026-01-01T00:00:00.000Z",
        autoMergeEnabled: false,
      },
      vcsProvider: "github",
      vcsEnabled: true,
      defaultMergeMethod: "REBASE",
    };

    const ineligibleDetail = makeWorkItemDetail({
      workItem: makeWorkItem({ id: "wi-m1", itemKey: "CORE-M1", status: "in_review" }),
      mergeEligibility: { ...eligibleMerge, eligible: false, pr: null, reasons: ["no_open_pr"] },
    });
    const ineligibleMachine = ticketPageMachine.provide({
      actors: {
        fetchTicketBundle: createAsyncLogic({
          run: async (): Promise<TicketBundleOutput> => ({
            detail: ineligibleDetail,
            packetEntry: null,
          }),
        }),
      },
    });
    const ineligibleActor = createActor(ineligibleMachine).start();
    ineligibleActor.send({ type: "LOAD", idOrKey: "CORE-M1" });
    await waitFor(ineligibleActor, (s) => s.matches("ready"));
    ineligibleActor.send({
      type: "MERGE_PR",
      prNumber: 17,
      headSha: "1234567890abcdef",
      mergeMethod: "REBASE",
    });
    expect(ineligibleActor.getSnapshot().matches("ready")).toBe(true);

    const deferred: { resolve: (res: Response) => void } = {
      resolve: () => {
        throw new Error("fetch was not invoked");
      },
    };
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementationOnce(
      () =>
        new Promise<Response>((resolve) => {
          deferred.resolve = resolve;
        })
    );

    const eligibleDetail = makeWorkItemDetail({
      workItem: makeWorkItem({ id: "wi-m1", itemKey: "CORE-M1", status: "in_review" }),
      mergeEligibility: eligibleMerge,
    });
    const reloadedDetail = makeWorkItemDetail({
      workItem: makeWorkItem({ id: "wi-m1", itemKey: "CORE-M1", status: "done" }),
      mergeEligibility: { ...eligibleMerge, eligible: false, reasons: ["not_in_review"] },
    });

    let fetchCount = 0;
    const emitted: TicketPageEmittedEvent[] = [];
    const machine = ticketPageMachine.provide({
      actors: {
        fetchTicketBundle: createAsyncLogic({
          run: async (): Promise<TicketBundleOutput> => {
            fetchCount += 1;
            return {
              detail: fetchCount === 1 ? eligibleDetail : reloadedDetail,
              packetEntry: null,
            };
          },
        }),
      },
    });
    const actor = createActor(machine);
    actor.on("MUTATED", (e) => emitted.push(e));
    actor.on("NOTIFY_ERROR", (e) => emitted.push(e));
    actor.start();

    actor.send({ type: "LOAD", idOrKey: "CORE-M1" });
    await waitFor(actor, (s) => s.matches("ready"));

    actor.send({
      type: "MERGE_PR",
      prNumber: 17,
      headSha: "1234567890abcdef",
      mergeMethod: "REBASE",
    });
    await waitFor(actor, (s) => s.matches("mergingPr"));

    actor.send({
      type: "MERGE_PR",
      prNumber: 17,
      headSha: "1234567890abcdef",
      mergeMethod: "REBASE",
    });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(fetchSpy).toHaveBeenCalledWith(
      "/api/v1/work-items/wi-m1/merge-pr",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({
          prNumber: 17,
          headSha: "1234567890abcdef",
          mergeMethod: "REBASE",
        }),
      })
    );

    deferred.resolve(
      new Response(
        JSON.stringify({
          merged: true,
          prNumber: 17,
          headSha: "1234567890abcdef",
          mergeCommitSha: "feedface12345678",
          status: "done",
          unlockedWorkItemIds: [],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      )
    );
    await waitFor(actor, (s) => s.matches("ready") && fetchCount === 2);
    expect(emitted).toContainEqual({
      type: "MUTATED",
      message: "Merged PR #17 for CORE-M1",
    });

    const failingEmitted: TicketPageEmittedEvent[] = [];
    const failingMachine = ticketPageMachine.provide({
      actors: {
        fetchTicketBundle: createAsyncLogic({
          run: async (): Promise<TicketBundleOutput> => ({
            detail: eligibleDetail,
            packetEntry: null,
          }),
        }),
        mergePr: createAsyncLogic({
          run: async () => {
            throw new Error("PRIVATE-TOKEN: glpat-secret999 merge conflict");
          },
        }),
      },
    });
    const failingActor = createActor(failingMachine);
    failingActor.on("NOTIFY_ERROR", (e) => failingEmitted.push(e));
    failingActor.start();
    failingActor.send({ type: "LOAD", idOrKey: "CORE-M1" });
    await waitFor(failingActor, (s) => s.matches("ready"));
    failingActor.send({
      type: "MERGE_PR",
      prNumber: 17,
      headSha: "1234567890abcdef",
      mergeMethod: "REBASE",
    });
    const failSnap = await waitFor(
      failingActor,
      (s) => s.matches("ready") && s.context.error !== null
    );
    expect(failSnap.context.error).not.toContain("glpat-secret999");
    expect(failSnap.context.error).toContain("[REDACTED]");
    expect(failingEmitted).toContainEqual({
      type: "NOTIFY_ERROR",
      title: "Merge PR failed",
      description: failSnap.context.error ?? "",
    });
  });
});

describe("BoardView drag-and-drop transition rules", () => {
  const fixedNowMs = Date.parse("2026-01-01T12:00:00.000Z");
  const unexpiredLeaseIso = "2026-01-01T12:15:00.000Z";
  const expiredLeaseIso = "2026-01-01T11:45:00.000Z";
  const trustBoundaryGlobs = ["src/auth/**"];

  it("derives allowed non-self UPDATE_STATUS targets and drag eligibility from the state machine", () => {
    const cases: Array<{
      status: WorkItemStatus;
      leaseExpiresAt?: string | null;
      activeLeaseActorId?: string | null;
      expectedTargets: WorkItemStatus[];
      expectedDraggable: boolean;
    }> = [
      {
        status: "backlog",
        expectedTargets: ["specifying", "ready", "blocked", "canceled"],
        expectedDraggable: true,
      },
      {
        status: "blocked",
        expectedTargets: ["ready", "backlog", "canceled"],
        expectedDraggable: true,
      },
      {
        status: "ready",
        expectedTargets: ["blocked", "quarantined", "backlog", "leased", "canceled"],
        expectedDraggable: true,
      },
      {
        status: "changes_requested",
        expectedTargets: ["ready", "blocked", "quarantined", "canceled"],
        expectedDraggable: true,
      },
      {
        status: "awaiting_external",
        expectedTargets: ["ready", "leased", "in_review", "blocked", "quarantined", "canceled"],
        expectedDraggable: true,
      },
      {
        status: "in_review",
        expectedTargets: [
          "done",
          "changes_requested",
          "awaiting_human_approval",
          "quarantined",
          "canceled",
        ],
        expectedDraggable: true,
      },
      {
        status: "awaiting_human_approval",
        expectedTargets: [
          "in_review",
          "changes_requested",
          "ready",
          "done",
          "quarantined",
          "canceled",
        ],
        expectedDraggable: true,
      },
      {
        status: "quarantined",
        expectedTargets: ["ready", "backlog", "canceled"],
        expectedDraggable: true,
      },
      {
        status: "leased",
        activeLeaseActorId: "builder-alpha",
        leaseExpiresAt: unexpiredLeaseIso,
        expectedTargets: [],
        expectedDraggable: false,
      },
      {
        status: "leased",
        activeLeaseActorId: "builder-alpha",
        leaseExpiresAt: expiredLeaseIso,
        expectedTargets: [
          "in_progress",
          "awaiting_external",
          "in_review",
          "awaiting_human_approval",
          "blocked",
          "ready",
          "quarantined",
          "canceled",
        ],
        expectedDraggable: true,
      },
      {
        status: "in_progress",
        activeLeaseActorId: "builder-alpha",
        leaseExpiresAt: unexpiredLeaseIso,
        expectedTargets: [],
        expectedDraggable: false,
      },
      {
        status: "in_progress",
        activeLeaseActorId: "builder-alpha",
        leaseExpiresAt: expiredLeaseIso,
        expectedTargets: [
          "awaiting_external",
          "in_review",
          "awaiting_human_approval",
          "blocked",
          "ready",
          "quarantined",
          "canceled",
        ],
        expectedDraggable: true,
      },
      {
        status: "done",
        expectedTargets: [],
        expectedDraggable: false,
      },
      {
        status: "canceled",
        expectedTargets: [],
        expectedDraggable: false,
      },
    ];

    for (const testCase of cases) {
      const item = makeWorkItem({
        status: testCase.status,
        activeLeaseActorId: testCase.activeLeaseActorId ?? null,
        leaseExpiresAt: testCase.leaseExpiresAt ?? null,
      });
      const targets = getCardAllowedTargets(item, trustBoundaryGlobs, fixedNowMs);
      expect(new Set(targets)).toEqual(new Set(testCase.expectedTargets));
      expect(targets).not.toContain(testCase.status);
      expect(canDragWorkItem(item, true, trustBoundaryGlobs, fixedNowMs)).toBe(
        testCase.expectedDraggable
      );
      expect(canDragWorkItem(item, false, trustBoundaryGlobs, fixedNowMs)).toBe(false);
    }
  });

  it("maps column drop targets cleanly without losing or duplicating allowed transitions", () => {
    for (const status of ALL_WORK_ITEM_STATUSES) {
      const item = makeWorkItem({
        status,
        activeLeaseActorId:
          status === "leased" || status === "in_progress" ? "builder-alpha" : null,
        leaseExpiresAt: status === "leased" || status === "in_progress" ? expiredLeaseIso : null,
      });
      const allowed = getCardAllowedTargets(item, trustBoundaryGlobs, fixedNowMs);
      const columnTargets = KANBAN_COLUMNS.flatMap((col) => getColumnDropTargets(col, allowed));
      expect(columnTargets).toHaveLength(allowed.length);
      expect(new Set(columnTargets)).toEqual(new Set(allowed));
    }

    expect(KANBAN_COLUMNS.find((column) => column.id === "approval")?.statuses).toEqual([
      "awaiting_human_approval",
      "awaiting_spec_approval",
    ]);
    expect(KANBAN_COLUMNS.map((column) => column.id)).toEqual([
      "backlog-blocked",
      "approval",
      "specifying",
      "ready",
      "active",
      "review",
      "terminal",
    ]);
    expect(KANBAN_COLUMNS[1]?.id).toBe("approval");

    const colById = new Map(KANBAN_COLUMNS.map((col) => [col.id, col]));
    const requireColumn = (id: string) => {
      const col = colById.get(id);
      if (!col) {
        throw new Error(`Missing column ${id}`);
      }
      return col;
    };

    const readyTargets = getCardAllowedTargets(
      makeWorkItem({ status: "ready" }),
      trustBoundaryGlobs,
      fixedNowMs
    );
    expect(getColumnDropTargets(requireColumn("backlog-blocked"), readyTargets)).toEqual([
      "backlog",
      "blocked",
    ]);
    expect(
      resolveColumnDropMode(
        true,
        getColumnDropTargets(requireColumn("backlog-blocked"), readyTargets)
      )
    ).toBe("multi");
    expect(getColumnDropTargets(requireColumn("review"), readyTargets)).toEqual([]);
    expect(
      resolveColumnDropMode(true, getColumnDropTargets(requireColumn("review"), readyTargets))
    ).toBe("invalid");

    const inReviewTargets = getCardAllowedTargets(
      makeWorkItem({ status: "in_review" }),
      trustBoundaryGlobs,
      fixedNowMs
    );
    expect(getColumnDropTargets(requireColumn("terminal"), inReviewTargets)).toEqual([
      "quarantined",
      "done",
      "canceled",
    ]);

    const backlogTargets = getCardAllowedTargets(
      makeWorkItem({ status: "backlog" }),
      trustBoundaryGlobs,
      fixedNowMs
    );
    expect(getColumnDropTargets(requireColumn("backlog-blocked"), backlogTargets)).toEqual([
      "blocked",
    ]);
    expect(
      resolveColumnDropMode(
        true,
        getColumnDropTargets(requireColumn("backlog-blocked"), backlogTargets)
      )
    ).toBe("single");
    expect(resolveColumnDropMode(false, ["blocked"])).toBe("idle");

    const changesRequestedTargets = getCardAllowedTargets(
      makeWorkItem({ status: "changes_requested" }),
      trustBoundaryGlobs,
      fixedNowMs
    );
    expect(getColumnDropTargets(requireColumn("ready"), changesRequestedTargets)).toEqual([
      "ready",
    ]);

    const quarantinedTargets = getCardAllowedTargets(
      makeWorkItem({ status: "quarantined" }),
      trustBoundaryGlobs,
      fixedNowMs
    );
    expect(getColumnDropTargets(requireColumn("terminal"), quarantinedTargets)).toEqual([
      "canceled",
    ]);

    expect(isTerminalWorkItemStatus("done")).toBe(true);
    expect(isTerminalWorkItemStatus("canceled")).toBe(true);
    expect(isTerminalWorkItemStatus("ready")).toBe(false);
    expect(isTerminalWorkItemStatus("quarantined")).toBe(false);
  });

  it("computes draggable card eligibility according to transition rules and tasks:write permission", () => {
    const now = Date.now();
    const futureLeaseIso = new Date(now + 15 * 60_000).toISOString();
    expect(canDragWorkItem(makeWorkItem({ status: "ready" }), true, [], now)).toBe(true);
    expect(canDragWorkItem(makeWorkItem({ status: "ready" }), false, [], now)).toBe(false);
    expect(
      canDragWorkItem(
        makeWorkItem({ status: "leased", leaseExpiresAt: futureLeaseIso }),
        true,
        [],
        now
      )
    ).toBe(false);
    expect(canDragWorkItem(makeWorkItem({ status: "done" }), true, [], now)).toBe(false);
  });
});

describe("Admin Role Token Management UI, routing, and API helpers", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("parses /admin, /admin/tokens, and ?tab=admin routes as global admin routes", () => {
    expect(parseLocation("/admin", "")).toEqual({
      kind: "admin",
    });
    expect(parseLocation("/admin/tokens/", "?project=CORE")).toEqual({
      kind: "admin",
    });
    expect(parseLocation("/", "?project=CORE&tab=admin")).toEqual({
      kind: "admin",
    });
    expect(buildAdminPath()).toBe("/admin");
  });

  it("validates create and update actor token payloads", () => {
    const emptyErr = validateAndBuildCreateActorPayload({
      id: "bad/id",
      displayName: "   ",
      role: "builder_agent",
      scopes: [],
    });
    expect(emptyErr.payload).toBeNull();
    expect(emptyErr.fieldErrors.displayName).toBeDefined();
    expect(emptyErr.fieldErrors.id).toContain("'/'");
    expect(emptyErr.fieldErrors.scopes).toBeDefined();

    const validCreate = validateAndBuildCreateActorPayload({
      id: "core-reviewer",
      displayName: "Core Reviewer",
      role: "reviewer_agent",
      scopes: ["projects:read", "tasks:read", "reviews:write"],
    });
    expect(validCreate.fieldErrors).toEqual({});
    expect(validCreate.payload).toEqual({
      id: "core-reviewer",
      displayName: "Core Reviewer",
      role: "reviewer_agent",
      scopes: ["projects:read", "tasks:read", "reviews:write"],
    });

    const invalidUpdate = validateAndBuildUpdateActorPayload({
      displayName: "",
      role: "system",
      scopes: [],
      isActive: true,
    });
    expect(invalidUpdate.payload).toBeNull();
    expect(invalidUpdate.fieldErrors.displayName).toBeDefined();
    expect(invalidUpdate.fieldErrors.scopes).toBeDefined();

    const validUpdate = validateAndBuildUpdateActorPayload({
      displayName: "System Sync",
      role: "system",
      scopes: ["projects:read", "tasks:read"],
      isActive: false,
    });
    expect(validUpdate.payload).toEqual({
      displayName: "System Sync",
      role: "system",
      scopes: ["projects:read", "tasks:read"],
      isActive: false,
    });
  });

  it("calls actor token REST endpoints with URL-encoded actor IDs", async () => {
    const sampleActor: ActorRecord = {
      id: "alice@example.com",
      displayName: "Alice Reviewer",
      role: "reviewer_agent",
      scopes: ["projects:read", "tasks:read", "reviews:write"],
      isActive: true,
      hasToken: true,
      tokenPrefix: "apm_abc1",
      tokenRotatedAt: "2026-01-01T00:00:00.000Z",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    };

    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ actors: [sampleActor] }), { status: 200 })
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ actor: sampleActor, token: "apm_secret_1" }), {
          status: 201,
        })
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ actor: { ...sampleActor, isActive: false } }), {
          status: 200,
        })
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ actor: sampleActor, token: "apm_secret_2" }), {
          status: 200,
        })
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            actor: { ...sampleActor, hasToken: false, tokenPrefix: null, tokenRotatedAt: null },
          }),
          { status: 200 }
        )
      );
    vi.stubGlobal("fetch", fetchMock);

    const list = await fetchActors("reviewer_agent");
    expect(list).toEqual([sampleActor]);
    expect(fetchMock).toHaveBeenNthCalledWith(
      1,
      "/api/v1/actors?role=reviewer_agent",
      expect.objectContaining({ credentials: "same-origin" })
    );

    const created = await createActorToken({
      id: "alice@example.com",
      displayName: "Alice Reviewer",
      role: "reviewer_agent",
      scopes: ["projects:read", "tasks:read", "reviews:write"],
    });
    expect(created.token).toBe("apm_secret_1");

    const updated = await updateActorRecord("alice@example.com", { isActive: false });
    expect(updated.isActive).toBe(false);
    expect(fetchMock).toHaveBeenNthCalledWith(
      3,
      "/api/v1/actors/alice%40example.com",
      expect.objectContaining({ method: "PATCH" })
    );

    const rotated = await rotateActorToken("alice@example.com");
    expect(rotated.token).toBe("apm_secret_2");
    expect(fetchMock).toHaveBeenNthCalledWith(
      4,
      "/api/v1/actors/alice%40example.com/rotate-token",
      expect.objectContaining({ method: "POST" })
    );

    const revoked = await revokeActorToken("alice@example.com");
    expect(revoked.hasToken).toBe(false);
    expect(fetchMock).toHaveBeenNthCalledWith(
      5,
      "/api/v1/actors/alice%40example.com/revoke-token",
      expect.objectContaining({ method: "POST" })
    );
  });
});

describe("onboardingProgress", () => {
  it("computes 0/5 through 5/5 progress and worker breakdown from workspace state", () => {
    const project = makeProject();
    const repo: ProjectRepositoryRecord = {
      id: "repo-1",
      projectId: project.id,
      provider: "github",
      owner: "acme",
      repo: "projectz",
      defaultBranch: "main",
      installationId: 1,
      autoMergeEnabled: false,
    };
    const disabledVcs: ProjectVcsSettings = {
      projectId: project.id,
      provider: "github",
      enabled: false,
      webhookUrl: "/webhooks/projects/proj-1/github",
      config: {
        apiBaseUrl: "https://api.github.com",
        appId: null,
        defaultInstallationId: null,
      },
      secretsStatus: {
        hasWebhookSecret: false,
        hasPrivateKey: false,
        hasAccessToken: false,
      },
      updatedAt: null,
    };
    const noneVcs: ProjectVcsSettings = {
      projectId: project.id,
      provider: "none",
      enabled: false,
      webhookUrl: null,
      config: {},
      secretsStatus: {},
      updatedAt: null,
    };
    const enabledVcs: ProjectVcsSettings = {
      ...disabledVcs,
      enabled: true,
    };
    const baseWorker = {
      projectId: project.id,
      clientName: "worker",
      hostname: "host-a",
      lane: null,
      runtime: "agy" as const,
      model: null,
      effort: null,
      maxConcurrency: 1,
      activeJobs: [],
      completedCount: 0,
      failedCount: 0,
      version: "0.1.0",
      connectedAt: "2026-01-01T00:00:00.000Z",
      lastHeartbeatAt: "2026-01-01T00:00:00.000Z",
      disconnectedAt: null,
    };
    const workers: WorkerClientsResponse = {
      projectId: project.id,
      connectedCount: 3,
      idleCount: 2,
      busyCount: 1,
      drainingCount: 0,
      dispatchPaused: false,
      dispatchPausedAt: null,
      dispatchPausedBy: null,
      dispatchPausedReason: null,
      workers: [
        {
          ...baseWorker,
          clientId: "b-1",
          actorId: "builder-1",
          actorDisplayName: "Builder 1",
          role: "builder",
          reviewFocus: null,
          isAdvisory: false,
          status: "idle",
          connected: true,
        },
        {
          ...baseWorker,
          clientId: "b-2",
          actorId: "builder-2",
          actorDisplayName: "Builder 2",
          role: "builder",
          reviewFocus: null,
          isAdvisory: false,
          hostname: "host-b",
          runtime: "claude",
          model: null,
          effort: null,
          status: "busy",
          connected: true,
        },
        {
          ...baseWorker,
          clientId: "r-1",
          actorId: "reviewer-1",
          actorDisplayName: "Reviewer 1",
          role: "reviewer",
          reviewFocus: "code",
          isAdvisory: false,
          hostname: "host-c",
          runtime: "codex",
          model: null,
          effort: null,
          status: "idle",
          connected: true,
        },
        {
          ...baseWorker,
          clientId: "r-offline",
          actorId: "reviewer-2",
          actorDisplayName: "Reviewer 2",
          role: "reviewer",
          reviewFocus: "security",
          isAdvisory: false,
          hostname: "host-d",
          status: "disconnected",
          connected: false,
          disconnectedAt: "2026-01-01T00:01:00.000Z",
        },
      ],
    };

    const zero = computeOnboardingProgress({
      project: null,
      repositories: [],
      vcsSettings: null,
      workerClients: null,
      board: null,
    });
    expect(zero.completedCount).toBe(0);
    expect(zero.badgeLabel).toBe("0/5");
    expect(zero.isComplete).toBe(false);

    const one = computeOnboardingProgress({
      project,
      repositories: [],
      vcsSettings: disabledVcs,
      workerClients: null,
      board: null,
    });
    expect(one.completedCount).toBe(1);
    expect(one.steps.map((s) => s.completed)).toEqual([true, false, false, false, false]);

    const two = computeOnboardingProgress({
      project,
      repositories: [repo],
      vcsSettings: noneVcs,
      workerClients: null,
      board: null,
    });
    expect(two.completedCount).toBe(2);
    expect(two.badgeLabel).toBe("2/5");

    const three = computeOnboardingProgress({
      project,
      repositories: [repo],
      vcsSettings: enabledVcs,
      workerClients: null,
      board: null,
    });
    expect(three.completedCount).toBe(3);

    const four = computeOnboardingProgress({
      project,
      repositories: [repo],
      vcsSettings: enabledVcs,
      workerClients: workers,
      board: {
        project,
        items: [],
        countsByStatus: emptyStatusCounts(),
        verdictsByWorkItemId: {},
        usageByWorkItemId: {},
      },
    });
    expect(four.completedCount).toBe(4);
    expect(four.steps.find((step) => step.id === "agent-connected")?.completed).toBe(true);
    expect(four.workerStats.connectedCount).toBeGreaterThan(0);
    expect(four.workerStats.connectedTriage).toBe(0);
    expect(three.steps.find((step) => step.id === "agent-connected")?.completed).toBe(false);
    expect(three.workerStats.connectedCount).toBe(0);
    expect(four.workerStats).toEqual({
      connectedCount: 3,
      connectedBuilders: 2,
      connectedReviewers: 1,
      connectedTriage: 0,
      idleCount: 2,
      busyCount: 1,
      drainingCount: 0,
    });

    const mixedWorkers: WorkerClientsResponse = {
      projectId: project.id,
      connectedCount: 3,
      idleCount: 2,
      busyCount: 1,
      drainingCount: 0,
      dispatchPaused: false,
      dispatchPausedAt: null,
      dispatchPausedBy: null,
      dispatchPausedReason: null,
      workers: [
        {
          ...baseWorker,
          clientId: "b-1",
          actorId: "builder-1",
          actorDisplayName: "Builder 1",
          role: "builder",
          reviewFocus: null,
          isAdvisory: false,
          status: "idle",
          connected: true,
        },
        {
          ...baseWorker,
          clientId: "r-1",
          actorId: "reviewer-1",
          actorDisplayName: "Reviewer 1",
          role: "reviewer",
          reviewFocus: "code",
          isAdvisory: false,
          hostname: "host-c",
          runtime: "codex",
          model: null,
          effort: null,
          status: "idle",
          connected: true,
        },
        {
          ...baseWorker,
          clientId: "triage-1",
          actorId: "triage-1",
          actorDisplayName: "Triage Agent 1",
          role: "triage",
          reviewFocus: null,
          isAdvisory: false,
          hostname: "host-triage",
          runtime: "codex",
          model: null,
          effort: null,
          status: "busy",
          connected: true,
        },
        {
          ...baseWorker,
          clientId: "triage-offline",
          actorId: "triage-2",
          actorDisplayName: "Triage Agent 2",
          role: "triage",
          reviewFocus: null,
          isAdvisory: false,
          hostname: "host-triage-2",
          status: "disconnected",
          connected: false,
          disconnectedAt: "2026-01-01T00:01:00.000Z",
        },
      ],
    };
    const mixed = computeOnboardingProgress({
      project,
      repositories: [repo],
      vcsSettings: enabledVcs,
      workerClients: mixedWorkers,
      board: {
        project,
        items: [],
        countsByStatus: emptyStatusCounts(),
        verdictsByWorkItemId: {},
        usageByWorkItemId: {},
      },
    });
    expect(mixed.workerStats).toEqual({
      connectedCount: 3,
      connectedBuilders: 1,
      connectedReviewers: 1,
      connectedTriage: 1,
      idleCount: 2,
      busyCount: 1,
      drainingCount: 0,
    });

    const five = computeOnboardingProgress({
      project,
      repositories: [repo],
      vcsSettings: enabledVcs,
      workerClients: workers,
      board: {
        project,
        items: [makeWorkItem()],
        countsByStatus: emptyStatusCounts({ ready: 1 }),
        verdictsByWorkItemId: {},
        usageByWorkItemId: {},
      },
    });
    expect(five.completedCount).toBe(5);
    expect(five.badgeLabel).toBe("5/5");
    expect(five.isComplete).toBe(true);
  });

  it("builds project-scoped commands, safe origin fallback, and placeholder-only MCP JSON", () => {
    expect(resolveOrigin("https://pm.example.com///")).toBe("https://pm.example.com");
    expect(resolveOrigin("   ")).toBe(FALLBACK_ORIGIN);
    expect(resolveOrigin("null")).toBe(FALLBACK_ORIGIN);

    const commands = buildOnboardingCommands("https://pm.example.com/", "PROJZ");
    expect(commands.installCli).toContain("virasak/projectz/main/scripts/install.sh");
    expect(commands.onboardSkill).toBe("/projectz-onboard");
    expect(commands.onboardShowConfig).toBe("projectz-onboard show-config");
    expect(commands.workerSetup).toBe(
      "projectz-builder setup --url https://pm.example.com --project PROJZ"
    );
    expect(commands.configureMcp).toBe("projectz-onboard configure-mcp --harness all");
    expect(commands.smokeMcp).toBe("projectz-onboard smoke-mcp --harness all");
    expect(commands.reviewerSetup).toBe(
      "projectz-reviewer setup --url https://pm.example.com --project PROJZ"
    );
    expect(commands.triageSetup).toBe(
      "projectz-triage setup --url https://pm.example.com --project PROJZ"
    );
    expect(buildOnboardingCommands("https://pm.example.com", "  ").triageSetup).toBe(
      "projectz-triage setup --url https://pm.example.com --project <PROJECT_KEY>"
    );

    const mcpText = buildRemoteMcpConfigJson("https://pm.example.com/");
    expect(mcpText).toContain("<TRIAGE_TOKEN>");
    expect(mcpText).toContain("<BUILDER_TOKEN>");
    expect(mcpText).toContain("<REVIEWER_TOKEN>");
    expect(mcpText).not.toContain("apm_");
    const parsed = JSON.parse(mcpText) as {
      mcpServers: Record<string, { type: string; url: string; headers: { Authorization: string } }>;
    };
    expect(parsed.mcpServers["projectz-triage"]?.url).toBe("https://pm.example.com/mcp");
    expect(parsed.mcpServers["projectz-builder"]?.url).toBe("https://pm.example.com/mcp");
    expect(parsed.mcpServers["projectz-reviewer"]?.url).toBe("https://pm.example.com/mcp");
  });
});
