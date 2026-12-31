import type { JSX } from "@solidjs/web";
import { createEffect, createSignal, onCleanup, Show } from "solid-js";
import { Button } from "./ui/Button";
import { cx } from "./ui/classes";
import { X } from "./ui/icons";
import { type TabNavItem, TabsNavList } from "./ui/Tabs";

export const SIDEBAR_OPEN_STORAGE_KEY = "agent-pm-sidebar-open";
export const DESKTOP_SIDEBAR_MEDIA_QUERY = "(min-width: 1024px)";

const FOCUSABLE_SELECTOR = [
  "a[href]",
  "area[href]",
  "button:not([disabled])",
  "input:not([disabled]):not([type='hidden'])",
  "select:not([disabled])",
  "textarea:not([disabled])",
  "summary",
  "[contenteditable]:not([contenteditable='false'])",
  "[tabindex]:not([tabindex='-1'])",
].join(",");

function isElementFocusable(el: HTMLElement): boolean {
  if (
    el.hidden ||
    el.hasAttribute("disabled") ||
    el.getAttribute("aria-disabled") === "true" ||
    el.getAttribute("aria-hidden") === "true" ||
    el.hasAttribute("inert") ||
    el.tabIndex < 0
  ) {
    return false;
  }
  if (el.closest("[hidden], [inert], [aria-hidden='true'], fieldset[disabled]")) {
    return false;
  }
  const style = window.getComputedStyle(el);
  return style.display !== "none" && style.visibility !== "hidden";
}

function getFocusableElements(container: HTMLElement): HTMLElement[] {
  return Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter(
    isElementFocusable
  );
}

export function readStoredSidebarOpen(): boolean {
  try {
    const val = window.localStorage.getItem(SIDEBAR_OPEN_STORAGE_KEY);
    if (val === "false") {
      return false;
    }
    if (val === "true") {
      return true;
    }
  } catch {
    // Ignore storage read blocks
  }
  return true;
}

export function writeStoredSidebarOpen(open: boolean): void {
  try {
    window.localStorage.setItem(SIDEBAR_OPEN_STORAGE_KEY, String(open));
  } catch {
    // Ignore storage write blocks
  }
}

export function readIsDesktopViewport(): boolean {
  if (typeof window === "undefined") {
    return true;
  }
  if (typeof window.matchMedia === "function") {
    return window.matchMedia(DESKTOP_SIDEBAR_MEDIA_QUERY).matches;
  }
  return window.innerWidth >= 1024;
}

export function createDesktopViewportSignal(
  onChange?: (isDesktop: boolean) => void
): () => boolean {
  const mediaQuery =
    typeof window !== "undefined" && typeof window.matchMedia === "function"
      ? window.matchMedia(DESKTOP_SIDEBAR_MEDIA_QUERY)
      : null;

  const [isDesktop, setIsDesktop] = createSignal<boolean>(
    mediaQuery ? mediaQuery.matches : readIsDesktopViewport()
  );

  if (mediaQuery) {
    const handleChange = (event: MediaQueryListEvent) => {
      setIsDesktop(event.matches);
      onChange?.(event.matches);
    };
    mediaQuery.addEventListener("change", handleChange);
    onCleanup(() => {
      mediaQuery.removeEventListener("change", handleChange);
    });
  } else if (typeof window !== "undefined") {
    const handleResize = () => {
      const next = window.innerWidth >= 1024;
      setIsDesktop(next);
      onChange?.(next);
    };
    window.addEventListener("resize", handleResize);
    onCleanup(() => {
      window.removeEventListener("resize", handleResize);
    });
  }

  return isDesktop;
}

export interface ProjectSidebarProps<T extends string> {
  id: string;
  items: readonly TabNavItem<T>[];
  isDesktop: boolean;
  open: boolean;
  projectLabel?: string | null;
  footer?: JSX.Element;
  onCloseMobile: (options?: { restoreFocus?: boolean }) => void;
  onItemSelect?: (value: T) => void;
}

