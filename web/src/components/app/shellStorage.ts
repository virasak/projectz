import { syncThemeColorMeta, type ThemePreference } from "../../lib/pwa";
import type { BoardViewMode } from "../../router";

export const THEME_STORAGE_KEY = "agent-pm-theme";
export const BOARD_VIEW_STORAGE_KEY = "agent-pm-board-view";

export function readStoredBoardView(): BoardViewMode {
  try {
    const val = window.localStorage.getItem(BOARD_VIEW_STORAGE_KEY);
    if (val === "list" || val === "board") {
      return val;
    }
  } catch {
    // Ignore storage read blocks
  }
  return "board";
}

export function writeStoredBoardView(view: BoardViewMode): void {
  try {
    window.localStorage.setItem(BOARD_VIEW_STORAGE_KEY, view);
  } catch {
    // Ignore storage write blocks
  }
}

export function readStoredTheme(): ThemePreference {
  try {
    const val = window.localStorage.getItem(THEME_STORAGE_KEY);
    if (val === "light" || val === "dark") {
      return val;
    }
  } catch {
    // Ignore storage read blocks
  }
  return "system";
}

export function applyThemePreference(theme: ThemePreference): void {
  syncThemeColorMeta(theme);
  const meta = document.querySelector('meta[name="color-scheme"]');
  if (theme === "system") {
    if (meta) {
      meta.setAttribute("content", "light dark");
    }
    delete document.documentElement.dataset.theme;
    try {
      window.localStorage.removeItem(THEME_STORAGE_KEY);
    } catch {
      // Ignore storage write blocks
    }
    return;
  }

  if (meta) {
    meta.setAttribute("content", theme);
  }
  document.documentElement.dataset.theme = theme;
  try {
    window.localStorage.setItem(THEME_STORAGE_KEY, theme);
  } catch {
    // Ignore storage write blocks
  }
}
