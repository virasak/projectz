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
  readonly icon?: ReactNode;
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
    <TabsList
      aria-label={ariaLabel}
      className={cx("relative flex flex-wrap items-center gap-1", className)}
    >
      {items.map((item) => (
        <TabsTab
          key={item.value}
          value={item.value}
          className="relative z-1 inline-flex min-h-9 cursor-pointer items-center gap-2 rounded-md px-3 py-1.5 text-sm font-medium text-text-secondary transition-colors hover:not-data-[disabled]:bg-surface-muted/70 hover:not-data-[disabled]:text-text-primary data-[selected]:font-semibold data-[selected]:text-text-primary data-[disabled]:cursor-not-allowed data-[disabled]:opacity-50 forced-colors:data-[selected]:border forced-colors:data-[selected]:border-[Highlight]"
        >
          {item.icon ? (
            <span className="inline-flex shrink-0 items-center text-current" aria-hidden="true">
              {item.icon}
            </span>
          ) : null}
          <span>{item.label}</span>
          {item.badgeCount !== undefined && item.badgeCount > 0 ? (
            <span className="inline-flex h-5 min-w-5 items-center justify-center rounded-full bg-status-approval-bg px-1.5 text-[11px] font-semibold tabular-nums text-status-approval-fg">
              {item.badgeCount}
            </span>
          ) : null}
        </TabsTab>
      ))}
      <TabsIndicator className="pointer-events-none absolute top-[calc(var(--active-tab-top,0px)+var(--active-tab-height,0px)-2px)] left-[var(--active-tab-left,0px)] z-2 h-0.5 w-[var(--active-tab-width,0px)] rounded-full bg-accent transition-[left,top,width] duration-180 ease-out data-[activation-direction=none]:transition-none forced-colors:bg-[Highlight]" />
    </TabsList>
  );
}

export interface TabsPanelProps extends Omit<ComponentProps<typeof SdkTabsPanel>, "className"> {
  className?: string;
}

export function TabsPanel({ className, ...props }: TabsPanelProps) {
  return (
    <SdkTabsPanel
      {...props}
      className={cx(
        "rounded-md focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring",
        className
      )}
    />
  );
}

export { TabsIndicator, TabsList, TabsTab };