export function ProjectSidebar<T extends string>(props: ProjectSidebarProps<T>) {
  let closeButtonRef: HTMLButtonElement | undefined;
  let dialogRef: HTMLDivElement | undefined;
  let touchStartX = 0;
  let touchStartY = 0;
  let touchStartTime = 0;
  let trackingTouch = false;
  let lockedAxis: "horizontal" | "vertical" | null = null;
  const [swipeOffset, setSwipeOffset] = createSignal<number>(0);
  const [isSwiping, setIsSwiping] = createSignal<boolean>(false);

  const isMobileDrawerOpen = () => !props.isDesktop && props.open;
  const isMobileClosed = () => !props.isDesktop && !props.open;
  const isDesktopCollapsed = () => props.isDesktop && !props.open;
  const sidebarState = () => {
    if (!props.isDesktop) {
      return props.open ? "open" : "closed";
    }
    return props.open ? "open" : "collapsed";
  };

  const resetSwipeState = () => {
    trackingTouch = false;
    lockedAxis = null;
    setSwipeOffset(0);
    setIsSwiping(false);
  };

  const handleTouchStart = (event: TouchEvent) => {
    if (!isMobileDrawerOpen() || event.touches.length !== 1) {
      return;
    }
    const touch = event.touches[0];
    if (!touch) {
      return;
    }
    touchStartX = touch.clientX;
    touchStartY = touch.clientY;
    touchStartTime = Date.now();
    trackingTouch = true;
    lockedAxis = null;
  };

  const handleTouchMove = (event: TouchEvent) => {
    if (!trackingTouch || !isMobileDrawerOpen() || event.touches.length !== 1) {
      return;
    }
    const touch = event.touches[0];
    if (!touch) {
      return;
    }
    const dx = touch.clientX - touchStartX;
    const dy = touch.clientY - touchStartY;

    if (lockedAxis === null) {
      if (Math.abs(dx) <= 6 && Math.abs(dy) <= 6) {
        return;
      }
      if (dx < 0 && Math.abs(dx) > Math.abs(dy)) {
        lockedAxis = "horizontal";
        setIsSwiping(true);
      } else {
        lockedAxis = "vertical";
        trackingTouch = false;
        return;
      }
    }

    if (lockedAxis === "horizontal") {
      setSwipeOffset(Math.max(-280, Math.min(0, dx)));
    }
  };

  const handleTouchEnd = () => {
    if (!trackingTouch && !isSwiping()) {
      return;
    }
    const offset = swipeOffset();
    const elapsed = Math.max(1, Date.now() - touchStartTime);
    const velocity = Math.abs(offset) / elapsed;
    const shouldDismiss = isSwiping() && (offset < -72 || (offset < -36 && velocity > 0.4));
    resetSwipeState();
    if (shouldDismiss) {
      props.onCloseMobile({ restoreFocus: true });
    }
  };

  const handleTouchCancel = () => {
    resetSwipeState();
  };

  createEffect(isMobileDrawerOpen, (drawerOpen) => {
    if (!drawerOpen) {
      resetSwipeState();
      return;
    }

    let cancelled = false;
    queueMicrotask(() => {
      if (!cancelled) {
        (closeButtonRef ?? dialogRef)?.focus({ preventScroll: true });
      }
    });

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        props.onCloseMobile({ restoreFocus: true });
        return;
      }

      if (event.key !== "Tab" || event.altKey || event.ctrlKey || event.metaKey || !dialogRef) {
        return;
      }

      const focusables = getFocusableElements(dialogRef);
      if (focusables.length === 0) {
        event.preventDefault();
        dialogRef.focus({ preventScroll: true });
        return;
      }

      const first = focusables[0];
      const last = focusables[focusables.length - 1];
      if (!first || !last) {
        return;
      }

      const active = document.activeElement;
      const isInside = active instanceof HTMLElement && dialogRef.contains(active);

      if (event.shiftKey) {
        if (!isInside || active === first || active === dialogRef) {
          event.preventDefault();
          last.focus({ preventScroll: true });
        }
      } else if (!isInside || active === last) {
        event.preventDefault();
        first.focus({ preventScroll: true });
      }
    };

    document.addEventListener("keydown", handleKeyDown);
    return () => {
      cancelled = true;
      document.removeEventListener("keydown", handleKeyDown);
    };
  });

  return (
    <>
      <Show when={isMobileDrawerOpen()}>
        <div
          data-sidebar-backdrop="true"
          class="fixed inset-0 z-60 bg-zinc-950/55 backdrop-blur-[2px] transition-opacity duration-150"
          aria-hidden="true"
          onClick={() => props.onCloseMobile({ restoreFocus: true })}
        />
      </Show>

      <aside
        id={props.id}
        data-sidebar-mode={props.isDesktop ? "desktop" : "mobile"}
        data-state={sidebarState()}
        aria-label="Project navigation"
        aria-hidden={isMobileClosed() ? "true" : undefined}
        inert={isMobileClosed() || undefined}
        onTouchStart={handleTouchStart}
        onTouchMove={handleTouchMove}
        onTouchEnd={handleTouchEnd}
        onTouchCancel={handleTouchCancel}
        style={
          !props.isDesktop && isSwiping()
            ? { transform: `translateX(${swipeOffset()}px)` }
            : undefined
        }
        class={cx(
          "bg-surface text-text-primary",
          props.isDesktop
            ? cx(
                "relative shrink-0 border-r border-border-subtle transition-[width] duration-200 ease-out",
                props.open ? "w-60 overflow-x-clip" : "w-14 overflow-x-hidden"
              )
            : cx(
                "fixed inset-y-0 left-0 z-70 w-64 max-w-[85vw] border-r border-border-subtle shadow-2xl",
                isSwiping() ? "transition-none" : "transition-transform duration-200 ease-out",
                props.open
                  ? "translate-x-0 visible"
                  : "-translate-x-full invisible pointer-events-none"
              )
        )}
      >
        <Show
          when={isMobileDrawerOpen()}
          fallback={
            <div
              class={cx(
                "flex flex-col gap-3",
                props.isDesktop
                  ? cx(
                      "sticky top-14 h-[calc(100dvh-3.5rem)] w-full overflow-y-auto",
                      isDesktopCollapsed() ? "px-1.5 py-3" : "p-3"
                    )
                  : "h-dvh w-full overflow-y-auto overscroll-contain p-3"
              )}
            >
              <Show when={props.isDesktop}>
                <div
                  class={cx(
                    "px-2.5 pt-1 text-[11px] font-semibold uppercase tracking-wider text-text-muted",
                    isDesktopCollapsed() && "sr-only"
                  )}
                >
                  {props.projectLabel ? `${props.projectLabel} Workspace` : "Workspace"}
                </div>
              </Show>

              <nav aria-label="Primary">
                <TabsNavList
                  orientation="vertical"
                  ariaLabel="Control plane sections"
                  items={props.items}
                  iconOnly={isDesktopCollapsed()}
                  onItemClick={props.onItemSelect}
                />
              </nav>

              <Show when={props.footer}>
                {(footer) => (
                  <div
                    data-sidebar-footer="true"
                    class="mt-auto shrink-0 border-t border-border-subtle pt-3"
                  >
                    {footer()}
                  </div>
                )}
              </Show>
            </div>
          }
        >
          <div
            ref={(el) => {
              dialogRef = el;
            }}
            role="dialog"
            aria-modal="true"
            aria-label="Project navigation"
            tabindex={-1}
            class="flex h-dvh w-full flex-col gap-3 overflow-y-auto overscroll-contain pt-[max(0.75rem,env(safe-area-inset-top,0px))] pb-[max(0.75rem,env(safe-area-inset-bottom,0px))] pl-[max(0.75rem,env(safe-area-inset-left,0px))] pr-3"
          >
            <div class="flex items-center justify-between gap-2 border-b border-border-subtle pb-2.5">
              <span class="truncate text-xs font-semibold uppercase tracking-wider text-text-muted">
                {props.projectLabel ? `${props.projectLabel} Workspace` : "Navigation"}
              </span>
              <Button
                ref={(el) => {
                  closeButtonRef = el;
                }}
                variant="ghost"
                size="sm"
                data-icon-button="true"
                class="h-8 w-8 px-0"
                aria-label="Close navigation sidebar"
                onClick={() => props.onCloseMobile({ restoreFocus: true })}
              >
                <X class="size-4 shrink-0" aria-hidden="true" />
              </Button>
            </div>

            <nav aria-label="Primary">
              <TabsNavList
                orientation="vertical"
                ariaLabel="Control plane sections"
                items={props.items}
                onItemClick={props.onItemSelect}
              />
            </nav>

            <Show when={props.footer}>
              {(footer) => (
                <div
                  data-sidebar-footer="true"
                  class="mt-auto shrink-0 border-t border-border-subtle pt-3"
                >
                  {footer()}
                </div>
              )}
            </Show>
          </div>
        </Show>
      </aside>
    </>
  );
}
