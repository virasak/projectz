import { Show } from "solid-js";
import { formatReleaseVersion } from "../../../../src/domain/release-version";
import type { AuthenticatedActor } from "../../api";
import type { ThemePreference } from "../../lib/pwa";
import {
  buildAdminPath,
  buildManualPath,
  buildStatechartPath,
  isPlainLeftClick,
} from "../../router";
import { Button } from "../ui/Button";
import { cx } from "../ui/classes";
import {
  Bell,
  BellRing,
  BookOpen,
  Cpu,
  ExternalLink,
  Laptop,
  Pause,
  Shield,
  Sparkles,
  Workflow,
} from "../ui/icons";
import { SegmentedControl } from "../ui/SegmentedControl";
import { THEME_OPTIONS } from "./ViewShellHelpers";
import type { WorkerSummary } from "./workerSummary";

export interface AppSidebarFooterProps {
  hasSelectedProject: boolean;
  workerSummary: WorkerSummary;
  onOpenTelemetry: () => void;
  onOpenNotifications: () => void;
  notificationsEnabled?: boolean;
  canReadActors: boolean;
  isAdminRoute: boolean;
  onNavigateAdmin: () => void;
  isStatechartRoute?: boolean;
  onNavigateStatechart?: () => void;
  onManualClick: () => void;
  devMode: boolean;
  seeding: boolean;
  onSeedDemo: () => void;
  theme: ThemePreference;
  onThemeChange: (next: ThemePreference) => void;
  actor: AuthenticatedActor | null;
  /** Control plane release reported by GET /api/v1/config. */
  controlPlaneVersion?: string | null;
  /** Desktop icon rail. Expanded desktop and the mobile drawer pass false. */
  collapsed?: boolean;
}

function nextThemePreference(theme: ThemePreference): ThemePreference {
  if (theme === "system") {
    return "light";
  }
  if (theme === "light") {
    return "dark";
  }
  return "system";
}

function themePreferenceLabel(theme: ThemePreference): string {
  if (theme === "light") {
    return "Light";
  }
  if (theme === "dark") {
    return "Dark";
  }
  return "System";
}

