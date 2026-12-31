import type { JSX } from "@solidjs/web";
import {
  Tabs as SdkTabs,
  TabsPanel as SdkTabsPanel,
  TabsIndicator,
  TabsList,
  TabsTab,
} from "@ui-sdk/solid/tabs";
import { type ComponentProps, For, omit, Show } from "solid-js";
import { combineClass } from "./classes";

export interface TabNavItem<T extends string> {
  readonly value: T;
  readonly label: JSX.Element;
  readonly shortLabel?: string;
  readonly icon?: () => JSX.Element;
  readonly badgeCount?: number | (() => number);
  readonly badgeText?: string | (() => string);
  readonly badgeTone?: "approval" | "neutral" | "done" | (() => "approval" | "neutral" | "done");
}

export type TabsOrientation = "horizontal" | "vertical";

export interface TabsProps<T extends string> {
  value: T | null;
  onValueChange: (value: T) => void;
  orientation?: TabsOrientation;
  class?: JSX.ClassValue;
  children: JSX.Element;
}

export function Tabs<T extends string>(props: TabsProps<T>) {
  return (
    <SdkTabs<T>
      value={props.value}
      orientation={props.orientation}
      onValueChange={(next) => {
        if (next !== null) {
          props.onValueChange(next);
        }
      }}
      class={props.class}
    >
      {props.children}
    </SdkTabs>
  );
}

export interface TabsNavListProps<T extends string> {
  ariaLabel: string;
  items: readonly TabNavItem<T>[];
  orientation?: TabsOrientation;
  onItemClick?: (value: T) => void;
  /** Icon rail: label stays available to assistive tech and is hidden visually. */
  iconOnly?: boolean;
  class?: JSX.ClassValue;
}

const VERTICAL_TAB_CLASS =
  "relative z-1 inline-flex min-h-9 w-full cursor-pointer items-center gap-2.5 rounded-md px-3 py-2 text-left text-sm font-medium text-text-secondary transition-colors hover:not-data-[disabled]:bg-surface-muted/70 hover:not-data-[disabled]:text-text-primary data-[selected]:bg-accent-soft data-[selected]:font-semibold data-[selected]:text-accent data-[disabled]:cursor-not-allowed data-[disabled]:opacity-50 forced-colors:data-[selected]:border forced-colors:data-[selected]:border-[Highlight]";

const ICON_ONLY_TAB_CLASS =
  "relative z-1 inline-flex min-h-9 w-full cursor-pointer items-center justify-center rounded-md px-1 py-2 text-sm font-medium text-text-secondary transition-colors hover:not-data-[disabled]:bg-surface-muted/70 hover:not-data-[disabled]:text-text-primary data-[selected]:bg-accent-soft data-[selected]:font-semibold data-[selected]:text-accent data-[disabled]:cursor-not-allowed data-[disabled]:opacity-50 forced-colors:data-[selected]:border forced-colors:data-[selected]:border-[Highlight]";

const HORIZONTAL_TAB_CLASS =
  "relative z-1 inline-flex min-h-9 shrink-0 cursor-pointer items-center gap-2 whitespace-nowrap rounded-md px-3 py-1.5 text-sm font-medium text-text-secondary transition-colors hover:not-data-[disabled]:bg-surface-muted/70 hover:not-data-[disabled]:text-text-primary focus-visible:-outline-offset-2 data-[selected]:font-semibold data-[selected]:text-text-primary data-[disabled]:cursor-not-allowed data-[disabled]:opacity-50 forced-colors:data-[selected]:border forced-colors:data-[selected]:border-[Highlight]";

