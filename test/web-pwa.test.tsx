import { readFileSync } from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { render } from "@solidjs/web";
import { flush } from "solid-js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PushNotificationPayloadSchema } from "../src/domain/notifications";
import { ServiceWorkerUpdateBanner } from "../web/src/components/ServiceWorkerUpdateBanner";
import { registerServiceWorkerUpdates } from "../web/src/lib/pwa";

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

afterEach(() => {
  while (disposers.length > 0) {
    disposers.pop()?.();
  }
  vi.restoreAllMocks();
});

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 0));
}

interface FakeWindowClient {
  url: string;
  visibilityState?: string;
  focused?: boolean;
  postMessage?: ReturnType<typeof vi.fn>;
  navigate?: ReturnType<typeof vi.fn>;
  focus?: ReturnType<typeof vi.fn>;
}

function createServiceWorkerHarness(options?: {
  cacheKeys?: string[];
  cacheMatch?: (req: { url: string; method: string; mode: string }) => Promise<Response | undefined>;
  cachePut?: (key: unknown, value: unknown) => Promise<void>;
  fetchImpl?: (req: { url: string; method: string; mode: string }) => Promise<Response>;
  clientsList?: FakeWindowClient[];
}) {
  const swPath = path.resolve(process.cwd(), "web", "public", "sw.js");
  const code = readFileSync(swPath, "utf8");

  const listeners = new Map<string, (event: unknown) => void>();
  const cachePut = vi.fn(options?.cachePut ?? (() => Promise.resolve()));
  const cacheAddAll = vi.fn(() => Promise.resolve());
  const cachesOpen = vi.fn(() => Promise.resolve({ addAll: cacheAddAll, put: cachePut }));
  const cachesMatch = vi.fn(options?.cacheMatch ?? (() => Promise.resolve(undefined)));
  const cachesKeys = vi.fn(() => Promise.resolve(options?.cacheKeys ?? []));
  const cachesDelete = vi.fn(() => Promise.resolve(true));
  const skipWaiting = vi.fn();
  const claim = vi.fn(() => Promise.resolve());
  const matchAll = vi.fn(() => Promise.resolve(options?.clientsList ?? []));
  const openWindow = vi.fn(() => Promise.resolve(undefined));
  const showNotification = vi.fn(() => Promise.resolve());
  const fetchMock = vi.fn(
    options?.fetchImpl ?? (() => Promise.resolve(new Response("network-ok", { status: 200 })))
  );

  const selfStub = {
    location: { origin: "https://pm.example.com" },
    skipWaiting,
    clients: { claim, matchAll, openWindow },
    registration: { showNotification },
    addEventListener: (type: string, handler: (event: unknown) => void) => {
      listeners.set(type, handler);
    },
  };

  const context = vm.createContext({
    self: selfStub,
    caches: {
      open: cachesOpen,
      match: cachesMatch,
      keys: cachesKeys,
      delete: cachesDelete,
    },
    fetch: fetchMock,
    URL,
    Response,
  });

  vm.runInContext(code, context, { filename: "sw.js" });

  return {
    cachesOpen,
    cacheAddAll,
    cachePut,
    cachesMatch,
    cachesDelete,
    skipWaiting,
    claim,
    matchAll,
    openWindow,
    showNotification,
    fetchMock,
    async dispatchInstall() {
      const pending: Promise<unknown>[] = [];
      listeners.get("install")?.({
        waitUntil: (promise: Promise<unknown>) => {
          pending.push(promise);
        },
      });
      await Promise.all(pending);
    },
    async dispatchActivate() {
      const pending: Promise<unknown>[] = [];
      listeners.get("activate")?.({
        waitUntil: (promise: Promise<unknown>) => {
          pending.push(promise);
        },
      });
      await Promise.all(pending);
    },
    dispatchMessage(data: unknown) {
      listeners.get("message")?.({ data });
    },
    dispatchFetch(pathname: string, mode = "cors") {
      let responded: Promise<Response> | undefined;
      const respondWith = vi.fn((promise: Promise<Response>) => {
        responded = promise;
      });
      listeners.get("fetch")?.({
        request: {
          url: `https://pm.example.com${pathname}`,
          method: "GET",
          mode,
        },
        respondWith,
      });
      return { respondWith, getResponse: () => responded };
    },
    async dispatchPush(data: unknown) {
      const pending: Promise<unknown>[] = [];
      listeners.get("push")?.({
        data,
        waitUntil: (promise: Promise<unknown>) => {
          pending.push(promise);
        },
      });
      await Promise.all(pending);
    },
    async dispatchNotificationClick(notificationData: unknown) {
      const close = vi.fn();
      const pending: Promise<unknown>[] = [];
      listeners.get("notificationclick")?.({
        notification: {
          data: notificationData,
          close,
        },
        waitUntil: (promise: Promise<unknown>) => {
          pending.push(promise);
        },
      });
      await Promise.all(pending);
      return { close };
    },
  };
}

