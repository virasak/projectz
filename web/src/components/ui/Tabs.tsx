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
  readonly badgeCount?: number;
}

export interface TabsProps<T extends string> {
  value: T | null;
  onValueChange: (value: T) => void;
  class?: JSX.ClassValue;
  children: JSX.Element;
}

export function Tabs<T extends string>(props: TabsProps<T>) {
  return (
    <SdkTabs<T>
      value={props.value}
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
  class?: JSX.ClassValue;
}

export function TabsNavList<T extends string>(props: TabsNavListProps<T>) {
  return (
    <TabsList aria-label={props.ariaLabel} class={combineClass("primary-nav-list", props.class)}>
      <For each={props.items}>
        {(item) => (
          <TabsTab value={item.value} class="nav-tab">
            <span>{item.label}</span>
            <Show when={item.badgeCount !== undefined && item.badgeCount > 0}>
              <span class="nav-count-badge">{item.badgeCount}</span>
            </Show>
          </TabsTab>
        )}
      </For>
      <TabsIndicator class="nav-tab-indicator" />
    </TabsList>
  );
}

export type TabsPanelProps = ComponentProps<typeof SdkTabsPanel>;

export function TabsPanel(props: TabsPanelProps) {
  const rest = omit(props, "class");
  return <SdkTabsPanel {...rest} class={combineClass("tabs-panel", props.class)} />;
}

export { TabsIndicator, TabsList, TabsTab };
