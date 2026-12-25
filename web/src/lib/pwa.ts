import { createSignal, onCleanup } from "solid-js";

export const THEME_COLOR_LIGHT = "#ffffff";
export const THEME_COLOR_DARK = "#111114";

export type ThemePreference = "system" | "light" | "dark";

export function resolveIsDarkTheme(theme: ThemePreference): boolean {
  if (theme === "dark") return true;
  if (theme === "light") return false;
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
    return false;
  }
  return window.matchMedia("(prefers-color-scheme: dark)").matches;
}

export function syncThemeColorMeta(theme: ThemePreference): void {
  if (typeof document === "undefined") return;
  const meta = document.querySelector('meta[name="theme-color"]');
  if (!meta) return;
  meta.setAttribute("content", resolveIsDarkTheme(theme) ? THEME_COLOR_DARK : THEME_COLOR_LIGHT);
}

export function createOnlineSignal(): () => boolean {
  const [isOnline, setIsOnline] = createSignal(
    typeof navigator === "undefined" ? true : navigator.onLine
  );

  if (typeof window !== "undefined") {
    const handleOnline = () => setIsOnline(true);
    const handleOffline = () => setIsOnline(false);

    window.addEventListener("online", handleOnline);
    window.addEventListener("offline", handleOffline);
    onCleanup(() => {
      window.removeEventListener("online", handleOnline);
      window.removeEventListener("offline", handleOffline);
    });
  }

  return isOnline;
}

export function registerAppResumeSync(onResume: () => void, minHiddenMs = 5_000): void {
  if (typeof window === "undefined" || typeof document === "undefined") return;

  let hiddenAt: number | null = document.visibilityState === "hidden" ? Date.now() : null;

  const handleVisibilityChange = () => {
    if (document.visibilityState === "hidden") {
      hiddenAt = Date.now();
      return;
    }
    if (document.visibilityState === "visible") {
      if (hiddenAt !== null && Date.now() - hiddenAt >= minHiddenMs) {
        onResume();
      }
      hiddenAt = null;
    }
  };

  const handleOnline = () => {
    onResume();
  };

  window.addEventListener("online", handleOnline);
  document.addEventListener("visibilitychange", handleVisibilityChange);
  onCleanup(() => {
    window.removeEventListener("online", handleOnline);
    document.removeEventListener("visibilitychange", handleVisibilityChange);
  });
}

export interface ServiceWorkerUpdateController {
  applyUpdate: () => void;
  dispose: () => void;
}

export interface RegisterServiceWorkerUpdatesOptions {
  swUrl?: string;
  enabled?: boolean;
  serviceWorker?: Pick<
    ServiceWorkerContainer,
    "register" | "controller" | "addEventListener" | "removeEventListener"
  >;
  reload?: () => void;
  onUpdateAvailable: (worker: ServiceWorker) => void;
}

const NOOP_CONTROLLER: ServiceWorkerUpdateController = {
  applyUpdate: () => {},
  dispose: () => {},
};

export function registerServiceWorkerUpdates(
  options: RegisterServiceWorkerUpdatesOptions
): ServiceWorkerUpdateController {
  const enabled = options.enabled ?? true;
  const serviceWorker =
    options.serviceWorker ??
    (typeof navigator !== "undefined" && "serviceWorker" in navigator
      ? navigator.serviceWorker
      : undefined);

  if (!enabled || !serviceWorker) {
    return NOOP_CONTROLLER;
  }

  const swUrl = options.swUrl ?? "/sw.js";
  const reload =
    options.reload ??
    (() => {
      if (typeof window !== "undefined") {
        window.location.reload();
      }
    });

  let waitingWorker: ServiceWorker | null = null;
  let awaitingReload = false;
  let hasReloaded = false;
  let disposed = false;
  let registration: ServiceWorkerRegistration | null = null;
  let installingWorker: ServiceWorker | null = null;
  let loadListener: (() => void) | null = null;

  const handleControllerChange = () => {
    if (!awaitingReload || hasReloaded || disposed) return;
    hasReloaded = true;
    reload();
  };

  const notifyWaiting = (worker: ServiceWorker) => {
    if (disposed) return;
    waitingWorker = worker;
    options.onUpdateAvailable(worker);
  };

  const handleStateChange = () => {
    if (disposed || !installingWorker) return;
    if (installingWorker.state === "installed" && serviceWorker.controller) {
      notifyWaiting(installingWorker);
    }
  };

  const watchInstalling = (worker: ServiceWorker) => {
    if (installingWorker) {
      installingWorker.removeEventListener("statechange", handleStateChange);
    }
    installingWorker = worker;
    installingWorker.addEventListener("statechange", handleStateChange);
  };

  const handleUpdateFound = () => {
    if (disposed || !registration?.installing) return;
    watchInstalling(registration.installing);
  };

  const startRegistration = () => {
    if (disposed) return;
    serviceWorker
      .register(swUrl)
      .then((reg) => {
        if (disposed) return;
        registration = reg;
        if (reg.waiting && serviceWorker.controller) {
          notifyWaiting(reg.waiting);
        }
        reg.addEventListener("updatefound", handleUpdateFound);
      })
      .catch(() => {});
  };

  serviceWorker.addEventListener("controllerchange", handleControllerChange);

  if (
    typeof document === "undefined" ||
    typeof window === "undefined" ||
    document.readyState === "complete"
  ) {
    startRegistration();
  } else {
    loadListener = () => {
      loadListener = null;
      startRegistration();
    };
    window.addEventListener("load", loadListener, { once: true });
  }

  return {
    applyUpdate: () => {
      if (disposed || !waitingWorker) return;
      awaitingReload = true;
      waitingWorker.postMessage({ type: "SKIP_WAITING" });
    },
    dispose: () => {
      if (disposed) return;
      disposed = true;
      if (loadListener && typeof window !== "undefined") {
        window.removeEventListener("load", loadListener);
        loadListener = null;
      }
      serviceWorker.removeEventListener("controllerchange", handleControllerChange);
      if (registration) {
        registration.removeEventListener("updatefound", handleUpdateFound);
        registration = null;
      }
      if (installingWorker) {
        installingWorker.removeEventListener("statechange", handleStateChange);
        installingWorker = null;
      }
      waitingWorker = null;
    },
  };
}
