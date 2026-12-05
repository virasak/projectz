import { afterEach, describe, expect, it, vi } from "vitest";
import { createActor, fromCallback, fromPromise, waitFor } from "xstate";
import type {
  AuthenticatedActor,
  ProjectBoard,
  ProjectDag,
  ProjectInbox,
  ProjectRecord,
  ProjectRepositoryRecord,
  ProjectTelemetry,
  WorkItemBudget,
  WorkItemDetail,
  WorkItemRecord,
} from "../web/src/api";
import type { WorkItemStatus } from "../src/domain/types";
import {
  workItemDialogMachine,
  type WorkItemDialogEmittedEvent,
} from "../web/src/machines/workItemDialogMachine";
import {
  getSocketDisplayStatus,
  workspaceMachine,
  type BootWorkspaceOutput,
  type ProjectDataOutput,
  type SeedDemoOutput,
  type WorkspaceMachineEmittedEvent,
} from "../web/src/machines/workspaceMachine";

function emptyStatusCounts(
  overrides?: Partial<Record<WorkItemStatus, number>>
): Record<WorkItemStatus, number> {
  return {
    backlog: 0,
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

function makeProjectData(project: ProjectRecord, items: WorkItemRecord[] = []): ProjectDataOutput {
  const repositories: ProjectRepositoryRecord[] = [
    {
      id: "repo-1",
      projectId: project.id,
      githubOwner: "acme",
      githubRepo: "projectz",
      defaultBranch: "main",
      installationId: 101,
      autoMergeEnabled: false,
    },
  ];
  const countsByStatus = emptyStatusCounts({ ready: items.length });
  const board: ProjectBoard = { project, items, countsByStatus };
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
    },
  };
  return { repositories, board, dag, inbox, telemetry };
}

function makeWorkItemDetail(overrides?: Partial<WorkItemDetail>): WorkItemDetail {
  const project = makeProject();
  const workItem = makeWorkItem();
  return {
    workItem,
    project,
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
        bootWorkspace: fromPromise(async (): Promise<BootWorkspaceOutput> => ({
          devMode: true,
          actor: actorUser,
          projects: [proj1, proj2],
        })),
        loadProjectData: fromPromise(loadProjectData),
        seedDemoProject: fromPromise(async (): Promise<SeedDemoOutput> => ({
          seedRes: { ok: true, seeded: false, projectId: proj1.id },
          projects: [proj1, proj2],
        })),
        projectSocket: fromCallback(() => () => {}),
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
    expect(snapshot.context.board?.items).toEqual([item1]);
    expect(snapshot.context.dag?.nodes).toHaveLength(1);
    expect(snapshot.context.inbox?.projectId).toBe(proj1.id);
    expect(snapshot.context.telemetry?.totalWorkItems).toBe(1);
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
        bootWorkspace: fromPromise(async (): Promise<BootWorkspaceOutput> => ({
          devMode: false,
          actor: makeActorUser(),
          projects: [proj1],
        })),
        loadProjectData: fromPromise(loadProjectData),
        seedDemoProject: fromPromise(async (): Promise<SeedDemoOutput> => ({
          seedRes: { ok: true, seeded: false, projectId: proj1.id },
          projects: [proj1],
        })),
        projectSocket: fromCallback(() => () => {}),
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

  it("tracks socket lifecycle across SOCKET_OPEN, SOCKET_CLOSED exponential backoff, and offline status after >3 disconnects", async () => {
    vi.useFakeTimers();

    const proj1 = makeProject({ id: "proj-1" });
    const machine = workspaceMachine.provide({
      actors: {
        bootWorkspace: fromPromise(async (): Promise<BootWorkspaceOutput> => ({
          devMode: false,
          actor: makeActorUser(),
          projects: [proj1],
        })),
        loadProjectData: fromPromise(async (): Promise<ProjectDataOutput> => makeProjectData(proj1)),
        seedDemoProject: fromPromise(async (): Promise<SeedDemoOutput> => ({
          seedRes: { ok: true, seeded: false, projectId: proj1.id },
          projects: [proj1],
        })),
        projectSocket: fromCallback(() => () => {}),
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

    const expectedBackoffsMs = [2000, 4000, 8000, 16000];
    for (let i = 0; i < expectedBackoffsMs.length; i++) {
      const attempt = i + 1;
      const delayMs = expectedBackoffsMs[i]!;

      actor.send({ type: "SOCKET_CLOSED" });
      const snap = actor.getSnapshot();
      expect(snap.matches({ socket: "reconnecting" })).toBe(true);
      expect(snap.context.reconnectAttempt).toBe(attempt);
      expect(getSocketDisplayStatus(snap)).toBe(attempt > 3 ? "offline" : "reconnecting");

      await vi.advanceTimersByTimeAsync(delayMs - 1);
      expect(actor.getSnapshot().matches({ socket: "reconnecting" })).toBe(true);

      await vi.advanceTimersByTimeAsync(1);
      expect(actor.getSnapshot().matches({ socket: { session: "connecting" } })).toBe(true);
    }

    actor.send({ type: "SOCKET_OPEN" });
    expect(getSocketDisplayStatus(actor.getSnapshot())).toBe("connected");
    expect(actor.getSnapshot().context.reconnectAttempt).toBe(0);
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
        bootWorkspace: fromPromise(async (): Promise<BootWorkspaceOutput> => ({
          devMode: true,
          actor: makeActorUser(),
          projects: [],
        })),
        loadProjectData: fromPromise(loadProjectData),
        seedDemoProject: fromPromise(async (): Promise<SeedDemoOutput> => ({
          seedRes: { ok: true, seeded: true, projectId: seededProject.id },
          projects: [seededProject],
        })),
        projectSocket: fromCallback(() => () => {}),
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
      })
    );
    expect(emitted).toContainEqual({
      type: "NOTIFY",
      tone: "success",
      title: "Demo data loaded",
      description:
        "Seeded CORE demo project with 8 DAG work items, approval gate, R2 verification packet, and quarantined incident.",
    });
  });
});