export function AppSidebarFooter(props: AppSidebarFooterProps) {
  const collapsed = () => props.collapsed === true;
  const labelClass = () => (collapsed() ? "sr-only" : "min-w-0 flex-1 truncate");
  const rowLayout = () => (collapsed() ? "justify-center px-0" : "gap-2 px-2.5 text-left");
  const version = () => {
    const raw = props.controlPlaneVersion?.trim() ?? "";
    return raw.length > 0 ? formatReleaseVersion(raw) : null;
  };

  return (
    <div class="flex flex-col gap-2">
      <Show when={props.hasSelectedProject}>
        <button
          type="button"
          class={cx(
            "inline-flex h-8 w-full cursor-pointer items-center rounded-md border text-xs font-medium transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring forced-colors:data-[state=active]:border-[Highlight]",
            rowLayout(),
            props.workerSummary.dispatchPaused
              ? "border-status-active-fg/50 bg-status-active-bg text-status-active-fg hover:border-status-active-fg"
              : props.workerSummary.connectedWorkers > 0
                ? "border-accent/50 bg-accent-soft text-accent hover:border-accent"
                : "border-border-subtle bg-surface-muted text-text-secondary hover:border-border-strong hover:text-text-primary"
          )}
          data-state={
            props.workerSummary.dispatchPaused
              ? "paused"
              : props.workerSummary.connectedWorkers > 0
                ? "active"
                : "idle"
          }
          data-dispatch-paused={props.workerSummary.dispatchPaused ? "true" : "false"}
          aria-label={props.workerSummary.workersAriaLabel}
          title={props.workerSummary.workersLabel}
          onClick={props.onOpenTelemetry}
        >
          <Show
            when={props.workerSummary.dispatchPaused}
            fallback={<Cpu class="size-3.5 shrink-0" aria-hidden="true" />}
          >
            <Pause class="size-3.5 shrink-0" aria-hidden="true" />
          </Show>
          <span class={cx(labelClass(), !collapsed() && "tabular-nums")}>
            {props.workerSummary.workersLabel}
          </span>
        </button>
      </Show>

      <button
        type="button"
        data-touch-target="true"
        aria-label="Notifications"
        title="Notifications"
        class={cx(
          "inline-flex h-8 w-full cursor-pointer items-center rounded-md border text-xs font-medium transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring",
          rowLayout(),
          props.notificationsEnabled
            ? "border-accent/50 bg-accent-soft text-accent hover:border-accent"
            : "border-border-subtle bg-surface text-text-secondary hover:bg-surface-muted hover:text-text-primary"
        )}
        onClick={props.onOpenNotifications}
      >
        <Show
          when={props.notificationsEnabled}
          fallback={<Bell class="size-3.5 shrink-0" aria-hidden="true" />}
        >
          <BellRing class="size-3.5 shrink-0" aria-hidden="true" />
        </Show>
        <span class={labelClass()}>Notifications</span>
      </button>

      <Show when={props.canReadActors}>
        <a
          href={buildAdminPath()}
          data-touch-target="true"
          class={cx(
            "inline-flex h-8 w-full items-center rounded-md border text-xs font-medium no-underline transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring forced-colors:aria-[current=page]:border-[Highlight] forced-colors:aria-[current=page]:outline-2 forced-colors:aria-[current=page]:-outline-offset-2 forced-colors:aria-[current=page]:outline-[Highlight]",
            rowLayout(),
            props.isAdminRoute
              ? "border-accent bg-accent-soft text-accent"
              : "border-border-subtle bg-surface text-text-secondary hover:bg-surface-muted hover:text-text-primary"
          )}
          aria-current={props.isAdminRoute ? "page" : undefined}
          onClick={(event) => {
            if (!isPlainLeftClick(event)) {
              return;
            }
            event.preventDefault();
            props.onNavigateAdmin();
          }}
        >
          <Shield class="size-3.5 shrink-0" aria-hidden="true" />
          <span class={labelClass()}>Admin</span>
        </a>
      </Show>

      <a
        href={buildStatechartPath()}
        data-touch-target="true"
        class={cx(
          "inline-flex h-8 w-full items-center rounded-md border text-xs font-medium no-underline transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring forced-colors:aria-[current=page]:border-[Highlight] forced-colors:aria-[current=page]:outline-2 forced-colors:aria-[current=page]:-outline-offset-2 forced-colors:aria-[current=page]:outline-[Highlight]",
          rowLayout(),
          props.isStatechartRoute
            ? "border-accent bg-accent-soft text-accent"
            : "border-border-subtle bg-surface text-text-secondary hover:bg-surface-muted hover:text-text-primary"
        )}
        aria-current={props.isStatechartRoute ? "page" : undefined}
        onClick={(event) => {
          if (!isPlainLeftClick(event) || !props.onNavigateStatechart) {
            return;
          }
          event.preventDefault();
          props.onNavigateStatechart();
        }}
      >
        <Workflow class="size-3.5 shrink-0" aria-hidden="true" />
        <span class={labelClass()}>Statechart</span>
      </a>

      <a
        href={buildManualPath()}
        target="_blank"
        rel="noopener noreferrer"
        data-touch-target="true"
        class={cx(
          "inline-flex h-8 w-full items-center rounded-md border border-border-subtle bg-surface text-xs font-medium text-text-secondary no-underline transition-colors hover:bg-surface-muted hover:text-text-primary focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring",
          rowLayout()
        )}
        onClick={props.onManualClick}
      >
        <BookOpen class="size-3.5 shrink-0" aria-hidden="true" />
        <span class={labelClass()}>Manual</span>
        <Show when={!collapsed()}>
          <ExternalLink class="size-3 shrink-0 opacity-70" aria-hidden="true" />
        </Show>
        <span class="sr-only"> (opens in a new tab)</span>
      </a>

      <Show when={props.devMode}>
        <Button
          variant="primary"
          size="sm"
          class={cx("w-full justify-center", collapsed() && "h-8 px-0")}
          disabled={props.seeding}
          aria-label={props.seeding ? "Loading Demo…" : "Load Demo Data"}
          onClick={props.onSeedDemo}
        >
          <Sparkles class="size-3.5 shrink-0" aria-hidden="true" />
          <span class={collapsed() ? "sr-only" : undefined}>
            {props.seeding ? "Loading Demo…" : "Load Demo Data"}
          </span>
        </Button>
      </Show>

      <Show
        when={collapsed()}
        fallback={
          <SegmentedControl
            ariaLabel="Color theme"
            value={props.theme}
            onValueChange={props.onThemeChange}
            options={THEME_OPTIONS}
            fullWidth
          />
        }
      >
        <button
          type="button"
          class="inline-flex h-8 w-full cursor-pointer items-center justify-center rounded-md border border-border-subtle bg-surface px-0 text-text-secondary transition-colors hover:bg-surface-muted hover:text-text-primary focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring"
          aria-label={`Color theme, ${themePreferenceLabel(props.theme)}`}
          title={`Color theme, ${themePreferenceLabel(props.theme)}`}
          onClick={() => props.onThemeChange(nextThemePreference(props.theme))}
        >
          <Laptop class="size-3.5 shrink-0" aria-hidden="true" />
        </button>
      </Show>

      <Show when={props.actor}>
        {(a) => (
          <Show
            when={collapsed()}
            fallback={
              <div
                class="flex min-w-0 items-center justify-between gap-2 rounded-md border border-border-subtle bg-surface-muted px-2.5 py-1.5 font-mono text-xs text-text-secondary"
                title={`${a().displayName} (${a().role})`}
              >
                <span class="min-w-0 truncate font-medium text-text-primary">
                  {a().displayName}
                </span>
                <span class="max-w-[55%] shrink-0 truncate text-[11px] text-text-muted">
                  {a().role}
                </span>
              </div>
            }
          >
            <Show when={a().displayName.length > 0}>
              <div
                role="img"
                class="mx-auto inline-flex size-8 items-center justify-center rounded-full border border-border-subtle bg-surface-muted font-mono text-xs font-medium text-text-primary"
                aria-label={`${a().displayName} (${a().role})`}
                title={`${a().displayName} (${a().role})`}
              >
                {Array.from(a().displayName)[0]}
              </div>
            </Show>
          </Show>
        )}
      </Show>

      <Show when={version()}>
        {(v) => (
          <div
            role="note"
            data-sidebar-version="true"
            class={cx(
              "flex w-full items-center font-mono tabular-nums text-text-muted",
              collapsed()
                ? "justify-center px-0 text-[10px]"
                : "justify-start border-t border-border-subtle px-2.5 pt-2 text-[11px]"
            )}
            title={`App version ${v()}`}
            aria-label={`App version ${v()}`}
          >
            <span class="min-w-0 truncate">{v()}</span>
          </div>
        )}
      </Show>
    </div>
  );
}
