import { readFileSync } from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { render } from "@solidjs/web";
import { flush } from "solid-js";
import { afterEach, describe, expect, it, vi } from "vitest";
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

function createServiceWorkerHarness(options?: {
  cacheKeys?: string[];
  cacheMatch?: (req: { url: string; method: string; mode: string }) => Promise<Response | undefined>;
  cachePut?: (key: unknown, value: unknown) => Promise<void>;
  fetchImpl?: (req: { url: string; method: string; mode: string }) => Promise<Response>;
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
  const fetchMock = vi.fn(
    options?.fetchImpl ?? (() => Promise.resolve(new Response("network-ok", { status: 200 })))
  );

  const selfStub = {
    location: { origin: "https://pm.example.com" },
    skipWaiting,
    clients: { claim },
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
  it("installs into agent-pm-shell-v4 without calling skipWaiting", async () => {
    const sw = createServiceWorkerHarness();
    await sw.dispatchInstall();

    expect(sw.cachesOpen).toHaveBeenCalledWith("agent-pm-shell-v4");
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

  it("clears stale caches while retaining agent-pm-shell-v4 and claiming clients", async () => {
    const sw = createServiceWorkerHarness({
      cacheKeys: ["agent-pm-shell-v2", "agent-pm-shell-v3", "agent-pm-shell-v4"],
    });
    await sw.dispatchActivate();

    expect(sw.cachesDelete).toHaveBeenCalledWith("agent-pm-shell-v2");
    expect(sw.cachesDelete).toHaveBeenCalledWith("agent-pm-shell-v3");
    expect(sw.cachesDelete).not.toHaveBeenCalledWith("agent-pm-shell-v4");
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