describe("workItemDialogMachine", () => {
  function setupDialogTest(options?: {
    initialDetail?: WorkItemDetail;
    reloadedDetail?: WorkItemDetail;
  }) {
    let fetchCount = 0;
    const initialDetail = options?.initialDetail ?? makeWorkItemDetail();
    const reloadedDetail = options?.reloadedDetail ?? makeWorkItemDetail();

    const fetchDetail = vi.fn(async ({ input }: { input: { workItemId: string } }) => {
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

    const machine = workItemDialogMachine.provide({
      actors: {
        fetchDetail: fromPromise(fetchDetail),
        decideGate: fromPromise(decideGate),
        resetQuarantine: fromPromise(resetQuarantine),
        resumeExternal: fromPromise(resumeExternal),
      },
    });

    const emitted: WorkItemDialogEmittedEvent[] = [];
    const actor = createActor(machine);
    actor.on("MUTATED", (event) => emitted.push(event));
    actor.start();

    return {
      actor,
      emitted,
      fetchDetail,
      decideGate,
      resetQuarantine,
      resumeExternal,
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
      expect.objectContaining({ input: { workItemId: "wi-1" } })
    );
    expect(snap.context.workItemId).toBe("wi-1");
    expect(snap.context.detail).toEqual(detail);
    expect(snap.context.maxTurnsInput).toBe("45");
    expect(snap.context.maxCostInput).toBe("5.00");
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
          gateId: "gate-1",
          decision: "approved",
          decisionNote: "Reviewed diff",
        },
      })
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
      })
    );
    expect(snap.context.detail).toEqual(reloadedDetail);
    expect(emitted).toContainEqual({
      type: "MUTATED",
      message: "Reset quarantine budget for CORE-1",
    });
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
      })
    );
    expect(snap.context.detail).toEqual(reloadedDetail);
    expect(emitted).toContainEqual({
      type: "MUTATED",
      message: "Resumed CORE-1 to ready",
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
});