class FakeEventTarget {
  private readonly handlers = new Map<string, Set<EventListener>>();

  addEventListener(type: string, listener: EventListener): void {
    let set = this.handlers.get(type);
    if (!set) {
      set = new Set();
      this.handlers.set(type, set);
    }
    set.add(listener);
  }

  removeEventListener(type: string, listener: EventListener): void {
    this.handlers.get(type)?.delete(listener);
  }

  dispatch(type: string): void {
    const event = new Event(type);
    for (const handler of this.handlers.get(type) ?? []) {
      handler(event);
    }
  }

  listenerCount(type: string): number {
    return this.handlers.get(type)?.size ?? 0;
  }
}

class FakeServiceWorker extends FakeEventTarget {
  state: ServiceWorkerState;
  postMessage = vi.fn<(message: unknown) => void>();

  constructor(initialState: ServiceWorkerState = "installing") {
    super();
    this.state = initialState;
  }
}

class FakeRegistration extends FakeEventTarget {
  waiting: ServiceWorker | null;
  installing: ServiceWorker | null;

  constructor(init?: { waiting?: FakeServiceWorker | null; installing?: FakeServiceWorker | null }) {
    super();
    this.waiting = (init?.waiting as unknown as ServiceWorker | null) ?? null;
    this.installing = (init?.installing as unknown as ServiceWorker | null) ?? null;
  }
}

class FakeServiceWorkerContainer extends FakeEventTarget {
  controller: ServiceWorker | null;
  register = vi.fn<(scriptURL: string | URL) => Promise<ServiceWorkerRegistration>>();

  constructor(
    registration: FakeRegistration,
    controller: FakeServiceWorker | null = new FakeServiceWorker("activated")
  ) {
    super();
    this.controller = controller as unknown as ServiceWorker | null;
    this.register.mockResolvedValue(registration as unknown as ServiceWorkerRegistration);
  }
}

