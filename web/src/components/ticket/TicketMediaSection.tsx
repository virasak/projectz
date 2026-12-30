import { For, Show } from "solid-js";
import type { WorkItemDetail } from "../../api";
import { isSafeLinkUrl } from "../../router";
import { PILL_NEUTRAL } from "../StatusBadge";
import { cx } from "../ui/classes";

export interface TicketMediaSectionProps {
  media: WorkItemDetail["media"];
  variant?: "card" | "inline";
}

export function TicketMediaSection(props: TicketMediaSectionProps) {
  const isCard = () => (props.variant ?? "card") === "card";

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
              return (
                <figure class="m-0 flex flex-col overflow-hidden rounded-lg border border-border-subtle bg-canvas">
                  <Show
                    when={isSafeLinkUrl(m.url)}
                    fallback={
                      <div class="flex aspect-video items-center justify-center bg-surface-muted px-3 text-center text-xs text-text-muted">
                        Invalid media URL
                      </div>
                    }
                  >
                    <a
                      href={m.url}
                      target="_blank"
                      rel="noopener noreferrer"
                      class="block aspect-video overflow-hidden bg-surface-muted"
                    >
                      <img
                        src={m.url}
                        alt={m.label}
                        loading="lazy"
                        class="h-full w-full object-cover"
                      />
                    </a>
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
    </section>
  );
}