export function TabsNavList<T extends string>(props: TabsNavListProps<T>) {
  const isVertical = () => props.orientation === "vertical";
  const iconOnly = () => props.iconOnly === true;

  return (
    <TabsList
      aria-label={props.ariaLabel}
      class={combineClass(
        isVertical()
          ? "relative flex flex-col gap-1"
          : "relative flex flex-wrap items-center gap-1",
        props.class
      )}
    >
      <For each={props.items} keyed={(item) => item.value}>
        {(item) => {
          const resolvedBadgeCount = () => {
            const badge = item().badgeCount;
            return typeof badge === "function" ? badge() : badge;
          };
          const resolvedBadgeText = () => {
            const badge = item().badgeText;
            return typeof badge === "function" ? badge() : badge;
          };
          const resolvedBadgeTone = () => {
            const tone = item().badgeTone;
            return typeof tone === "function" ? tone() : (tone ?? "approval");
          };
          const badgeToneClass = () => {
            switch (resolvedBadgeTone()) {
              case "done":
                return "bg-status-done-bg text-status-done-fg";
              case "neutral":
                return "border border-border-subtle bg-surface-muted text-text-secondary";
              default:
                return "bg-status-approval-bg text-status-approval-fg";
            }
          };
          const countLabel = () => {
            const count = resolvedBadgeCount() ?? 0;
            if (count > 9) {
              return "9+";
            }
            return String(count);
          };
          const tabTitle = () => {
            const label = item().label;
            return iconOnly() && typeof label === "string" ? label : undefined;
          };
          return (
            <TabsTab
              value={item().value}
              title={tabTitle()}
              onClick={() => props.onItemClick?.(item().value)}
              class={
                iconOnly()
                  ? ICON_ONLY_TAB_CLASS
                  : isVertical()
                    ? VERTICAL_TAB_CLASS
                    : HORIZONTAL_TAB_CLASS
              }
            >
              <Show
                when={iconOnly()}
                fallback={
                  <>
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
                    <span class={isVertical() ? "min-w-0 flex-1 truncate" : undefined}>
                      {item().label}
                    </span>
                    <Show
                      when={resolvedBadgeText()}
                      fallback={
                        <Show when={(resolvedBadgeCount() ?? 0) > 0}>
                          <span
                            class={combineClass(
                              "inline-flex h-5 min-w-5 shrink-0 items-center justify-center rounded-full px-1.5 text-[11px] font-semibold tabular-nums",
                              badgeToneClass()
                            )}
                          >
                            {resolvedBadgeCount()}
                          </span>
                        </Show>
                      }
                    >
                      {(text) => (
                        <span
                          class={combineClass(
                            "inline-flex h-5 min-w-5 shrink-0 items-center justify-center rounded-full px-1.5 text-[11px] font-semibold tabular-nums",
                            badgeToneClass()
                          )}
                        >
                          {text()}
                        </span>
                      )}
                    </Show>
                  </>
                }
              >
                <span class="relative inline-flex shrink-0 items-center">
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
                  <Show
                    when={resolvedBadgeText()}
                    fallback={
                      <Show when={(resolvedBadgeCount() ?? 0) > 0}>
                        <span
                          class={combineClass(
                            "absolute -top-1.5 -end-2 inline-flex h-4 min-w-4 items-center justify-center rounded-full px-0.5 text-[10px] font-semibold tabular-nums leading-none",
                            badgeToneClass()
                          )}
                        >
                          {countLabel()}
                        </span>
                      </Show>
                    }
                  >
                    <span
                      class={combineClass(
                        "absolute -top-0.5 -end-0.5 size-2 rounded-full",
                        badgeToneClass()
                      )}
                      aria-hidden="true"
                    />
                  </Show>
                </span>
                <span class="sr-only">{item().label}</span>
                <Show when={resolvedBadgeText()}>
                  {(text) => <span class="sr-only">{text()}</span>}
                </Show>
              </Show>
            </TabsTab>
          );
        }}
      </For>
      <TabsIndicator
        class={
          isVertical()
            ? "pointer-events-none absolute top-[calc(var(--active-tab-top,0px)+6px)] left-0 z-2 h-[max(0px,calc(var(--active-tab-height,0px)-12px))] w-0.5 rounded-full bg-accent transition-[top,height,opacity] duration-180 ease-out data-[activation-direction=none]:transition-none not-data-[visible]:opacity-0 forced-colors:bg-[Highlight]"
            : "pointer-events-none absolute top-[calc(var(--active-tab-top,0px)+var(--active-tab-height,0px)-2px)] left-[var(--active-tab-left,0px)] z-2 h-0.5 w-[var(--active-tab-width,0px)] rounded-full bg-accent transition-[left,top,width,opacity] duration-180 ease-out data-[activation-direction=none]:transition-none not-data-[visible]:opacity-0 forced-colors:bg-[Highlight]"
        }
      />
    </TabsList>
  );
}

export type TabsPanelProps = ComponentProps<typeof SdkTabsPanel>;

export function TabsPanel(props: TabsPanelProps) {
  const rest = omit(props, "class");
  return (
    <SdkTabsPanel
      {...rest}
      class={combineClass(
        "rounded-md focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring",
        props.class
      )}
    />
  );
}

export { TabsIndicator, TabsList, TabsTab };