describe("service worker update and offline behavior", () => {
  it("installs into agent-pm-shell-v5 without calling skipWaiting", async () => {
    const sw = createServiceWorkerHarness();
    await sw.dispatchInstall();

    expect(sw.cachesOpen).toHaveBeenCalledWith("agent-pm-shell-v5");
    expect(sw.cacheAddAll).toHaveBeenCalledWith([
      "/",
      "/manifest.webmanifest",
      "/icons/icon-192.png",
      "/icons/icon.svg",
    ]);
    expect(sw.skipWaiting).not.toHaveBeenCalled();
  });

  it("calls skipWaiting only when receiving a SKIP_WAITING message", () => {
    const sw = createServiceWorkerHarness();

    sw.dispatchMessage({ type: "OTHER" });
    sw.dispatchMessage(null);
    expect(sw.skipWaiting).not.toHaveBeenCalled();

    sw.dispatchMessage({ type: "SKIP_WAITING" });
    expect(sw.skipWaiting).toHaveBeenCalledTimes(1);
  });

  it("clears stale caches while retaining agent-pm-shell-v5 and claiming clients", async () => {
    const sw = createServiceWorkerHarness({
      cacheKeys: ["agent-pm-shell-v2", "agent-pm-shell-v3", "agent-pm-shell-v4", "agent-pm-shell-v5"],
    });
    await sw.dispatchActivate();

    expect(sw.cachesDelete).toHaveBeenCalledWith("agent-pm-shell-v2");
    expect(sw.cachesDelete).toHaveBeenCalledWith("agent-pm-shell-v3");
    expect(sw.cachesDelete).toHaveBeenCalledWith("agent-pm-shell-v4");
    expect(sw.cachesDelete).not.toHaveBeenCalledWith("agent-pm-shell-v5");
    expect(sw.claim).toHaveBeenCalledTimes(1);
  });

  it("continues to bypass /manual and /manual/* without calling respondWith", () => {
    const sw = createServiceWorkerHarness();

    for (const [pathname, mode] of [
      ["/manual", "navigate"],
      ["/manual/", "navigate"],
      ["/manual/index.html", "cors"],
      ["/manual/assets/board-light.png", "no-cors"],
    ] as const) {
      const result = sw.dispatchFetch(pathname, mode);
      expect(result.respondWith).not.toHaveBeenCalled();
    }
  });

  it("serves /assets/* and /icons/* cache-first, caches online misses, and returns 503 offline", async () => {
    const cachedHit = new Response("cached-asset", { status: 200 });
    const hitSw = createServiceWorkerHarness({
      cacheMatch: async () => cachedHit,
    });
    const hitResult = hitSw.dispatchFetch("/assets/app.js");
    expect(await hitResult.getResponse()).toBe(cachedHit);
    expect(hitSw.fetchMock).not.toHaveBeenCalled();

    const missSw = createServiceWorkerHarness({
      cacheMatch: async () => undefined,
      fetchImpl: async () => new Response("fresh-icon", { status: 200 }),
    });
    const missResult = missSw.dispatchFetch("/icons/icon-192.png");
    const missResponse = await missResult.getResponse();
    expect(missResponse?.status).toBe(200);
    expect(await missResponse?.text()).toBe("fresh-icon");
    await flushMicrotasks();
    expect(missSw.cachePut).toHaveBeenCalledTimes(1);

    const offlineSw = createServiceWorkerHarness({
      cacheMatch: async () => undefined,
      fetchImpl: async () => {
        throw new TypeError("Failed to fetch");
      },
    });
    const offlineAsset = await offlineSw.dispatchFetch("/assets/missing.js").getResponse();
    expect(offlineAsset?.status).toBe(503);
    expect(offlineAsset?.statusText).toBe("Service Unavailable");
    expect(offlineAsset?.headers.get("Content-Type")).toBe("text/plain; charset=utf-8");
    expect(await offlineAsset?.text()).toBe("Offline");

    const offlineIcon = await offlineSw.dispatchFetch("/icons/missing.png").getResponse();
    expect(offlineIcon?.status).toBe(503);
  });

  it("swallows cache write failures without unhandled rejections", async () => {
    const rejections: unknown[] = [];
    const onUnhandledRejection = (reason: unknown) => {
      rejections.push(reason);
    };
    process.on("unhandledRejection", onUnhandledRejection);

    try {
      const sw = createServiceWorkerHarness({
        cacheMatch: async () => undefined,
        cachePut: async () => {
          throw new Error("QuotaExceededError");
        },
        fetchImpl: async () => new Response("ok", { status: 200 }),
      });

      const navRes = await sw.dispatchFetch("/", "navigate").getResponse();
      expect(navRes?.status).toBe(200);

      const assetRes = await sw.dispatchFetch("/assets/main.js", "cors").getResponse();
      expect(assetRes?.status).toBe(200);

      await flushMicrotasks();
      expect(rejections).toHaveLength(0);
    } finally {
      process.off("unhandledRejection", onUnhandledRejection);
    }
  });
});

