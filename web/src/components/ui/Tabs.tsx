import {
  Tabs as SdkTabs,
  TabsIndicator,
  TabsList,
  TabsPanel as SdkTabsPanel,
  TabsTab,
} from "@ui-sdk/react/tabs";
import type { ComponentProps, ReactNode } from "react";
import { cx } from "./classes";

export interface TabNavItem<T extends string> {
  readonly value: T;
  readonly label: ReactNode;
  readonly badgeCount?: number;
}

export interface TabsProps<T extends string> {
  value: T | null;
  onValueChange: (value: T) => void;
  className?: string;
  children: ReactNode;
}

export function Tabs<T extends string>({
  value,
  onValueChange,
  className,
  children,
}: TabsProps<T>) {
  return (
    <SdkTabs<T>
      value={value}
      onValueChange={(next) => {
        if (next !== null) {
          onValueChange(next);
        }
      }}
      className={className}
    >
      {children}
    </SdkTabs>
  );
}

export interface TabsNavListProps<T extends string> {
  ariaLabel: string;
  items: readonly TabNavItem<T>[];
  className?: string;
}

export function TabsNavList<T extends string>({
  ariaLabel,
  items,
  className,
}: TabsNavListProps<T>) {
  return (
    <TabsList aria-label={ariaLabel} className={cx("primary-nav-list", className)}>
      {items.map((item) => (
        <TabsTab key={item.value} value={item.value} className="nav-tab">
          <span>{item.label}</span>
          {item.badgeCount !== undefined && item.badgeCount > 0 ? (
            <span className="nav-count-badge">{item.badgeCount}</span>
          ) : null}
        </TabsTab>
      ))}
      <TabsIndicator className="nav-tab-indicator" />
    </TabsList>
  );
}

export interface TabsPanelProps extends Omit<ComponentProps<typeof SdkTabsPanel>, "className"> {
  className?: string;
}

export function TabsPanel({ className, ...props }: TabsPanelProps) {
  return <SdkTabsPanel {...props} className={cx("tabs-panel", className)} />;
}

export { TabsIndicator, TabsList, TabsTab };
