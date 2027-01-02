import { createEffect, createMemo, createSignal, For, Show } from "solid-js";
import type { WorkItemDetail } from "../../api";
import { isSafeLinkUrl } from "../../router";
import { PILL_NEUTRAL } from "../StatusBadge";
import { cx } from "../ui/classes";
import { MediaLightboxDialog } from "./MediaLightboxDialog";
import { resolveActiveMediaIndex, resolveSafeMedia } from "./mediaViewer";

export interface TicketMediaSectionProps {
  media: WorkItemDetail["media"];
  variant?: "card" | "inline";
}

export function TicketMediaSection(props: TicketMediaSectionProps) {
  const [selectedMediaId, setSelectedMediaId] = createSignal<string | null>(null);
  const [lastActiveIndex, setLastActiveIndex] = createSignal(0);
  let triggerEl: HTMLButtonElement | null = null;

  const isCard = () => (props.variant ?? "card") === "card";
  const safeMedia = createMemo(() => resolveSafeMedia(props.media));
  const activeIndex = createMemo(() =>
    resolveActiveMediaIndex(safeMedia(), selectedMediaId(), lastActiveIndex())
  );
  const isOpen = () => selectedMediaId() !== null && activeIndex() >= 0;
  const activeMediaId = createMemo(() => {
    if (!isOpen()) {
      return null;
    }
    return safeMedia()[activeIndex()]?.id ?? null;
  });

  // Keep open viewer anchored to a valid item when media updates live.
  createEffect(
    () => ({
      selected: selectedMediaId(),
      list: safeMedia(),
      idx: activeIndex(),
      lastIdx: lastActiveIndex(),
    }),
    ({ selected, list, idx, lastIdx }) => {
      if (selected === null) {
        return;
      }
      if (list.length === 0) {
        setSelectedMediaId(null);
        setLastActiveIndex(0);
        return;
      }
      if (idx >= 0) {
        if (lastIdx !== idx) {
          setLastActiveIndex(idx);
        }
        const anchoredId = list[idx]?.id;
        if (anchoredId && anchoredId !== selected) {
          setSelectedMediaId(anchoredId);
        }
      }
    }
  );

  return (
    <section
      class={
        isCard()
          ? "flex flex-col gap-3 rounded-xl border border-border-subtle bg-surface p-4 sm:p-5"
          : "flex flex-col gap-2.5"
      }
    >
      <h2
        class={
          isCard()
            ? "m-0 text-base font-semibold text-text-primary"
            : "m-0 text-xs font-semibold uppercase tracking-wider text-text-muted"
        }
      >
        Screenshots &amp; Media ({props.media.length})
      </h2>
      <Show
        when={props.media.length > 0}
        fallback={<p class="m-0 text-xs text-text-muted">No screenshots or media uploaded yet.</p>}
      >
        <div class="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <For each={props.media}>
            {(m) => {
              const pairBadge = () => [m.pairGroup, m.pairRole].filter(Boolean).join(" · ");
              const isCardSelected = () => isOpen() && activeMediaId() === m.id;
              return (
                <figure
                  data-selected={isCardSelected() ? "true" : undefined}
                  class={cx(
                    "m-0 flex flex-col overflow-hidden rounded-lg border bg-canvas transition-colors",
                    isCardSelected() ? "border-accent ring-2 ring-accent/35" : "border-border-subtle"
                  )}
                >
                  <Show
                    when={isSafeLinkUrl(m.url)}
                    fallback={
                      <div class="flex aspect-video items-center justify-center bg-surface-muted px-3 text-center text-xs text-text-muted">
                        Invalid media URL
                      </div>
                    }
                  >
                    <button
                      type="button"
                      aria-label={`View screenshot: ${m.label}`}
                      aria-pressed={isCardSelected() ? "true" : undefined}
                      onClick={(event) => {
                        triggerEl = event.currentTarget;
                        const idx = safeMedia().findIndex((item) => item.id === m.id);
                        setLastActiveIndex(Math.max(idx, 0));
                        setSelectedMediaId(m.id);
                      }}
                      class="block aspect-video w-full overflow-hidden bg-surface-muted focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-focus-ring"
                    >
                      <img
                        src={m.url}
                        alt={m.label}
                        loading="lazy"
                        class="h-full w-full object-cover transition-transform duration-150 hover:scale-[1.02]"
                      />
                    </button>
                  </Show>
                  <figcaption class="flex flex-col gap-1.5 p-2.5">
                    <div class="text-xs font-medium text-text-primary">{m.label}</div>
                    <div class="flex flex-wrap items-center justify-between gap-1.5">
                      <Show when={pairBadge()}>
                        <span class={cx(PILL_NEUTRAL, "font-mono")}>{pairBadge()}</span>
                      </Show>
                      <Show when={isSafeLinkUrl(m.url)} fallback={null}>
                        <a
                          href={m.url}
                          target="_blank"
                          rel="noopener noreferrer"
                          class="text-xs font-medium text-accent underline underline-offset-2"
                        >
                          Open in new tab
                        </a>
                      </Show>
                    </div>
                  </figcaption>
                </figure>
              );
            }}
          </For>
        </div>
      </Show>

      <MediaLightboxDialog
        media={safeMedia()}
        activeIndex={activeIndex()}
        open={isOpen()}
        onOpenChange={(next) => {
          if (!next) {
            setSelectedMediaId(null);
          }
        }}
        onSelectMediaId={(id) => {
          const idx = safeMedia().findIndex((item) => item.id === id);
          if (idx >= 0) {
            setLastActiveIndex(idx);
          }
          setSelectedMediaId(id);
        }}
        finalFocus={() => (triggerEl?.isConnected ? triggerEl : null)}
      />
    </section>
  );
}