describe("service worker push and notificationclick", () => {
  it("shows OS notification with icon, badge, tag, and sanitized URL when no window is visible and focused", async () => {
    const sw = createServiceWorkerHarness({ clientsList: [] });
    await sw.dispatchPush({
      json: () => ({
        title: "  Approval needed  ",
        body: "PROJZ-60 requires human review",
        tag: "projz:PROJZ-60",
        url: "/tickets/PROJZ-60",
        requireInteraction: true,
        eventId: "evt_1",
        projectKey: "PROJZ",
        itemKey: "PROJZ-60",
        category: "attention",
      }),
    });

    expect(sw.matchAll).toHaveBeenCalledWith({ type: "window", includeUncontrolled: true });
    expect(sw.showNotification).toHaveBeenCalledTimes(1);
    expect(sw.showNotification).toHaveBeenCalledWith("Approval needed", {
      body: "PROJZ-60 requires human review",
      tag: "projz:PROJZ-60",
      icon: "/icons/icon-192.png",
      badge: "/icons/icon-192.png",
      requireInteraction: true,
      data: {
        url: "/tickets/PROJZ-60",
        eventId: "evt_1",
        projectKey: "PROJZ",
        itemKey: "PROJZ-60",
        category: "attention",
      },
    });
  });

  it("suppresses OS notification and posts PUSH_RECEIVED to visible focused same-origin clients", async () => {
    const focusedClient: FakeWindowClient = {
      url: "https://pm.example.com/?project=PROJZ",
      visibilityState: "visible",
      focused: true,
      postMessage: vi.fn(),
    };
    const unfocusedClient: FakeWindowClient = {
      url: "https://pm.example.com/tickets/PROJZ-1",
      visibilityState: "visible",
      focused: false,
      postMessage: vi.fn(),
    };
    const otherOriginClient: FakeWindowClient = {
      url: "https://other.example.com/",
      visibilityState: "visible",
      focused: true,
      postMessage: vi.fn(),
    };
    const sw = createServiceWorkerHarness({
      clientsList: [focusedClient, unfocusedClient, otherOriginClient],
    });

    await sw.dispatchPush({
      json: () => ({
        title: "Work item updated",
        body: "PROJZ-60 moved to in_review",
        tag: "projz:PROJZ-60:state",
        url: "/tickets/PROJZ-60",
        requireInteraction: false,
        eventId: "evt_2",
        projectId: "proj_1",
        projectKey: "PROJZ",
        workItemId: "wi_60",
        itemKey: "PROJZ-60",
        category: "state_change",
        urgency: "normal",
        timestamp: "2026-12-29T22:00:00.000Z",
      }),
    });

    expect(sw.showNotification).not.toHaveBeenCalled();
    expect(focusedClient.postMessage).toHaveBeenCalledTimes(1);
    const sentMessage = (focusedClient.postMessage as ReturnType<typeof vi.fn>).mock.calls[0]?.[0];
    expect(sentMessage).toEqual({
      type: "PUSH_RECEIVED",
      payload: {
        title: "Work item updated",
        body: "PROJZ-60 moved to in_review",
        tag: "projz:PROJZ-60:state",
        url: "/tickets/PROJZ-60",
        requireInteraction: false,
        eventId: "evt_2",
        projectId: "proj_1",
        projectKey: "PROJZ",
        workItemId: "wi_60",
        itemKey: "PROJZ-60",
        category: "state_change",
        urgency: "normal",
        timestamp: "2026-12-29T22:00:00.000Z",
      },
    });
    expect(PushNotificationPayloadSchema.safeParse(sentMessage.payload).success).toBe(true);
    expect(unfocusedClient.postMessage).not.toHaveBeenCalled();
    expect(otherOriginClient.postMessage).not.toHaveBeenCalled();
  });

  it("shows OS notification when window is visible but unfocused or on another origin", async () => {
    const unfocusedSameOrigin = createServiceWorkerHarness({
      clientsList: [
        {
          url: "https://pm.example.com/",
          visibilityState: "visible",
          focused: false,
          postMessage: vi.fn(),
        },
      ],
    });
    await unfocusedSameOrigin.dispatchPush({
      json: () => ({ title: "Unfocused alert", url: "/?tab=inbox" }),
    });
    expect(unfocusedSameOrigin.showNotification).toHaveBeenCalledTimes(1);

    const focusedCrossOrigin = createServiceWorkerHarness({
      clientsList: [
        {
          url: "https://evil.test/",
          visibilityState: "visible",
          focused: true,
          postMessage: vi.fn(),
        },
      ],
    });
    await focusedCrossOrigin.dispatchPush({
      json: () => ({ title: "Cross-origin alert", url: "/?tab=inbox" }),
    });
    expect(focusedCrossOrigin.showNotification).toHaveBeenCalledTimes(1);
  });

  it("handles missing or invalid JSON payloads safely and sanitizes unsafe URLs", async () => {
    const missingDataSw = createServiceWorkerHarness();
    await missingDataSw.dispatchPush(undefined);
    expect(missingDataSw.showNotification).toHaveBeenCalledWith("ProjectZ", {
      body: "",
      tag: "projz:notification",
      icon: "/icons/icon-192.png",
      badge: "/icons/icon-192.png",
      requireInteraction: false,
      data: {
        url: "/",
        eventId: expect.stringMatching(/^sw:projz:notification:/),
        projectKey: "PROJZ",
        itemKey: null,
        category: "state_change",
      },
    });

    const plainTextSw = createServiceWorkerHarness();
    await plainTextSw.dispatchPush({
      json: () => {
        throw new SyntaxError("Unexpected token");
      },
      text: () => "Plain text fallback",
    });
    expect(plainTextSw.showNotification).toHaveBeenCalledWith(
      "ProjectZ",
      expect.objectContaining({
        body: "Plain text fallback",
        data: expect.objectContaining({ url: "/" }),
      })
    );

    const unsafeUrls = [
      "https://evil.test/phish",
      "//evil.test/phish",
      "/\\evil",
      "/tickets/PROJZ-1\nHeader: bad",
      "/tickets/PROJZ-1\x7f",
      "tickets/PROJZ-1",
      "",
    ];
    for (const unsafeUrl of unsafeUrls) {
      const sw = createServiceWorkerHarness();
      await sw.dispatchPush({
        json: () => ({ title: "Unsafe URL test", url: unsafeUrl }),
      });
      expect(sw.showNotification).toHaveBeenCalledWith(
        "Unsafe URL test",
        expect.objectContaining({
          data: expect.objectContaining({ url: "/" }),
        })
      );
    }
  });

  it("notificationclick closes, navigates and focuses an existing same-origin client", async () => {
    const crossOrigin: FakeWindowClient = {
      url: "https://other.example.com/",
      navigate: vi.fn(() => Promise.resolve()),
      focus: vi.fn(() => Promise.resolve()),
    };
    const sameOrigin: FakeWindowClient = {
      url: "https://pm.example.com/",
      navigate: vi.fn(() => Promise.resolve()),
      focus: vi.fn(() => Promise.resolve()),
    };
    const sw = createServiceWorkerHarness({
      clientsList: [crossOrigin, sameOrigin],
    });

    const { close } = await sw.dispatchNotificationClick({ url: "/tickets/PROJZ-60" });
    expect(close).toHaveBeenCalledTimes(1);
    expect(crossOrigin.navigate).not.toHaveBeenCalled();
    expect(crossOrigin.focus).not.toHaveBeenCalled();
    expect(sameOrigin.navigate).toHaveBeenCalledWith("https://pm.example.com/tickets/PROJZ-60");
    expect(sameOrigin.focus).toHaveBeenCalledTimes(1);
    expect(sw.openWindow).not.toHaveBeenCalled();
  });

  it("notificationclick opens a new window when no same-origin client exists and sanitizes unsafe URLs", async () => {
    const crossOriginOnly = createServiceWorkerHarness({
      clientsList: [
        {
          url: "https://other.example.com/",
          navigate: vi.fn(() => Promise.resolve()),
          focus: vi.fn(() => Promise.resolve()),
        },
      ],
    });
    const first = await crossOriginOnly.dispatchNotificationClick({ url: "/?tab=inbox" });
    expect(first.close).toHaveBeenCalledTimes(1);
    expect(crossOriginOnly.openWindow).toHaveBeenCalledWith("https://pm.example.com/?tab=inbox");

    const unsafeSw = createServiceWorkerHarness({ clientsList: [] });
    const second = await unsafeSw.dispatchNotificationClick({ url: "https://evil.test" });
    expect(second.close).toHaveBeenCalledTimes(1);
    expect(unsafeSw.openWindow).toHaveBeenCalledWith("https://pm.example.com/");
  });
});

