import type { JSX } from "@solidjs/web";
import type { DialogFinalFocus } from "@ui-sdk/solid/dialog";
import { createEffect, createMemo, createSignal, For, onCleanup, Show } from "solid-js";
import type { WorkItemDetail, WorkItemMediaRecord } from "../../api";
import { isSafeLinkUrl } from "../../router";
import { PILL_NEUTRAL } from "../StatusBadge";
import { Button } from "../ui/Button";
import { cx } from "../ui/classes";
import { Dialog } from "../ui/Dialog";
import { ChevronLeft, ChevronRight, ExternalLink } from "../ui/icons";
import { type MediaStepDirection, stepMediaIndex } from "./mediaViewer";

export interface MediaLightboxDialogProps {
  media: WorkItemDetail["media"];
  activeIndex: number;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSelectMediaId: (id: string) => void;
  finalFocus?: DialogFinalFocus;
}

function mediaKey(item: WorkItemMediaRecord): string {
  return `${item.id}:${item.url}`;
}

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) {
    return false;
  }
  const tag = target.tagName;
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || target.isContentEditable;
}

export function MediaLightboxDialog(props: MediaLightboxDialogProps) {
  const [failedKey, setFailedKey] = createSignal<string | null>(null);
  const [announcement, setAnnouncement] = createSignal("");
  const thumbRefs = new Map<string, HTMLButtonElement>();
  let prevButtonEl: HTMLButtonElement | undefined;
  let nextButtonEl: HTMLButtonElement | undefined;

  const activeItem = createMemo(() => {
    const idx = props.activeIndex;
    if (idx < 0 || idx >= props.media.length) {
      return null;
    }
    return props.media[idx] ?? null;
  });

  const activeMediaKey = createMemo(() => {
    const item = activeItem();
    return item ? mediaKey(item) : null;
  });

  const pairBadge = createMemo(() => {
    const item = activeItem();
    return item ? [item.pairGroup, item.pairRole].filter(Boolean).join(" · ") : "";
  });

  const hasMultiple = () => props.media.length > 1;

  // Reset image error state when the active item or its URL changes so returning retries cleanly.
  createEffect(activeMediaKey, () => {
    setFailedKey(null);
  });

  createEffect(
    () => (props.open ? (activeItem()?.id ?? null) : null),
    (id) => {
      if (!id) {
        return;
      }
      const btn = thumbRefs.get(id);
      if (!btn || typeof btn.scrollIntoView !== "function") {
        return;
      }
      const prefersReduced =
        typeof window !== "undefined" &&
        typeof window.matchMedia === "function" &&
        window.matchMedia("(prefers-reduced-motion: reduce)").matches;
      btn.scrollIntoView({
        behavior: prefersReduced ? "auto" : "smooth",
        block: "nearest",
        inline: "center",
      });
    }
  );

  createEffect(
    () => props.open,
    (open) => {
      if (!open) {
        setAnnouncement("");
      }
    }
  );

  const navigateToIndex = (nextIndex: number, focusRescueSource?: "prev" | "next") => {
    const total = props.media.length;
    if (total === 0 || nextIndex < 0 || nextIndex >= total || nextIndex === props.activeIndex) {
      return;
    }
    const target = props.media[nextIndex];
    if (!target) {
      return;
    }
    props.onSelectMediaId(target.id);
    setAnnouncement(`Screenshot ${nextIndex + 1} of ${total}: ${target.label}`);
    if (
      focusRescueSource === "prev" &&
      nextIndex === 0 &&
      document.activeElement === prevButtonEl
    ) {
      nextButtonEl?.focus();
    } else if (
      focusRescueSource === "next" &&
      nextIndex === total - 1 &&
      document.activeElement === nextButtonEl
    ) {
      prevButtonEl?.focus();
    }
  };

  const handleKeyDown: JSX.EventHandler<HTMLDivElement, KeyboardEvent> = (event) => {
    if (!props.open || props.media.length <= 1) {
      return;
    }
    if (event.metaKey || event.ctrlKey || event.altKey) {
      return;
    }
    if (isEditableTarget(event.target)) {
      return;
    }
    let direction: MediaStepDirection;
    switch (event.key) {
      case "ArrowLeft":
        direction = "prev";
        break;
      case "ArrowRight":
        direction = "next";
        break;
      case "Home":
        direction = "home";
        break;
      case "End":
        direction = "end";
        break;
      default:
        return;
    }
    event.preventDefault();
    navigateToIndex(stepMediaIndex(props.activeIndex, props.media.length, direction));
  };

  return (
    <Dialog
      open={props.open}
      onOpenChange={(next) => props.onOpenChange(next)}
      backdropClass="z-100"
      class="z-110 w-[min(1040px,calc(100vw-2rem))] max-h-[min(92dvh,960px)] max-sm:w-full max-sm:max-h-[94dvh]"
      finalFocus={props.finalFocus}
      onKeyDown={handleKeyDown}
      headerMeta={
        <Show when={activeItem()}>
          <div class="flex flex-wrap items-center gap-1.5">
            <span class={cx(PILL_NEUTRAL, "font-mono tabular-nums")}>
              {props.activeIndex + 1} / {props.media.length}
            </span>
            <Show when={pairBadge()}>
              {(badge) => <span class={cx(PILL_NEUTRAL, "font-mono")}>{badge()}</span>}
            </Show>
          </div>
        </Show>
      }
      title={activeItem()?.label ?? "Screenshot viewer"}
      footer={
        <div class="flex w-full items-center justify-between gap-3">
          <span class="hidden text-xs text-text-muted sm:inline">
            {hasMultiple() ? "← / → to navigate · Esc to close" : "Esc to close"}
          </span>
          <Show when={activeItem()}>
            {(item) => (
              <Show when={isSafeLinkUrl(item().url)}>
                <a
                  href={item().url}
                  target="_blank"
                  rel="noopener noreferrer"
                  class="ml-auto inline-flex min-h-9 items-center gap-1.5 rounded-md border border-border-subtle bg-surface px-3 text-xs font-medium text-text-primary transition-colors hover:border-border-strong hover:bg-surface-muted focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring"
                >
                  <span>Open in new tab</span>
                  <ExternalLink class="size-3.5 shrink-0" aria-hidden="true" />
                </a>
              </Show>
            )}
          </Show>
        </div>
      }
    >
      <p class="sr-only" role="status" aria-live="polite">
        {announcement()}
      </p>

      <Show when={activeItem()}>
        {(item) => (
          <>
            <div class="flex h-[min(56dvh,560px)] min-h-48 w-full items-center justify-center overflow-hidden rounded-lg border border-border-subtle bg-surface-muted p-2 max-sm:h-[min(46dvh,380px)]">
              <Show
                when={failedKey() !== mediaKey(item())}
                fallback={
                  <div class="flex flex-col items-center justify-center gap-1 px-4 text-center text-sm text-text-muted">
                    <span class="font-medium text-text-secondary">Unable to load image</span>
                    <span class="text-xs">
                      Use Open in new tab below to inspect the source file.
                    </span>
                  </div>
                }
              >
                <img
                  src={item().url}
                  alt={item().label}
                  class="max-h-full max-w-full rounded object-contain"
                  onError={() => setFailedKey(mediaKey(item()))}
                />
              </Show>
            </div>

            <Show when={hasMultiple()}>
              <div class="flex items-center justify-between gap-3">
                <Button
                  ref={(el) => {
                    prevButtonEl = el;
                  }}
                  variant="default"
                  size="sm"
                  class="min-h-11 min-w-11 sm:min-h-9 sm:min-w-9"
                  aria-label="Previous screenshot"
                  disabled={props.activeIndex <= 0}
                  onClick={() =>
                    navigateToIndex(
                      stepMediaIndex(props.activeIndex, props.media.length, "prev"),
                      "prev"
                    )
                  }
                >
                  <ChevronLeft class="size-4 shrink-0" aria-hidden="true" />
                  <span>Previous</span>
                </Button>
                <span class="font-mono text-xs tabular-nums text-text-muted">
                  {props.activeIndex + 1} / {props.media.length}
                </span>
                <Button
                  ref={(el) => {
                    nextButtonEl = el;
                  }}
                  variant="default"
                  size="sm"
                  class="min-h-11 min-w-11 sm:min-h-9 sm:min-w-9"
                  aria-label="Next screenshot"
                  disabled={props.activeIndex >= props.media.length - 1}
                  onClick={() =>
                    navigateToIndex(
                      stepMediaIndex(props.activeIndex, props.media.length, "next"),
                      "next"
                    )
                  }
                >
                  <span>Next</span>
                  <ChevronRight class="size-4 shrink-0" aria-hidden="true" />
                </Button>
              </div>

              <nav
                aria-label="Choose a screenshot"
                class="flex gap-2 overflow-x-auto overscroll-x-contain p-1"
              >
                <For each={props.media}>
                  {(thumb, idx) => {
                    const isActive = () => idx() === props.activeIndex;
                    let thumbEl: HTMLButtonElement | undefined;
                    onCleanup(() => {
                      if (thumbEl && thumbRefs.get(thumb.id) === thumbEl) {
                        thumbRefs.delete(thumb.id);
                      }
                    });
                    return (
                      <button
                        type="button"
                        ref={(el) => {
                          thumbEl = el;
                          thumbRefs.set(thumb.id, el);
                        }}
                        aria-current={isActive() ? "true" : undefined}
                        aria-label={`View screenshot ${idx() + 1} of ${props.media.length}: ${thumb.label}`}
                        onClick={() => navigateToIndex(idx())}
                        class={cx(
                          "h-14 w-24 shrink-0 overflow-hidden rounded-md border-2 bg-surface-muted transition-[opacity,border-color,box-shadow] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring",
                          isActive()
                            ? "border-accent opacity-100 ring-2 ring-accent/35"
                            : "border-border-subtle opacity-60 hover:opacity-90"
                        )}
                      >
                        <img
                          src={thumb.url}
                          alt=""
                          class="h-full w-full object-cover"
                          loading="lazy"
                        />
                      </button>
                    );
                  }}
                </For>
              </nav>
            </Show>
          </>
        )}
      </Show>
    </Dialog>
  );
}
