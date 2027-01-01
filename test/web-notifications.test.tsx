import { render } from "@solidjs/web";
import { createSignal, flush } from "solid-js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createActor, createAsyncLogic, createCallbackLogic, waitFor } from "xstate";
import type { WorkItemStatus } from "../src/domain/types";
import {
  type BoardEvent,
  BoardEventSchema,
  DEFAULT_NOTIFICATION_PREFERENCES,
  type NotificationConfigResponse,
  type ProjectBoard,
  type ProjectDag,
  type ProjectInbox,
  type ProjectRecord,
  type ProjectTelemetry,
  type PushSubscriptionView,
  type WorkerClientsResponse,
} from "../web/src/api";
import { AppSidebarFooter } from "../web/src/components/app/AppSidebarFooter";
import { formatWorkerSummary } from "../web/src/components/app/workerSummary";
import { NotificationsDialog } from "../web/src/components/NotificationsDialog";
import {
  buildNotificationDedupeKey,
  classifyIncomingBoardEvent,
  createNotificationDeduper,
  DEFAULT_LOCAL_NOTIFICATION_PREFERENCES,
  detectNotificationEnvironment,
  type LocalNotificationPreferences,
  NOTIFICATION_PREFS_STORAGE_KEY,
  PUSH_SUBSCRIPTION_ID_STORAGE_KEY,
  readLocalNotificationPreferences,
  readStoredPushSubscriptionId,
  urlBase64ToUint8Array,
  writeLocalNotificationPreferences,
  writeStoredPushSubscriptionId,
} from "../web/src/lib/notifications";
import {
  type BootWorkspaceOutput,
  type ProjectDataOutput,
  type WorkspaceMachineEmittedEvent,
  workspaceMachine,
} from "../web/src/machines/workspaceMachine";

const disposers: Array<() => void> = [];

function mountSolid(factory: () => unknown): HTMLElement {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const dispose = render(factory as Parameters<typeof render>[0], host);
  disposers.push(() => {
    dispose();
    host.remove();
  });
  return host;
}

async function flushAsync(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 0));
  flush();
}

function emptyStatusCounts(): Record<WorkItemStatus, number> {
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
  };
}

function makeProject(overrides?: Partial<ProjectRecord>): ProjectRecord {
  return {
    id: "proj-1",
    key: "CORE",
    name: "Core Platform",
    description: "Main project",
    trustBoundaryGlobs: [],
    defaultBudget: {
      maxAttempts: 3,
      maxFixRounds: 3,
      maxAgentTurns: 30,
      maxCostUsd: 5,
    },
    createdAt: "2026-12-01T00:00:00.000Z",
    ...overrides,
  };
}

function makeProjectData(project: ProjectRecord): ProjectDataOutput {
  const board: ProjectBoard = {
    project,
    items: [],
    countsByStatus: emptyStatusCounts(),
    verdictsByWorkItemId: {},
  };
  const dag: ProjectDag = {
    projectId: project.id,
    nodes: [],
    edges: [],
    metrics: { layers: {}, criticalPathIds: [], unlockImpact: {} },
  };
  const inbox: ProjectInbox = {
    projectId: project.id,
    pendingGates: [],
    quarantinedItems: [],
    awaitingSpecApprovalItems: [],
    verdictsByWorkItemId: {},
  };
  const telemetry: ProjectTelemetry = {
    projectId: project.id,
    totals: {
      totalItems: 0,
      activeItems: 0,
      doneItems: 0,
      quarantinedItems: 0,
      pendingApprovals: 0,
      totalAttemptsUsed: 0,
      totalTurnsUsed: 0,
      totalCostUsdUsed: 0,
      totalInputTokens: 0,
      totalOutputTokens: 0,
      totalCacheReadTokens: 0,
      totalCacheWriteTokens: 0,
      avgCycleTimeMs: null,
      costBySource: {
        reported: { eventCount: 0, costUsd: 0 },
        estimated: { eventCount: 0, costUsd: 0 },
        unpriced: { eventCount: 0, costUsd: 0 },
      },
    },
    byRole: [],
  };
  const workerClients: WorkerClientsResponse = {
    projectId: project.id,
    connectedCount: 0,
    dispatchPaused: false,
    pausedAt: null,
    pausedBy: null,
    pauseReason: null,
    workers: [],
  };
  return {
    repositories: [],
    vcsSettings: null,
    vcsProviders: [],
    board,
    dag,
    inbox,
    telemetry,
    workerClients,
  };
}

function makeSubscription(overrides?: Partial<PushSubscriptionView>): PushSubscriptionView {
  return {
    id: "sub-1",
    projectId: null,
    endpointHost: "fcm.googleapis.com",
    deviceLabel: "Chrome on Linux",
    categories: { ...DEFAULT_NOTIFICATION_PREFERENCES },
    enabled: true,
    failureCount: 0,
    lastSentAt: null,
    lastError: null,
    createdAt: "2026-12-29T10:00:00.000Z",
    updatedAt: "2026-12-29T10:00:00.000Z",
    ...overrides,
  };
}

