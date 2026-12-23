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