describe("PWA manifest theme alignment", () => {
  it("aligns background_color and theme_color with web/index.html light default", () => {
    const manifestPath = path.resolve(process.cwd(), "web", "public", "manifest.webmanifest");
    const indexPath = path.resolve(process.cwd(), "web", "index.html");
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as {
      background_color: string;
      theme_color: string;
    };
    const html = readFileSync(indexPath, "utf8");

    expect(manifest.background_color).toBe("#ffffff");
    expect(manifest.theme_color).toBe("#ffffff");
    expect(html).toContain('<meta name="theme-color" content="#ffffff" />');
  });
});

describe("registerServiceWorkerUpdates", () => {
  it("notifies immediately when a waiting worker exists and controller is present", async () => {
    const waiting = new FakeServiceWorker("installed");
    const registration = new FakeRegistration({ waiting });
    const container = new FakeServiceWorkerContainer(registration);
    const onUpdateAvailable = vi.fn();

    const controller = registerServiceWorkerUpdates({
      serviceWorker: container as unknown as ServiceWorkerContainer,
      onUpdateAvailable,
    });
    await flushMicrotasks();

    expect(container.register).toHaveBeenCalledWith("/sw.js");
    expect(onUpdateAvailable).toHaveBeenCalledTimes(1);
    expect(onUpdateAvailable).toHaveBeenCalledWith(waiting);
    controller.dispose();
  });

  it("does not notify when there is no active controller", async () => {
    const waiting = new FakeServiceWorker("installed");
    const installing = new FakeServiceWorker("installing");
    const registration = new FakeRegistration({ waiting, installing });
    const container = new FakeServiceWorkerContainer(registration, null);
    const onUpdateAvailable = vi.fn();

    const controller = registerServiceWorkerUpdates({
      serviceWorker: container as unknown as ServiceWorkerContainer,
      onUpdateAvailable,
    });
    await flushMicrotasks();

    registration.dispatch("updatefound");
    installing.state = "installed";
    installing.dispatch("statechange");

    expect(onUpdateAvailable).not.toHaveBeenCalled();
    controller.dispose();
  });

  it("notifies when updatefound installs a new worker while controlled", async () => {
    const installing = new FakeServiceWorker("installing");
    const registration = new FakeRegistration({ installing });
    const container = new FakeServiceWorkerContainer(registration);
    const onUpdateAvailable = vi.fn();

    const controller = registerServiceWorkerUpdates({
      serviceWorker: container as unknown as ServiceWorkerContainer,
      onUpdateAvailable,
    });
    await flushMicrotasks();

    registration.dispatch("updatefound");
    expect(onUpdateAvailable).not.toHaveBeenCalled();

    installing.state = "installed";
    installing.dispatch("statechange");

    expect(onUpdateAvailable).toHaveBeenCalledTimes(1);
    expect(onUpdateAvailable).toHaveBeenCalledWith(installing);
    controller.dispose();
  });

  it("posts SKIP_WAITING on applyUpdate and reloads once on controllerchange", async () => {
    const waiting = new FakeServiceWorker("installed");
    const registration = new FakeRegistration({ waiting });
    const container = new FakeServiceWorkerContainer(registration);
    const reload = vi.fn();

    const controller = registerServiceWorkerUpdates({
      serviceWorker: container as unknown as ServiceWorkerContainer,
      reload,
      onUpdateAvailable: () => {},
    });
    await flushMicrotasks();

    controller.applyUpdate();
    expect(waiting.postMessage).toHaveBeenCalledWith({ type: "SKIP_WAITING" });

    container.dispatch("controllerchange");
    container.dispatch("controllerchange");
    expect(reload).toHaveBeenCalledTimes(1);
    controller.dispose();
  });

  it("does not reload on controllerchange when applyUpdate was not called", async () => {
    const waiting = new FakeServiceWorker("installed");
    const registration = new FakeRegistration({ waiting });
    const container = new FakeServiceWorkerContainer(registration);
    const reload = vi.fn();

    const controller = registerServiceWorkerUpdates({
      serviceWorker: container as unknown as ServiceWorkerContainer,
      reload,
      onUpdateAvailable: () => {},
    });
    await flushMicrotasks();

    container.dispatch("controllerchange");
    expect(reload).not.toHaveBeenCalled();
    controller.dispose();
  });

  it("detaches listeners and ignores subsequent updates after dispose", async () => {
    const installing = new FakeServiceWorker("installing");
    const registration = new FakeRegistration({ installing });
    const container = new FakeServiceWorkerContainer(registration);
    const onUpdateAvailable = vi.fn();
    const reload = vi.fn();

    const controller = registerServiceWorkerUpdates({
      serviceWorker: container as unknown as ServiceWorkerContainer,
      reload,
      onUpdateAvailable,
    });
    await flushMicrotasks();

    registration.dispatch("updatefound");
    expect(container.listenerCount("controllerchange")).toBe(1);
    expect(registration.listenerCount("updatefound")).toBe(1);
    expect(installing.listenerCount("statechange")).toBe(1);

    controller.dispose();
    expect(container.listenerCount("controllerchange")).toBe(0);
    expect(registration.listenerCount("updatefound")).toBe(0);
    expect(installing.listenerCount("statechange")).toBe(0);

    installing.state = "installed";
    installing.dispatch("statechange");
    container.dispatch("controllerchange");
    expect(onUpdateAvailable).not.toHaveBeenCalled();
    expect(reload).not.toHaveBeenCalled();
  });

  it("waits for window load when document is not yet complete and registers immediately when complete", async () => {
    const readyStateSpy = vi.spyOn(document, "readyState", "get");
    const registration = new FakeRegistration();
    const deferredContainer = new FakeServiceWorkerContainer(registration);

    readyStateSpy.mockReturnValue("loading");
    const deferredController = registerServiceWorkerUpdates({
      serviceWorker: deferredContainer as unknown as ServiceWorkerContainer,
      onUpdateAvailable: () => {},
    });
    expect(deferredContainer.register).not.toHaveBeenCalled();

    window.dispatchEvent(new Event("load"));
    await flushMicrotasks();
    expect(deferredContainer.register).toHaveBeenCalledTimes(1);
    deferredController.dispose();

    const immediateContainer = new FakeServiceWorkerContainer(registration);
    readyStateSpy.mockReturnValue("complete");
    const immediateController = registerServiceWorkerUpdates({
      serviceWorker: immediateContainer as unknown as ServiceWorkerContainer,
      onUpdateAvailable: () => {},
    });
    expect(immediateContainer.register).toHaveBeenCalledTimes(1);
    immediateController.dispose();
  });
});

describe("ServiceWorkerUpdateBanner", () => {
  it("renders status banner and invokes reload and dismiss callbacks", () => {
    const onReload = vi.fn();
    const onDismiss = vi.fn();

    const host = mountSolid(() => (
      <ServiceWorkerUpdateBanner onReload={onReload} onDismiss={onDismiss} />
    ));
    flush();

    const banner = host.querySelector('[data-sw-update-banner="true"]');
    expect(banner).not.toBeNull();
    expect(banner?.getAttribute("role")).toBe("status");
    expect(banner?.getAttribute("aria-live")).toBe("polite");
    expect(banner?.textContent).toContain("A new version of Agent PM is available.");

    const buttons = Array.from(host.querySelectorAll("button"));
    const reloadButton = buttons.find((btn) => btn.textContent?.includes("Reload to update"));
    const dismissButton = buttons.find((btn) => btn.textContent?.includes("Dismiss"));
    expect(reloadButton).toBeDefined();
    expect(dismissButton).toBeDefined();

    reloadButton?.click();
    dismissButton?.click();
    expect(onReload).toHaveBeenCalledTimes(1);
    expect(onDismiss).toHaveBeenCalledTimes(1);
  });
});