function stubNotificationGlobals(options: {
  supported?: boolean;
  permission?: NotificationPermission;
  requestPermission?: () => Promise<NotificationPermission>;
  userAgent?: string;
  platform?: string;
  maxTouchPoints?: number;
  standalone?: boolean;
  matchMediaStandalone?: boolean;
  subscription?: PushSubscription | null;
  subscribeImpl?: (opts: PushSubscriptionOptionsInit) => Promise<PushSubscription>;
}) {
  const originalNotification = Object.getOwnPropertyDescriptor(window, "Notification");
  const originalPushManager = Object.getOwnPropertyDescriptor(window, "PushManager");
  const originalServiceWorker = Object.getOwnPropertyDescriptor(navigator, "serviceWorker");
  const originalUserAgent = Object.getOwnPropertyDescriptor(navigator, "userAgent");
  const originalPlatform = Object.getOwnPropertyDescriptor(navigator, "platform");
  const originalTouchPoints = Object.getOwnPropertyDescriptor(navigator, "maxTouchPoints");
  const originalStandalone = Object.getOwnPropertyDescriptor(navigator, "standalone");
  const originalMatchMedia = Object.getOwnPropertyDescriptor(window, "matchMedia");

  const supported = options.supported ?? true;
  if (supported) {
    Object.defineProperty(window, "Notification", {
      configurable: true,
      value: {
        permission: options.permission ?? "default",
        requestPermission:
          options.requestPermission ??
          vi.fn(async () => options.permission ?? ("granted" as NotificationPermission)),
      },
    });
    Object.defineProperty(window, "PushManager", {
      configurable: true,
      value: function MockPushManager() {},
    });
    const getSubscription = vi.fn(async () => options.subscription ?? null);
    const subscribe = vi.fn(
      options.subscribeImpl ??
        (async () => {
          throw new Error("subscribe not configured");
        })
    );
    Object.defineProperty(navigator, "serviceWorker", {
      configurable: true,
      value: {
        ready: Promise.resolve({
          pushManager: {
            getSubscription,
            subscribe,
          },
        }),
      },
    });
  } else {
    Reflect.deleteProperty(window, "Notification");
    Reflect.deleteProperty(window, "PushManager");
    Reflect.deleteProperty(navigator, "serviceWorker");
  }

  if (options.userAgent !== undefined) {
    Object.defineProperty(navigator, "userAgent", {
      configurable: true,
      value: options.userAgent,
    });
  }
  if (options.platform !== undefined) {
    Object.defineProperty(navigator, "platform", {
      configurable: true,
      value: options.platform,
    });
  }
  if (options.maxTouchPoints !== undefined) {
    Object.defineProperty(navigator, "maxTouchPoints", {
      configurable: true,
      value: options.maxTouchPoints,
    });
  }
  if (options.standalone !== undefined) {
    Object.defineProperty(navigator, "standalone", {
      configurable: true,
      value: options.standalone,
    });
  } else {
    Reflect.deleteProperty(navigator, "standalone");
  }
  if (options.matchMediaStandalone !== undefined) {
    Object.defineProperty(window, "matchMedia", {
      configurable: true,
      value: vi.fn((query: string) => ({
        matches:
          query === "(display-mode: standalone)" ? Boolean(options.matchMediaStandalone) : false,
        media: query,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        addListener: vi.fn(),
        removeListener: vi.fn(),
        onchange: null,
        dispatchEvent: vi.fn(() => true),
      })),
    });
  }

  return () => {
    if (originalNotification) {
      Object.defineProperty(window, "Notification", originalNotification);
    } else {
      Reflect.deleteProperty(window, "Notification");
    }
    if (originalPushManager) {
      Object.defineProperty(window, "PushManager", originalPushManager);
    } else {
      Reflect.deleteProperty(window, "PushManager");
    }
    if (originalServiceWorker) {
      Object.defineProperty(navigator, "serviceWorker", originalServiceWorker);
    } else {
      Reflect.deleteProperty(navigator, "serviceWorker");
    }
    if (originalUserAgent) {
      Object.defineProperty(navigator, "userAgent", originalUserAgent);
    }
    if (originalPlatform) {
      Object.defineProperty(navigator, "platform", originalPlatform);
    }
    if (originalTouchPoints) {
      Object.defineProperty(navigator, "maxTouchPoints", originalTouchPoints);
    }
    if (originalStandalone) {
      Object.defineProperty(navigator, "standalone", originalStandalone);
    } else {
      Reflect.deleteProperty(navigator, "standalone");
    }
    if (originalMatchMedia) {
      Object.defineProperty(window, "matchMedia", originalMatchMedia);
    }
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function findButtonByText(text: string): HTMLButtonElement | undefined {
  return Array.from(document.querySelectorAll("button")).find((btn) =>
    btn.textContent?.includes(text)
  );
}

function findCheckboxByLabel(label: string): HTMLElement | undefined {
  const labels = Array.from(document.querySelectorAll("label"));
  const matched = labels.find((el) => el.textContent?.includes(label));
  return matched?.querySelector<HTMLElement>('[role="checkbox"]') ?? undefined;
}

const envRestorers: Array<() => void> = [];

afterEach(() => {
  while (disposers.length > 0) {
    disposers.pop()?.();
  }
  while (envRestorers.length > 0) {
    envRestorers.pop()?.();
  }
  window.localStorage.clear();
  vi.restoreAllMocks();
});

describe("web/src/lib/notifications", () => {
  it("reads, writes, and safely falls back for local notification preferences", () => {
    expect(readLocalNotificationPreferences()).toEqual(DEFAULT_LOCAL_NOTIFICATION_PREFERENCES);

    const updated: LocalNotificationPreferences = {
      foregroundToasts: false,
      categories: {
        attention: true,
        state_change: false,
        worker: true,
      },
    };
    writeLocalNotificationPreferences(updated);
    expect(readLocalNotificationPreferences()).toEqual(updated);

    window.localStorage.setItem(NOTIFICATION_PREFS_STORAGE_KEY, "{not-valid-json");
    expect(readLocalNotificationPreferences()).toEqual(DEFAULT_LOCAL_NOTIFICATION_PREFERENCES);

    window.localStorage.setItem(
      NOTIFICATION_PREFS_STORAGE_KEY,
      JSON.stringify({ foregroundToasts: "yes", categories: { attention: 1 } })
    );
    expect(readLocalNotificationPreferences()).toEqual(DEFAULT_LOCAL_NOTIFICATION_PREFERENCES);
  });

  it("detects supported, unsupported, denied, and iOS standalone vs browser environments", () => {
    envRestorers.push(
      stubNotificationGlobals({
        supported: true,
        permission: "granted",
        userAgent: "Mozilla/5.0 Chrome/130.0.0.0",
        platform: "Linux x86_64",
        maxTouchPoints: 0,
        matchMediaStandalone: false,
      })
    );
    expect(detectNotificationEnvironment()).toEqual({
      supported: true,
      permission: "granted",
      isIos: false,
      isStandalone: false,
      needsIosHomeScreenInstall: false,
    });
    envRestorers.pop()?.();

    envRestorers.push(
      stubNotificationGlobals({
        supported: false,
        userAgent: "Mozilla/5.0 Chrome/130.0.0.0",
        platform: "Linux x86_64",
        maxTouchPoints: 0,
        matchMediaStandalone: false,
      })
    );
    expect(detectNotificationEnvironment()).toEqual({
      supported: false,
      permission: "unsupported",
      isIos: false,
      isStandalone: false,
      needsIosHomeScreenInstall: false,
    });
    envRestorers.pop()?.();

    envRestorers.push(
      stubNotificationGlobals({
        supported: true,
        permission: "denied",
        userAgent: "Mozilla/5.0 Chrome/130.0.0.0",
        platform: "Linux x86_64",
        maxTouchPoints: 0,
        matchMediaStandalone: false,
      })
    );
    expect(detectNotificationEnvironment().permission).toBe("denied");
    envRestorers.pop()?.();

    envRestorers.push(
      stubNotificationGlobals({
        supported: false,
        userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) Safari/604.1",
        platform: "iPhone",
        maxTouchPoints: 5,
        standalone: false,
        matchMediaStandalone: false,
      })
    );
    expect(detectNotificationEnvironment()).toEqual({
      supported: false,
      permission: "unsupported",
      isIos: true,
      isStandalone: false,
      needsIosHomeScreenInstall: true,
    });
    envRestorers.pop()?.();

    envRestorers.push(
      stubNotificationGlobals({
        supported: true,
        permission: "default",
        userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) Safari/604.1",
        platform: "iPhone",
        maxTouchPoints: 5,
        standalone: true,
        matchMediaStandalone: false,
      })
    );
    expect(detectNotificationEnvironment()).toEqual({
      supported: true,
      permission: "default",
      isIos: true,
      isStandalone: true,
      needsIosHomeScreenInstall: false,
    });
  });

  it("decodes URL-safe base64 VAPID keys into Uint8Array", () => {
    const bytes = urlBase64ToUint8Array("AQID-_8");
    expect(Array.from(bytes)).toEqual([1, 2, 3, 251, 255]);
  });

  it("deduplicates notifications within TTL, expires old entries, and evicts oldest entries", () => {
    const deduper = createNotificationDeduper(1_000, 2);
    expect(deduper.shouldNotify("proj:1", 100)).toBe(true);
    expect(deduper.shouldNotify("proj:1", 500)).toBe(false);
    expect(deduper.shouldNotify("proj:1", 1_100)).toBe(true);

    deduper.shouldNotify("proj:2", 1_110);
    deduper.shouldNotify("proj:3", 1_120);
    // proj:1 was oldest and should be evicted when maxEntries=2 is exceeded
    expect(deduper.shouldNotify("proj:1", 1_130)).toBe(true);

    expect(buildNotificationDedupeKey({ eventId: "p1:9", tag: "t1", kind: "k1" })).toBe("p1:9");
    expect(buildNotificationDedupeKey({ projectId: "p1", seq: 42, tag: "t1" })).toBe("p1:42");
    expect(buildNotificationDedupeKey({ tag: "t1", kind: "k1" })).toBe("k1:t1");
    expect(buildNotificationDedupeKey({})).toBeNull();
  });

  it("classifies incoming WS board events using shared domain logic", () => {
    const itemKeyById = new Map([["wi-1", "CORE-12"]]);

    const approvalRaw = BoardEventSchema.parse({
      kind: "approval_requested",
      projectId: "proj-1",
      workItemId: "wi-1",
      gateId: "gate-1",
      gateType: "trust_boundary",
      seq: 7,
      timestamp: "2026-12-29T10:00:00.000Z",
    });
    const approval = classifyIncomingBoardEvent(approvalRaw, { projectKey: "CORE", itemKeyById });
    expect(approval?.eventId).toBe("proj-1:7");
    expect(approval?.descriptor.category).toBe("attention");
    expect(approval?.descriptor.url).toBe("/tickets/CORE-12");

    const transitionedRaw = BoardEventSchema.parse({
      kind: "work_item_transitioned",
      projectId: "proj-1",
      workItemId: "wi-1",
      fromStatus: "in_progress",
      toStatus: "in_review",
      reason: "Ready for review",
      seq: 8,
      timestamp: "2026-12-29T10:01:00.000Z",
    });
    const transitioned = classifyIncomingBoardEvent(transitionedRaw, {
      projectKey: "CORE",
      itemKeyById,
    });
    expect(transitioned?.descriptor.category).toBe("state_change");
    expect(transitioned?.descriptor.title).toContain("CORE-12");
    expect(
      classifyIncomingBoardEvent(
        BoardEventSchema.parse({ ...transitionedRaw, suppressNotification: true }),
        { projectKey: "CORE", itemKeyById }
      )
    ).toBeNull();

    const blockVerdictRaw = BoardEventSchema.parse({
      kind: "review_verdict_recorded",
      projectId: "proj-1",
      workItemId: "wi-1",
      itemKey: "CORE-12",
      verdictId: "v-1",
      actorId: "reviewer-1",
      focus: "security",
      isAdvisory: false,
      verdict: "block",
      reviewedSha: "abc1234",
      status: "changes_requested",
      timestamp: "2026-12-29T10:02:00.000Z",
    });
    expect(
      classifyIncomingBoardEvent(blockVerdictRaw, { projectKey: "CORE" })?.descriptor.category
    ).toBe("attention");

    const passVerdictRaw = BoardEventSchema.parse({
      kind: "review_verdict_recorded",
      projectId: "proj-1",
      workItemId: "wi-1",
      itemKey: "CORE-12",
      verdictId: "v-2",
      actorId: "reviewer-1",
      focus: "correctness",
      isAdvisory: false,
      verdict: "pass",
      reviewedSha: "abc1234",
      status: "in_review",
      timestamp: "2026-12-29T10:03:00.000Z",
    });
    expect(
      classifyIncomingBoardEvent(passVerdictRaw, { projectKey: "CORE" })?.descriptor.category
    ).toBe("state_change");

    const updatedWithoutFrom = BoardEventSchema.parse({
      kind: "work_item_updated",
      projectId: "proj-1",
      workItemId: "wi-1",
      itemKey: "CORE-12",
      status: "ready",
      timestamp: "2026-12-29T10:04:00.000Z",
    });
    expect(classifyIncomingBoardEvent(updatedWithoutFrom, { projectKey: "CORE" })).toBeNull();

    const updatedWithFrom = BoardEventSchema.parse({
      kind: "work_item_updated",
      projectId: "proj-1",
      workItemId: "wi-1",
      itemKey: "CORE-12",
      fromStatus: "backlog",
      status: "ready",
      timestamp: "2026-12-29T10:04:00.000Z",
    });
    expect(
      classifyIncomingBoardEvent(updatedWithFrom, { projectKey: "CORE" })?.descriptor.category
    ).toBe("state_change");

    const disconnectedRaw = BoardEventSchema.parse({
      kind: "worker_disconnected",
      projectId: "proj-1",
      clientId: "worker-1",
      clientName: "mac-mini",
      actorId: "builder-1",
      reason: "socket closed",
      timestamp: "2026-12-29T10:05:00.000Z",
    });
    const disconnected = classifyIncomingBoardEvent(disconnectedRaw, { projectKey: "CORE" });
    expect(disconnected?.descriptor.category).toBe("worker");
    expect(disconnected?.descriptor.url).toBe("/?project=CORE&tab=telemetry");
  });
});

