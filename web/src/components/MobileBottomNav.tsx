import { For, Show } from "solid-js";
import { cx } from "./ui/classes";
import type { TabNavItem } from "./ui/Tabs";

export interface MobileBottomNavProps<T extends string> {
  items: readonly TabNavItem<T>[];
  activeTab: T | null;
  onSelect: (value: T) => void;
  inert?: boolean;
}

export function MobileBottomNav<T extends string>(props: MobileBottomNavProps<T>) {
  return (
    <nav
      aria-label="Mobile navigation"
      data-mobile-bottom-nav="true"
      inert={props.inert || undefined}
      class="fixed inset-x-0 bottom-0 z-40 border-t border-border-subtle bg-surface/95 backdrop-blur-md pb-[env(safe-area-inset-bottom,0px)] pl-[env(safe-area-inset-left,0px)] pr-[env(safe-area-inset-right,0px)] lg:hidden"
    >
      <div class="flex w-full items-stretch">
        <For each={props.items} keyed={(item) => item.value}>
          {(item) => {
            const isActive = () => props.activeTab === item().value;
            const resolvedBadgeCount = () => {
              const badge = item().badgeCount;
              return typeof badge === "function" ? badge() : (badge ?? 0);
            };
            const hasDistinctShortLabel = () => {
              const current = item();
              return (
                current.shortLabel !== undefined &&
                typeof current.label === "string" &&
                current.shortLabel !== current.label
              );
            };
            const ariaLabel = () => {
              if (!hasDistinctShortLabel()) {
                return undefined;
              }
              const current = item();
              const count = resolvedBadgeCount();
              return count > 0 ? `${current.label} (${count} pending)` : (current.label as string);
            };

            return (
              <button
                type="button"
                aria-current={isActive() ? "page" : undefined}
                aria-label={ariaLabel()}
                onClick={() => props.onSelect(item().value)}
                class={cx(
                  "relative flex min-h-14 min-w-0 flex-1 flex-col items-center justify-center gap-0.5 px-1 py-1.5 text-[11px] font-medium transition-colors focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-focus-ring",
                  isActive()
                    ? "text-accent font-semibold"
                    : "text-text-secondary hover:text-text-primary"
                )}
              >
                <Show when={isActive()}>
                  <span
                    class="absolute top-0 inset-x-3 h-0.5 rounded-full bg-accent"
                    aria-hidden="true"
                  />
                </Show>

                <span class="relative inline-flex items-center justify-center">
                  <Show when={item().icon}>
                    {(renderIcon) => (
                      <span
                        class="inline-flex shrink-0 items-center text-current"
                        aria-hidden="true"
                      >
                        {renderIcon()()}
                      </span>
                    )}
                  </Show>
                  <Show when={resolvedBadgeCount() > 0}>
                    <span
                      aria-hidden="true"
                      class="absolute -top-1.5 -right-2.5 inline-flex h-4 min-w-4 items-center justify-center rounded-full bg-status-approval-bg px-1 text-[10px] font-semibold leading-none tabular-nums text-status-approval-fg ring-1 ring-surface"
                    >
                      {resolvedBadgeCount()}
                    </span>
                    <Show when={!hasDistinctShortLabel()}>
                      <span class="sr-only"> ({resolvedBadgeCount()} pending)</span>
                    </Show>
                  </Show>
                </span>

                <span class="max-w-full truncate">{item().shortLabel ?? item().label}</span>
              </button>
            );
          }}
        </For>
      </div>
    </nav>
  );
}
