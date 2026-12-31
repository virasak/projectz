import { Show } from "solid-js";
import type { SocketStatus } from "../../api";
import { isPlainLeftClick } from "../../router";
import { Button } from "../ui/Button";
import { cx } from "../ui/classes";
import { Label } from "../ui/Field";
import { PanelLeftClose, PanelLeftOpen, Plus } from "../ui/icons";
import { Select, type SelectOption } from "../ui/Select";

export interface AppHeaderProps {
  inert?: boolean;
  isDesktop?: boolean;
  sidebarVisible: boolean;
  sidebarId: string;
  onToggleRef: (el: HTMLButtonElement) => void;
  onToggleSidebar: () => void;
  backHref: string;
  isWorkspaceRoute: boolean;
  onNavigateWorkspace: () => void;
  hasProjects: boolean;
  projectLabelId: string;
  projectSelectId: string;
  selectedProjectId: string | null;
  projectOptions: readonly SelectOption[];
  onSelectProject: (projectId: string | null) => void;
  canCreateProject: boolean;
  onOpenNewProject: () => void;
  socketStatus: SocketStatus;
}

export function AppHeader(props: AppHeaderProps) {
  const sidebarToggleLabel = () => {
    if (props.isDesktop) {
      return props.sidebarVisible ? "Collapse navigation sidebar" : "Expand navigation sidebar";
    }
    return props.sidebarVisible ? "Hide navigation sidebar" : "Show navigation sidebar";
  };

  return (
    <header
      inert={props.inert}
      class="sticky top-0 z-40 border-b border-border-subtle bg-surface/90 pt-[env(safe-area-inset-top,0px)] backdrop-blur-md"
    >
      <div class="flex w-full items-center justify-between gap-2 px-3 py-2 pl-[max(0.75rem,env(safe-area-inset-left,0px))] pr-[max(0.75rem,env(safe-area-inset-right,0px))] sm:px-5">
        <div class="flex min-w-0 flex-1 items-center gap-2 sm:gap-2.5">
          <Button
            ref={(el) => {
              props.onToggleRef(el);
            }}
            variant="ghost"
            size="sm"
            data-icon-button="true"
            class="h-8 w-8 shrink-0 border border-border-subtle/80 bg-surface px-0 text-text-secondary hover:bg-surface-muted hover:text-text-primary"
            aria-expanded={props.sidebarVisible ? "true" : "false"}
            aria-controls={props.sidebarId}
            aria-label={sidebarToggleLabel()}
            title={sidebarToggleLabel()}
            onClick={props.onToggleSidebar}
          >
            <Show
              when={props.sidebarVisible}
              fallback={<PanelLeftOpen class="size-4 shrink-0" aria-hidden="true" />}
            >
              <PanelLeftClose class="size-4 shrink-0" aria-hidden="true" />
            </Show>
          </Button>

          <a
            href={props.backHref}
            class="inline-flex shrink-0 items-center gap-2 text-sm font-semibold tracking-tight text-text-primary no-underline hover:text-accent"
            onClick={(event) => {
              if (props.isWorkspaceRoute || !isPlainLeftClick(event)) {
                if (props.isWorkspaceRoute && isPlainLeftClick(event)) {
                  event.preventDefault();
                }
                return;
              }
              event.preventDefault();
              props.onNavigateWorkspace();
            }}
          >
            <span
              class="inline-flex size-2.5 rounded-full bg-accent-solid ring-4 ring-accent-soft"
              aria-hidden="true"
            />
            <Show
              when={props.hasProjects}
              fallback={
                <span>
                  Agent PM<span class="sr-only sm:not-sr-only"> Control Plane</span>
                </span>
              }
            >
              <span class="sr-only sm:not-sr-only">Agent PM Control Plane</span>
            </Show>
          </a>

          <Show when={props.hasProjects}>
            <div class="flex min-w-0 flex-1 items-center gap-1.5 sm:flex-none sm:gap-2">
              <div class="flex min-w-0 flex-1 items-center gap-2 sm:flex-none">
                <Label
                  id={props.projectLabelId}
                  for={props.projectSelectId}
                  class="sr-only sm:not-sr-only"
                >
                  Project
                </Label>
                <Select
                  id={props.projectSelectId}
                  ariaLabelledBy={props.projectLabelId}
                  value={props.selectedProjectId}
                  onValueChange={(next) => props.onSelectProject(next || null)}
                  options={props.projectOptions}
                  placeholder="Select project…"
                  class="min-w-0 flex-1 sm:w-52 sm:flex-none"
                />
              </div>
              <Show when={props.canCreateProject}>
                <Button
                  size="sm"
                  aria-label="New Project"
                  class="shrink-0 max-sm:px-2"
                  onClick={props.onOpenNewProject}
                >
                  <Plus class="size-3.5 shrink-0" aria-hidden="true" />
                  <span class="sr-only sm:not-sr-only">New Project</span>
                </Button>
              </Show>
            </div>
          </Show>
        </div>

        <div class="flex shrink-0 items-center gap-2">
          <span
            class={cx(
              "inline-flex h-7 items-center gap-1.5 rounded-full border px-2.5 text-xs font-medium",
              props.socketStatus === "connected"
                ? "border-transparent bg-status-done-bg text-status-done-fg"
                : props.socketStatus === "reconnecting"
                  ? "border-transparent bg-status-active-bg text-status-active-fg"
                  : "border-border-subtle bg-surface-muted text-text-secondary"
            )}
            data-state={props.socketStatus}
          >
            <span
              class={cx(
                "size-2 rounded-full",
                props.socketStatus === "connected"
                  ? "bg-status-done-fg animate-pulse"
                  : props.socketStatus === "reconnecting"
                    ? "bg-status-active-fg"
                    : "bg-status-muted-fg"
              )}
              aria-hidden="true"
            />
            <span>
              {props.socketStatus === "connected"
                ? "Live WS"
                : props.socketStatus === "reconnecting"
                  ? "Reconnecting"
                  : "Offline"}
            </span>
          </span>
        </div>
      </div>
    </header>
  );
}