describe("NotificationsDialog", () => {
  it("shows callout when Web Push is not configured on the server", async () => {
    envRestorers.push(stubNotificationGlobals({ supported: true, permission: "granted" }));
    const config: NotificationConfigResponse = {
      webPushConfigured: false,
      vapidPublicKey: null,
      defaultCategories: { ...DEFAULT_NOTIFICATION_PREFERENCES },
    };
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url === "/api/v1/notifications/config") return jsonResponse(config);
      if (url === "/api/v1/notifications/subscriptions") return jsonResponse({ subscriptions: [] });
      throw new Error(`Unexpected fetch: ${url}`);
    });

    mountSolid(() => (
      <NotificationsDialog
        open={true}
        onClose={() => {}}
        selectedProject={makeProject()}
        localPrefs={DEFAULT_LOCAL_NOTIFICATION_PREFERENCES}
        onLocalPrefsChange={() => {}}
      />
    ));

    await flushAsync();
    expect(document.body.textContent).toContain("Background Web Push is not yet configured");
    expect(document.body.textContent).toContain("VAPID_PUBLIC_KEY");
  });

  it("shows permission denied callout", async () => {
    envRestorers.push(stubNotificationGlobals({ supported: true, permission: "denied" }));
    const config: NotificationConfigResponse = {
      webPushConfigured: true,
      vapidPublicKey: "AQIDBAUG",
      defaultCategories: { ...DEFAULT_NOTIFICATION_PREFERENCES },
    };
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url === "/api/v1/notifications/config") return jsonResponse(config);
      if (url === "/api/v1/notifications/subscriptions") return jsonResponse({ subscriptions: [] });
      throw new Error(`Unexpected fetch: ${url}`);
    });

    mountSolid(() => (
      <NotificationsDialog
        open={true}
        onClose={() => {}}
        selectedProject={makeProject()}
        localPrefs={DEFAULT_LOCAL_NOTIFICATION_PREFERENCES}
        onLocalPrefsChange={() => {}}
      />
    ));

    await flushAsync();
    expect(document.body.textContent).toContain("Browser notifications are blocked");
  });

  it("shows iOS Home Screen install callout", async () => {
    envRestorers.push(
      stubNotificationGlobals({
        supported: false,
        userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) Safari/604.1",
        platform: "iPhone",
        maxTouchPoints: 5,
        standalone: false,
        matchMediaStandalone: false,
      })
    );
    const config: NotificationConfigResponse = {
      webPushConfigured: true,
      vapidPublicKey: "AQIDBAUG",
      defaultCategories: { ...DEFAULT_NOTIFICATION_PREFERENCES },
    };
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url === "/api/v1/notifications/config") return jsonResponse(config);
      if (url === "/api/v1/notifications/subscriptions") return jsonResponse({ subscriptions: [] });
      throw new Error(`Unexpected fetch: ${url}`);
    });

    mountSolid(() => (
      <NotificationsDialog
        open={true}
        onClose={() => {}}
        selectedProject={makeProject()}
        localPrefs={DEFAULT_LOCAL_NOTIFICATION_PREFERENCES}
        onLocalPrefsChange={() => {}}
      />
    ));

    await flushAsync();
    expect(document.body.textContent).toContain("Add to Home Screen");
  });

  it("renders active devices without leaking keys, supports toggle enabled and remove", async () => {
    envRestorers.push(stubNotificationGlobals({ supported: true, permission: "granted" }));
    const config: NotificationConfigResponse = {
      webPushConfigured: true,
      vapidPublicKey: "AQIDBAUG",
      defaultCategories: { ...DEFAULT_NOTIFICATION_PREFERENCES },
    };
    const sub = makeSubscription({
      id: "sub-42",
      deviceLabel: "Safari on macOS",
      endpointHost: "web.push.apple.com",
      enabled: true,
    });
    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      if (url === "/api/v1/notifications/config") return jsonResponse(config);
      if (url === "/api/v1/notifications/subscriptions" && method === "GET") {
        return jsonResponse({ subscriptions: [sub] });
      }
      if (url === "/api/v1/notifications/subscriptions/sub-42" && method === "PATCH") {
        const body = JSON.parse(String(init?.body)) as { enabled?: boolean };
        return jsonResponse({
          subscription: { ...sub, enabled: body.enabled ?? sub.enabled },
        });
      }
      if (url === "/api/v1/notifications/subscriptions/sub-42" && method === "DELETE") {
        return jsonResponse({ deleted: true, id: "sub-42" });
      }
      throw new Error(`Unexpected fetch: ${method} ${url}`);
    });

    mountSolid(() => (
      <NotificationsDialog
        open={true}
        onClose={() => {}}
        selectedProject={makeProject()}
        localPrefs={DEFAULT_LOCAL_NOTIFICATION_PREFERENCES}
        onLocalPrefsChange={() => {}}
      />
    ));

    await flushAsync();
    expect(document.body.textContent).toContain("Safari on macOS");
    expect(document.body.textContent).toContain("web.push.apple.com");
    expect(document.body.textContent).not.toContain("p256dh");
    expect(document.body.textContent).not.toContain("https://web.push.apple.com/");

    const pauseBtn = document.querySelector<HTMLButtonElement>(
      'button[aria-label="Pause Safari on macOS"]'
    );
    expect(pauseBtn).not.toBeNull();
    pauseBtn?.click();
    await flushAsync();

    expect(fetchMock).toHaveBeenCalledWith(
      "/api/v1/notifications/subscriptions/sub-42",
      expect.objectContaining({
        method: "PATCH",
        body: JSON.stringify({ enabled: false }),
      })
    );
    expect(document.body.textContent).toContain("Paused");

    const removeBtn = document.querySelector<HTMLButtonElement>(
      'button[aria-label="Remove Safari on macOS"]'
    );
    removeBtn?.click();
    await flushAsync();

    expect(fetchMock).toHaveBeenCalledWith(
      "/api/v1/notifications/subscriptions/sub-42",
      expect.objectContaining({ method: "DELETE" })
    );
    expect(document.body.textContent).toContain("No push notification devices registered yet.");
  });

  it("enables push, syncs category toggles, and sends test notifications", async () => {
    const fakeBrowserSub = {
      endpoint: "https://fcm.googleapis.com/fcm/send/secret-endpoint",
      expirationTime: null,
      options: {} as PushSubscriptionOptions,
      getKey: vi.fn(),
      unsubscribe: vi.fn(async () => true),
      toJSON: () => ({
        endpoint: "https://fcm.googleapis.com/fcm/send/secret-endpoint",
        keys: {
          p256dh: "p256dh-key-value-1234567890",
          auth: "auth-key-value-12345",
        },
      }),
    } as unknown as PushSubscription;

    envRestorers.push(
      stubNotificationGlobals({
        supported: true,
        permission: "granted",
        subscription: null,
        subscribeImpl: async () => fakeBrowserSub,
      })
    );

    const config: NotificationConfigResponse = {
      webPushConfigured: true,
      vapidPublicKey: "AQIDBAUG",
      defaultCategories: { ...DEFAULT_NOTIFICATION_PREFERENCES },
    };
    const createdSub = makeSubscription({
      id: "sub-new",
      deviceLabel: "This browser",
      endpointHost: "fcm.googleapis.com",
    });

    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      if (url === "/api/v1/notifications/config") return jsonResponse(config);
      if (url === "/api/v1/notifications/subscriptions" && method === "GET") {
        return jsonResponse({ subscriptions: [] });
      }
      if (url === "/api/v1/notifications/subscriptions" && method === "POST") {
        return jsonResponse({ subscription: createdSub });
      }
      if (url === "/api/v1/notifications/subscriptions/sub-new" && method === "PATCH") {
        const body = JSON.parse(String(init?.body)) as {
          categories?: PushSubscriptionView["categories"];
        };
        return jsonResponse({
          subscription: {
            ...createdSub,
            categories: body.categories ?? createdSub.categories,
          },
        });
      }
      if (url === "/api/v1/notifications/test" && method === "POST") {
        return jsonResponse({
          ok: true,
          sent: 1,
          removed: 0,
          failed: 0,
          results: [
            {
              subscriptionId: "sub-new",
              endpointHost: "fcm.googleapis.com",
              ok: true,
              status: 201,
              removed: false,
              error: null,
            },
          ],
        });
      }
      throw new Error(`Unexpected fetch: ${method} ${url}`);
    });

    const onLocalPrefsChange = vi.fn();
    mountSolid(() => {
      const [prefs, setPrefs] = createSignal<LocalNotificationPreferences>(
        DEFAULT_LOCAL_NOTIFICATION_PREFERENCES
      );
      return (
        <NotificationsDialog
          open={true}
          onClose={() => {}}
          selectedProject={makeProject()}
          localPrefs={prefs()}
          onLocalPrefsChange={(next) => {
            onLocalPrefsChange(next);
            setPrefs(next);
          }}
        />
      );
    });

    await flushAsync();

    // Enable push on this device
    findButtonByText("Enable Push Notifications")?.click();
    await flushAsync();
    expect(document.body.textContent).toContain("This device");

    // Toggle foreground toast off
    const foregroundCheckbox = findCheckboxByLabel("Show in-app toast alerts");
    expect(foregroundCheckbox).toBeDefined();
    foregroundCheckbox?.click();
    await flushAsync();
    expect(onLocalPrefsChange).toHaveBeenLastCalledWith(
      expect.objectContaining({ foregroundToasts: false })
    );

    // Toggle worker category on -> updates local prefs AND patches active subscription
    const workerCheckbox = findCheckboxByLabel("Worker alerts");
    expect(workerCheckbox).toBeDefined();
    workerCheckbox?.click();
    await flushAsync();
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/v1/notifications/subscriptions/sub-new",
      expect.objectContaining({
        method: "PATCH",
        body: JSON.stringify({
          categories: { attention: true, state_change: true, worker: true },
        }),
      })
    );

    // Send test notification
    findButtonByText("Send Test Notification")?.click();
    await flushAsync();
    expect(document.body.textContent).toContain(
      "Test notification result: 1 sent, 0 failed, 0 removed."
    );
    expect(readStoredPushSubscriptionId()).toBe("sub-new");
  });

  it("reads, writes, and clears stored push subscription ID", () => {
    expect(readStoredPushSubscriptionId()).toBeNull();
    writeStoredPushSubscriptionId("sub-persist-1");
    expect(window.localStorage.getItem(PUSH_SUBSCRIPTION_ID_STORAGE_KEY)).toBe("sub-persist-1");
    expect(readStoredPushSubscriptionId()).toBe("sub-persist-1");
    writeStoredPushSubscriptionId(null);
    expect(readStoredPushSubscriptionId()).toBeNull();
  });

  it("restores stored subscription ID and scope across remounts", async () => {
    const fakeBrowserSub = {
      endpoint: "https://fcm.googleapis.com/fcm/send/persisted-endpoint",
      expirationTime: null,
      options: {} as PushSubscriptionOptions,
      getKey: vi.fn(),
      unsubscribe: vi.fn(async () => true),
      toJSON: () => ({
        endpoint: "https://fcm.googleapis.com/fcm/send/persisted-endpoint",
        keys: { p256dh: "p256dh-key-value-1234567890", auth: "auth-key-value-12345" },
      }),
    } as unknown as PushSubscription;

    envRestorers.push(
      stubNotificationGlobals({
        supported: true,
        permission: "granted",
        subscription: fakeBrowserSub,
      })
    );

    const project = makeProject({ id: "proj-1", key: "PROJZ" });
    const persistedSub = makeSubscription({
      id: "sub-persisted",
      projectId: project.id,
      deviceLabel: "Desktop Chrome",
      endpointHost: "fcm.googleapis.com",
    });
    writeStoredPushSubscriptionId(persistedSub.id);

    const config: NotificationConfigResponse = {
      webPushConfigured: true,
      vapidPublicKey: "AQIDBAUG",
      defaultCategories: { ...DEFAULT_NOTIFICATION_PREFERENCES },
    };

    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      if (url === "/api/v1/notifications/config") return jsonResponse(config);
      if (url === "/api/v1/notifications/subscriptions" && method === "GET") {
        return jsonResponse({ subscriptions: [persistedSub] });
      }
      if (url === "/api/v1/notifications/subscriptions/sub-persisted" && method === "PATCH") {
        const body = JSON.parse(String(init?.body)) as Partial<PushSubscriptionView>;
        return jsonResponse({
          subscription: {
            ...persistedSub,
            ...body,
            projectId: body.projectId === undefined ? persistedSub.projectId : body.projectId,
          },
        });
      }
      if (url === "/api/v1/notifications/subscriptions/sub-persisted" && method === "DELETE") {
        return jsonResponse({ deleted: true, id: persistedSub.id });
      }
      throw new Error(`Unexpected fetch: ${method} ${url}`);
    });

    mountSolid(() => {
      const [prefs, setPrefs] = createSignal<LocalNotificationPreferences>(
        DEFAULT_LOCAL_NOTIFICATION_PREFERENCES
      );
      return (
        <NotificationsDialog
          open={true}
          onClose={() => {}}
          selectedProject={project}
          localPrefs={prefs()}
          onLocalPrefsChange={setPrefs}
        />
      );
    });

    await flushAsync();
    expect(document.body.textContent).toContain("This device");

    const projectScopeRadio = Array.from(document.querySelectorAll<HTMLElement>('[role="radio"]'))
      .find((el) => el.textContent?.includes("Current project (PROJZ)"));
    expect(projectScopeRadio?.getAttribute("aria-checked")).toBe("true");

    const allProjectsRadio = Array.from(document.querySelectorAll<HTMLElement>('[role="radio"]'))
      .find((el) => el.textContent?.includes("All projects"));
    allProjectsRadio?.click();
    await flushAsync();
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/v1/notifications/subscriptions/sub-persisted",
      expect.objectContaining({
        method: "PATCH",
        body: JSON.stringify({ projectId: null }),
      })
    );

    findCheckboxByLabel("Worker alerts")?.click();
    await flushAsync();
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/v1/notifications/subscriptions/sub-persisted",
      expect.objectContaining({
        method: "PATCH",
        body: JSON.stringify({
          categories: { attention: true, state_change: true, worker: true },
        }),
      })
    );

    findButtonByText("Disable on This Device")?.click();
    await flushAsync();
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/v1/notifications/subscriptions/sub-persisted",
      expect.objectContaining({ method: "DELETE" })
    );
    expect(readStoredPushSubscriptionId()).toBeNull();
  });

  it("shows feedback instead of silently skipping when browser subscription has no tracked server ID", async () => {
    const fakeBrowserSub = {
      endpoint: "https://fcm.googleapis.com/fcm/send/untracked-endpoint",
      expirationTime: null,
      options: {} as PushSubscriptionOptions,
      getKey: vi.fn(),
      unsubscribe: vi.fn(async () => true),
      toJSON: () => ({
        endpoint: "https://fcm.googleapis.com/fcm/send/untracked-endpoint",
        keys: { p256dh: "p256dh-key-value-1234567890", auth: "auth-key-value-12345" },
      }),
    } as unknown as PushSubscription;

    envRestorers.push(
      stubNotificationGlobals({
        supported: true,
        permission: "granted",
        subscription: fakeBrowserSub,
      })
    );

    const config: NotificationConfigResponse = {
      webPushConfigured: true,
      vapidPublicKey: "AQIDBAUG",
      defaultCategories: { ...DEFAULT_NOTIFICATION_PREFERENCES },
    };
    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url === "/api/v1/notifications/config") return jsonResponse(config);
      if (url === "/api/v1/notifications/subscriptions") {
        return jsonResponse({ subscriptions: [makeSubscription({ id: "sub-other" })] });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    mountSolid(() => {
      const [prefs, setPrefs] = createSignal<LocalNotificationPreferences>(
        DEFAULT_LOCAL_NOTIFICATION_PREFERENCES
      );
      return (
        <NotificationsDialog
          open={true}
          onClose={() => {}}
          selectedProject={makeProject()}
          localPrefs={prefs()}
          onLocalPrefsChange={setPrefs}
        />
      );
    });

    await flushAsync();
    findCheckboxByLabel("Worker alerts")?.click();
    await flushAsync();
    expect(document.body.textContent).toContain(
      "Re-enable push on this device to sync background alert categories."
    );
    expect(fetchMock).not.toHaveBeenCalledWith(
      expect.stringContaining("/api/v1/notifications/subscriptions/"),
      expect.objectContaining({ method: "PATCH" })
    );
  });

  it("shows Send Test Notification when permission is denied if devices are already registered", async () => {
    envRestorers.push(stubNotificationGlobals({ supported: true, permission: "denied" }));
    const config: NotificationConfigResponse = {
      webPushConfigured: true,
      vapidPublicKey: "AQIDBAUG",
      defaultCategories: { ...DEFAULT_NOTIFICATION_PREFERENCES },
    };
    const sub = makeSubscription({ id: "sub-existing", deviceLabel: "Phone" });
    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      if (url === "/api/v1/notifications/config") return jsonResponse(config);
      if (url === "/api/v1/notifications/subscriptions" && method === "GET") {
        return jsonResponse({ subscriptions: [sub] });
      }
      if (url === "/api/v1/notifications/test" && method === "POST") {
        return jsonResponse({
          ok: true,
          sent: 1,
          removed: 0,
          failed: 0,
          results: [
            {
              subscriptionId: "sub-existing",
              endpointHost: sub.endpointHost,
              ok: true,
              status: 201,
              removed: false,
              error: null,
            },
          ],
        });
      }
      throw new Error(`Unexpected fetch: ${method} ${url}`);
    });

    mountSolid(() => (
      <NotificationsDialog
        open={true}
        onClose={() => {}}
        selectedProject={makeProject()}
        localPrefs={DEFAULT_LOCAL_NOTIFICATION_PREFERENCES}
        onLocalPrefsChange={() => {}}
      />
    ));

    await flushAsync();
    const testBtn = findButtonByText("Send Test Notification");
    expect(testBtn).toBeDefined();
    expect(testBtn?.disabled).toBe(false);
    testBtn?.click();
    await flushAsync();
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/v1/notifications/test",
      expect.objectContaining({ method: "POST" })
    );
    expect(document.body.textContent).toContain(
      "Test notification result: 1 sent, 0 failed, 0 removed."
    );
  });
});

describe("AppSidebarFooter", () => {
  it("renders Notifications button and calls onOpenNotifications", () => {
    const onOpenNotifications = vi.fn();
    const host = mountSolid(() => (
      <AppSidebarFooter
        hasSelectedProject={false}
        workerSummary={formatWorkerSummary(null)}
        onOpenTelemetry={() => {}}
        onOpenNotifications={onOpenNotifications}
        notificationsEnabled={false}
        canReadActors={false}
        isAdminRoute={false}
        onNavigateAdmin={() => {}}
        onManualClick={() => {}}
        devMode={false}
        seeding={false}
        onSeedDemo={() => {}}
        theme="system"
        onThemeChange={() => {}}
        actor={null}
      />
    ));

    const btn = Array.from(host.querySelectorAll("button")).find((el) =>
      el.textContent?.includes("Notifications")
    );
    expect(btn).toBeDefined();
    btn?.click();
    expect(onOpenNotifications).toHaveBeenCalledTimes(1);
  });

  it("renders the formatted app version at the bottom of the footer", () => {
    const host = mountSolid(() => (
      <AppSidebarFooter
        hasSelectedProject={false}
        workerSummary={formatWorkerSummary(null)}
        onOpenTelemetry={() => {}}
        onOpenNotifications={() => {}}
        notificationsEnabled={false}
        canReadActors={false}
        isAdminRoute={false}
        onNavigateAdmin={() => {}}
        onManualClick={() => {}}
        devMode={false}
        seeding={false}
        onSeedDemo={() => {}}
        theme="system"
        onThemeChange={() => {}}
        actor={null}
        controlPlaneVersion="0.15.0"
      />
    ));

    const version = host.querySelector('[data-sidebar-version="true"]') as HTMLElement | null;
    expect(version).not.toBeNull();
    expect(version?.textContent?.trim()).toBe("v0.15.0");
    expect(version?.getAttribute("title")).toBe("App version v0.15.0");
    expect(version?.getAttribute("aria-label")).toBe("App version v0.15.0");
    const footerChildren = version?.parentElement?.children;
    expect(footerChildren?.[footerChildren.length - 1]).toBe(version);
  });

  it("keeps the version label visible and centered in the collapsed rail", () => {
    const host = mountSolid(() => (
      <AppSidebarFooter
        hasSelectedProject={false}
        workerSummary={formatWorkerSummary(null)}
        onOpenTelemetry={() => {}}
        onOpenNotifications={() => {}}
        notificationsEnabled={false}
        canReadActors={false}
        isAdminRoute={false}
        onNavigateAdmin={() => {}}
        onManualClick={() => {}}
        devMode={false}
        seeding={false}
        onSeedDemo={() => {}}
        theme="system"
        onThemeChange={() => {}}
        actor={null}
        controlPlaneVersion="v0.15.0"
        collapsed
      />
    ));

    const version = host.querySelector('[data-sidebar-version="true"]') as HTMLElement | null;
    expect(version).not.toBeNull();
    expect(version?.textContent?.trim()).toBe("v0.15.0");
    expect(version?.getAttribute("aria-label")).toBe("App version v0.15.0");
    expect(version?.className).toContain("justify-center");
  });

  it("omits the version label when the control plane version is missing or empty", () => {
    const emptyHost = mountSolid(() => (
      <AppSidebarFooter
        hasSelectedProject={false}
        workerSummary={formatWorkerSummary(null)}
        onOpenTelemetry={() => {}}
        onOpenNotifications={() => {}}
        notificationsEnabled={false}
        canReadActors={false}
        isAdminRoute={false}
        onNavigateAdmin={() => {}}
        onManualClick={() => {}}
        devMode={false}
        seeding={false}
        onSeedDemo={() => {}}
        theme="system"
        onThemeChange={() => {}}
        actor={null}
        controlPlaneVersion="   "
      />
    ));
    expect(emptyHost.querySelector('[data-sidebar-version="true"]')).toBeNull();

    const missingHost = mountSolid(() => (
      <AppSidebarFooter
        hasSelectedProject={false}
        workerSummary={formatWorkerSummary(null)}
        onOpenTelemetry={() => {}}
        onOpenNotifications={() => {}}
        notificationsEnabled={false}
        canReadActors={false}
        isAdminRoute={false}
        onNavigateAdmin={() => {}}
        onManualClick={() => {}}
        devMode={false}
        seeding={false}
        onSeedDemo={() => {}}
        theme="system"
        onThemeChange={() => {}}
        actor={null}
        controlPlaneVersion={null}
      />
    ));
    expect(missingHost.querySelector('[data-sidebar-version="true"]')).toBeNull();
  });
});

describe("workspaceMachine BOARD_EVENT emission", () => {
  it("emits BOARD_EVENT on WS_BOARD_EVENT in idle, debouncingRefresh, and loadingProject", async () => {
    const project = makeProject();
    let resolveLoad: ((value: ProjectDataOutput) => void) | null = null;
    let loadCallCount = 0;

    const testMachine = workspaceMachine.provide({
      actors: {
        bootWorkspace: createAsyncLogic({
          run: async (): Promise<BootWorkspaceOutput> => ({
            devMode: false,
            actor: null,
            projects: [project],
          }),
        }),
        loadProjectData: createAsyncLogic({
          run: async (): Promise<ProjectDataOutput> => {
            loadCallCount += 1;
            if (loadCallCount === 1) {
              return makeProjectData(project);
            }
            return new Promise<ProjectDataOutput>((resolve) => {
              resolveLoad = resolve;
            });
          },
        }),
        projectSocket: createCallbackLogic({
          run: () => () => {},
        }),
      },
    });

    const emitted: WorkspaceMachineEmittedEvent[] = [];
    const actor = createActor(testMachine);
    actor.on("BOARD_EVENT", (ev) => emitted.push(ev));
    actor.start();

    await waitFor(actor, (snap) => snap.matches({ workspace: { ready: "idle" } }));

    const evIdle: BoardEvent = {
      kind: "approval_requested",
      projectId: project.id,
      workItemId: "wi-1",
      gateId: "gate-1",
      gateType: "trust_boundary",
      seq: 1,
      timestamp: "2026-12-29T10:00:00.000Z",
    };
    actor.send({ type: "WS_BOARD_EVENT", event: evIdle });
    expect(actor.getSnapshot().matches({ workspace: { ready: "debouncingRefresh" } })).toBe(true);

    const evDebounce: BoardEvent = {
      kind: "work_item_transitioned",
      projectId: project.id,
      workItemId: "wi-1",
      fromStatus: "in_progress",
      toStatus: "in_review",
      seq: 2,
      timestamp: "2026-12-29T10:00:01.000Z",
    };
    actor.send({ type: "WS_BOARD_EVENT", event: evDebounce });

    // Force immediate transition into loadingProject while second load stays pending
    actor.send({ type: "RESUME_SYNC" });
    expect(actor.getSnapshot().matches({ workspace: { ready: "loadingProject" } })).toBe(true);

    const evLoading: BoardEvent = {
      kind: "worker_disconnected",
      projectId: project.id,
      clientId: "w-1",
      clientName: "worker",
      actorId: "builder-1",
      seq: 3,
      timestamp: "2026-12-29T10:00:02.000Z",
    };
    actor.send({ type: "WS_BOARD_EVENT", event: evLoading });

    expect(emitted).toEqual([
      { type: "BOARD_EVENT", event: evIdle },
      { type: "BOARD_EVENT", event: evDebounce },
      { type: "BOARD_EVENT", event: evLoading },
    ]);

    resolveLoad?.(makeProjectData(project));
    actor.stop();
  });
});
