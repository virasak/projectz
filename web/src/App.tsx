import { useActor } from "@xstate/solid";
import {
  createEffect,
  createMemo,
  createSignal,
  createUniqueId,
  Match,
  onCleanup,
  onSettled,
  Show,
  Switch,
  untrack,
} from "solid-js";
import { hasScope, type WorkItemDetail } from "./api";
import { NewProjectDialog } from "./components/NewProjectDialog";
import { NewWorkItemDialog } from "./components/NewWorkItemDialog";
import { BANNER_TONE_CLASSES } from "./components/StatusBadge";
import { Button } from "./components/ui/Button";
import { cx } from "./components/ui/classes";
import { Label } from "./components/ui/Field";
import {
  Activity,
  AlertCircle,
  CheckCircle2,
  Cpu,
  GitBranch,
  Inbox,
  Info,
  LayoutGrid,
  Plus,
  Settings,
  Shield,
  Sparkles,
} from "./components/ui/icons";
import { SegmentedControl, type SegmentedOption } from "./components/ui/SegmentedControl";
import { Select } from "./components/ui/Select";
import { type TabNavItem, Tabs, TabsNavList, TabsPanel } from "./components/ui/Tabs";
import { ToastRegion, toast } from "./components/ui/Toast";
import { WorkItemDialog } from "./components/WorkItemDialog";
import { createAppRouter } from "./lib/routerSignal";
import {
  type ActiveTab,
  getSocketDisplayStatus,
  workspaceMachine,
} from "./machines/workspaceMachine";
import {
  type BoardViewMode,
  buildAdminPath,
  buildTicketPath,
  buildWorkspaceUrl,
  isPlainLeftClick,
  parseLocation,
} from "./router";
import { AdminTokensView } from "./views/AdminTokensView";
import { BoardView } from "./views/BoardView";
import { DagView } from "./views/DagView";
import { InboxView } from "./views/InboxView";
import { ProjectSettingsView } from "./views/ProjectSettingsView";
import { TelemetryView } from "./views/TelemetryView";
import { TicketDetailView } from "./views/TicketDetailView";

type ThemePreference = "system" | "light" | "dark";

interface LoadedTicketMeta {
  id: string;
  itemKey: string;
  title: string;
  projectId: string;
  projectKey: string;
}

const THEME_STORAGE_KEY = "agent-pm-theme";
const BOARD_VIEW_STORAGE_KEY = "agent-pm-board-view";

function readStoredBoardView(): BoardViewMode {
  try {
    const val = window.localStorage.getItem(BOARD_VIEW_STORAGE_KEY);
    if (val === "list" || val === "board") {
      return val;
    }
  } catch {
    // Ignore storage read blocks
  }
  return "board";
}

function writeStoredBoardView(view: BoardViewMode): void {
  try {
    window.localStorage.setItem(BOARD_VIEW_STORAGE_KEY, view);
  } catch {
    // Ignore storage write blocks
  }
}

function readStoredTheme(): ThemePreference {
  try {
    const val = window.localStorage.getItem(THEME_STORAGE_KEY);
    if (val === "light" || val === "dark") {
      return val;
    }
  } catch {
    // Ignore storage read blocks
  }
  return "system";
}

function applyThemePreference(theme: ThemePreference): void {
  const meta = document.querySelector('meta[name="color-scheme"]');
  if (theme === "system") {
    if (meta) {
      meta.setAttribute("content", "light dark");
    }
    delete document.documentElement.dataset.theme;
    try {
      window.localStorage.removeItem(THEME_STORAGE_KEY);
    } catch {
      // Ignore storage write blocks
    }
    return;
  }

  if (meta) {
    meta.setAttribute("content", theme);
  }
  document.documentElement.dataset.theme = theme;
  try {
    window.localStorage.setItem(THEME_STORAGE_KEY, theme);
  } catch {
    // Ignore storage write blocks
  }
}

const TAB_TITLES: Record<ActiveTab, string> = {
  board: "Execution Board",
  dag: "Dependency DAG",
  inbox: "Approval Inbox",
  telemetry: "Telemetry",
  settings: "Project Settings",
};

const THEME_OPTIONS: readonly SegmentedOption<ThemePreference>[] = [
  { value: "system", label: "System" },
  { value: "light", label: "Light" },
  { value: "dark", label: "Dark" },
];

export function App() {
  const projectSelectId = createUniqueId();
  const projectLabelId = createUniqueId();
  const [theme, setTheme] = createSignal<ThemePreference>(readStoredTheme());
  const [route, navigate] = createAppRouter();
  const initialRoute = untrack(route);
  const [boardView, setBoardView] = createSignal<BoardViewMode>(
    initialRoute.kind === "workspace" && initialRoute.view
      ? initialRoute.view
      : readStoredBoardView()
  );
  const [loadedTicket, setLoadedTicket] = createSignal<LoadedTicketMeta | null>(null);

  const [snapshot, send, actorRef] = useActor(workspaceMachine, {
    input: {
      initialTab:
        initialRoute.kind === "workspace" && initialRoute.tab ? initialRoute.tab : undefined,
      initialProjectKey: initialRoute.kind === "workspace" ? initialRoute.projectKey : null,
    },
  });

  const devMode = () => snapshot.context.devMode;
  const actor = () => snapshot.context.actor;
  const projects = () => snapshot.context.projects;
  const selectedProjectId = () => snapshot.context.selectedProjectId;
  const activeTab = () => snapshot.context.activeTab;
  const repositories = () => snapshot.context.repositories;
  const vcsSettings = () => snapshot.context.vcsSettings;
  const vcsProviders = () => snapshot.context.vcsProviders;
  const board = () => snapshot.context.board;
  const dag = () => snapshot.context.dag;
  const inbox = () => snapshot.context.inbox;
  const telemetry = () => snapshot.context.telemetry;
  const workerClients = () => snapshot.context.workerClients;
  const selectedWorkItemId = () => snapshot.context.selectedWorkItemId;
  const newItemDialogOpen = () => snapshot.context.newItemDialogOpen;
  const newProjectDialogOpen = () => snapshot.context.newProjectDialogOpen;
  const banner = () => snapshot.context.banner;
  const refreshNonce = () => snapshot.context.refreshNonce;

  const bootLoading = () => snapshot.matches({ workspace: "booting" });
  const projectLoading = () => snapshot.matches({ workspace: { ready: "loadingProject" } });
  const seeding = () => snapshot.matches({ workspace: { ready: "seeding" } });
  const socketStatus = () => getSocketDisplayStatus(snapshot);

  onSettled(() => {
    const subscription = actorRef.on("NOTIFY", (event) => {
      if (event.tone === "success") {
        toast.success(event.title, { description: event.description });
      } else {
        toast.error(event.title, { description: event.description });
      }
    });
    return () => subscription.unsubscribe();
  });

  createEffect(theme, (nextTheme) => {
    applyThemePreference(nextTheme);
  });

  const handleStorage = (event: StorageEvent) => {
    if (event.key !== THEME_STORAGE_KEY) {
      return;
    }
    if (event.newValue === "light" || event.newValue === "dark") {
      setTheme(event.newValue);
    } else {
      setTheme("system");
    }
  };
  window.addEventListener("storage", handleStorage);
  onCleanup(() => window.removeEventListener("storage", handleStorage));

  const handlePopStateSync = () => {
    const nextRoute = parseLocation(window.location.pathname, window.location.search);
    if (nextRoute.kind === "ticket" || nextRoute.kind === "admin") {
      send({ type: "CLOSE_WORK_ITEM" });
      return;
    }
    const nextTab = nextRoute.tab ?? "board";
    if (nextTab !== activeTab()) {
      send({ type: "SET_TAB", tab: nextTab });
    }
    if (nextRoute.view) {
      setBoardView(nextRoute.view);
    } else if (nextTab === "board") {
      setBoardView("board");
    }
    if (nextRoute.projectKey) {
      const lower = nextRoute.projectKey.toLowerCase();
      const matched = projects().find(
        (p) => p.key.toLowerCase() === lower || p.id === nextRoute.projectKey
      );
      if (matched && matched.id !== selectedProjectId()) {
        send({ type: "SELECT_PROJECT", projectId: matched.id });
      }
    }
  };
  window.addEventListener("popstate", handlePopStateSync);
  onCleanup(() => window.removeEventListener("popstate", handlePopStateSync));

  createEffect(
    () => [route().kind, projects(), selectedProjectId(), activeTab(), boardView()] as const,
    ([routeKind, projectList, selId, tab, view]) => {
      if (routeKind !== "workspace" || projectList.length === 0) {
        return;
      }
      const selectedProject = projectList.find((p) => p.id === selId);
      if (!selectedProject) {
        return;
      }
      const targetUrl = buildWorkspaceUrl({
        projectKey: selectedProject.key,
        tab,
        view: tab === "board" ? view : null,
      });
      const currentUrl = `${window.location.pathname}${window.location.search}`;
      if (targetUrl !== currentUrl) {
        window.history.replaceState(null, "", targetUrl);
      }
    }
  );

  createEffect(
    () => [route().kind, bootLoading(), loadedTicket(), selectedProjectId(), projects()] as const,
    ([routeKind, isBooting, ticketMeta, selId, projectList]) => {
      if (routeKind !== "ticket" || isBooting || !ticketMeta || ticketMeta.projectId === selId) {
        return;
      }
      if (projectList.some((p) => p.id === ticketMeta.projectId)) {
        send({ type: "SELECT_PROJECT", projectId: ticketMeta.projectId });
      }
    }
  );

  createEffect(
    () => [route(), activeTab(), loadedTicket()] as const,
    ([currentRoute, tab, ticketMeta]) => {
      if (currentRoute.kind === "workspace") {
        document.title = `${TAB_TITLES[tab]} | Agent PM Control Plane`;
        return;
      }
      if (currentRoute.kind === "admin") {
        document.title = "Admin — Role Token Management | Agent PM Control Plane";
        return;
      }
      if (
        ticketMeta &&
        (ticketMeta.itemKey.toLowerCase() === currentRoute.idOrKey.toLowerCase() ||
          ticketMeta.id === currentRoute.idOrKey)
      ) {
        document.title = `${ticketMeta.itemKey}: ${ticketMeta.title} | Agent PM Control Plane`;
        return;
      }
      document.title = `${currentRoute.idOrKey} | Agent PM Control Plane`;
    }
  );

  const navigateToTicket = (idOrKey: string, options?: { replace?: boolean }) => {
    const targetUrl = buildTicketPath(idOrKey);
    navigate(targetUrl, options);
    if (!options?.replace) {
      window.scrollTo(0, 0);
    }
  };

  const navigateToWorkspace = (options?: {
    tab?: ActiveTab;
    projectKey?: string | null;
    replace?: boolean;
  }) => {
    const selectedProject = projects().find((p) => p.id === selectedProjectId()) ?? null;
    const nextTab = options?.tab ?? activeTab();
    const nextProjectKey =
      options?.projectKey !== undefined
        ? options.projectKey
        : (selectedProject?.key ?? loadedTicket()?.projectKey ?? null);
    const nextView = nextTab === "board" ? boardView() : null;
    const targetUrl = buildWorkspaceUrl({
      projectKey: nextProjectKey,
      tab: nextTab,
      view: nextView,
    });
    navigate(targetUrl, options);
    if (!options?.replace) {
      window.scrollTo(0, 0);
    }
  };

  const navigateToAdmin = (options?: { replace?: boolean }) => {
    const targetUrl = buildAdminPath();
    send({ type: "CLOSE_WORK_ITEM" });
    navigate(targetUrl, options);
    if (!options?.replace) {
      window.scrollTo(0, 0);
    }
  };

  const handleTicketLoaded = (detail: WorkItemDetail) => {
    document.title = `${detail.workItem.itemKey}: ${detail.workItem.title} | Agent PM Control Plane`;
    setLoadedTicket({
      id: detail.workItem.id,
      itemKey: detail.workItem.itemKey,
      title: detail.workItem.title,
      projectId: detail.project.id,
      projectKey: detail.project.key,
    });
    if (!bootLoading() && detail.project.id !== selectedProjectId()) {
      send({ type: "SELECT_PROJECT", projectId: detail.project.id });
    }
  };

  const handleMutationSuccess = (message: string) => {
    send({ type: "MUTATION_SUCCESS", message });
  };

  const pendingInboxCount = createMemo(() => {
    const currentInbox = inbox();
    return currentInbox
      ? currentInbox.pendingGates.length + currentInbox.quarantinedItems.length
      : 0;
  });

  const projectOptions = createMemo(() =>
    projects().map((project) => ({
      value: project.id,
      label: `${project.key} — ${project.name}`,
    }))
  );

  const canReadActors = () => {
    const currentActor = actor();
    return currentActor === null || hasScope(currentActor, "actors:read");
  };

  const navTabs = createMemo<readonly TabNavItem<ActiveTab>[]>(() => [
    { value: "board", label: "Board", icon: <LayoutGrid class="size-4" /> },
    { value: "dag", label: "Dependency DAG", icon: <GitBranch class="size-4" /> },
    {
      value: "inbox",
      label: "Approval Inbox",
      icon: <Inbox class="size-4" />,
      badgeCount: pendingInboxCount(),
    },
    { value: "telemetry", label: "Telemetry", icon: <Activity class="size-4" /> },
    { value: "settings", label: "Settings", icon: <Settings class="size-4" /> },
  ]);

  const renderLoadingPanel = (tab: ActiveTab) => (
    <Show when={projectLoading()}>
      <section class="rounded-xl border border-border-subtle bg-surface p-6">
        <h1 class="m-0 text-lg font-semibold text-text-primary">{TAB_TITLES[tab]}</h1>
        <p class="mt-1.5 mb-0 text-sm text-text-secondary">
          Loading project telemetry and work items…
        </p>
      </section>
    </Show>
  );

  const selectedProject = createMemo(
    () => projects().find((p) => p.id === selectedProjectId()) ?? null
  );
  const canCreateProject = () => {
    const currentActor = actor();
    return currentActor !== null && hasScope(currentActor, "projects:write");
  };
  const canWriteTasks = () => {
    const currentActor = actor();
    return currentActor !== null && hasScope(currentActor, "tasks:write");
  };
  const workerSummary = createMemo(() => {
    const wc = workerClients();
    const connectedWorkers = wc?.connectedCount ?? 0;
    const busyWorkers = wc?.busyCount ?? 0;
    const connectedReviewers = (wc?.workers ?? []).filter(
      (w) => w.connected && w.role === "reviewer"
    ).length;
    const connectedBuilders = connectedWorkers - connectedReviewers;
    const workersUnit = connectedWorkers === 1 ? "Worker" : "Workers";
    const workersLabel =
      connectedReviewers > 0
        ? busyWorkers > 0
          ? `${connectedWorkers} ${workersUnit} (${connectedBuilders}B/${connectedReviewers}R · ${busyWorkers} busy)`
          : `${connectedWorkers} ${workersUnit} (${connectedBuilders}B/${connectedReviewers}R)`
        : busyWorkers > 0
          ? `${connectedWorkers} ${workersUnit} (${busyWorkers} busy)`
          : `${connectedWorkers} ${workersUnit}`;
    const workersAriaLabel =
      connectedReviewers > 0
        ? `${connectedWorkers} ${workersUnit} (${connectedBuilders} builder, ${connectedReviewers} reviewer) — view in Telemetry`
        : `${workersLabel} — view in Telemetry`;
    return { connectedWorkers, workersLabel, workersAriaLabel };
  });

  const backLabel = () => `Back to ${TAB_TITLES[activeTab()]}`;
  const backHref = createMemo(() =>
    buildWorkspaceUrl({
      projectKey: selectedProject()?.key ?? loadedTicket()?.projectKey ?? null,
      tab: activeTab(),
      view: activeTab() === "board" ? boardView() : null,
    })
  );

  return (
    <Tabs
      value={route().kind === "workspace" ? activeTab() : null}
      onValueChange={(tab) => {
        send({ type: "SET_TAB", tab });
        if (route().kind !== "workspace") {
          navigateToWorkspace({ tab });
        }
      }}
      class="flex min-h-screen flex-col bg-canvas text-text-primary"
    >
      <a
        href="#main-content"
        class="sr-only focus:not-sr-only focus:fixed focus:top-3 focus:left-3 focus:z-200 focus:rounded-md focus:bg-accent-solid focus:px-3 focus:py-2 focus:text-sm focus:font-semibold focus:text-accent-contrast focus:no-underline"
      >
        Skip to main content
      </a>

      <header class="sticky top-0 z-40 border-b border-border-subtle bg-surface/90 backdrop-blur-md">
        <div class="mx-auto flex w-full max-w-[1680px] flex-col gap-2.5 px-4 pt-3 pb-2 sm:px-6">
          <div class="flex flex-wrap items-center justify-between gap-3">
            <div class="flex flex-wrap items-center gap-3">
              <a
                href={backHref()}
                class="inline-flex items-center gap-2 text-sm font-semibold tracking-tight text-text-primary no-underline hover:text-accent"
                onClick={(event) => {
                  if (route().kind === "workspace" || !isPlainLeftClick(event)) {
                    if (route().kind === "workspace" && isPlainLeftClick(event)) {
                      event.preventDefault();
                    }
                    return;
                  }
                  event.preventDefault();
                  navigateToWorkspace();
                }}
              >
                <span
                  class="inline-flex size-2.5 rounded-full bg-accent-solid ring-4 ring-accent-soft"
                  aria-hidden="true"
                />
                <span>Agent PM Control Plane</span>
              </a>

              <Show when={projects().length > 0}>
                <div class="flex flex-wrap items-center gap-2">
                  <div class="flex items-center gap-2">
                    <Label id={projectLabelId} for={projectSelectId} class="sr-only sm:not-sr-only">
                      Project
                    </Label>
                    <Select
                      id={projectSelectId}
                      ariaLabelledBy={projectLabelId}
                      value={selectedProjectId()}
                      onValueChange={(next) => {
                        const nextId = next || null;
                        send({ type: "SELECT_PROJECT", projectId: nextId });
                        if (route().kind !== "workspace") {
                          const nextProj = projects().find((p) => p.id === nextId);
                          navigateToWorkspace({
                            projectKey: nextProj?.key ?? nextId,
                            tab: activeTab(),
                          });
                        }
                      }}
                      options={projectOptions()}
                      placeholder="Select project…"
                      class="w-56 sm:w-64"
                    />
                  </div>
                  <Show when={canCreateProject()}>
                    <Button
                      size="sm"
                      onClick={() => send({ type: "SET_NEW_PROJECT_DIALOG", open: true })}
                    >
                      <Plus class="size-3.5 shrink-0" aria-hidden="true" />
                      <span>New Project</span>
                    </Button>
                  </Show>
                </div>
              </Show>
            </div>

            <div class="flex flex-wrap items-center gap-2">
              <Show when={canReadActors()}>
                <a
                  href={buildAdminPath()}
                  data-touch-target="true"
                  class={cx(
                    "inline-flex h-8 items-center gap-1.5 rounded-md border px-2.5 text-xs font-medium no-underline transition-colors forced-colors:aria-[current=page]:border-[Highlight] forced-colors:aria-[current=page]:outline-2 forced-colors:aria-[current=page]:-outline-offset-2 forced-colors:aria-[current=page]:outline-[Highlight]",
                    route().kind === "admin"
                      ? "border-accent bg-accent-soft text-accent"
                      : "border-border-subtle bg-surface text-text-secondary hover:bg-surface-muted hover:text-text-primary"
                  )}
                  aria-current={route().kind === "admin" ? "page" : undefined}
                  onClick={(event) => {
                    if (!isPlainLeftClick(event)) {
                      return;
                    }
                    event.preventDefault();
                    navigateToAdmin();
                  }}
                >
                  <Shield class="size-3.5 shrink-0" aria-hidden="true" />
                  <span>Admin</span>
                </a>
              </Show>

              <Show when={devMode()}>
                <Button
                  variant="primary"
                  size="sm"
                  disabled={seeding()}
                  onClick={() => send({ type: "SEED_DEMO" })}
                >
                  <Sparkles class="size-3.5 shrink-0" aria-hidden="true" />
                  <span>{seeding() ? "Loading Demo…" : "Load Demo Data"}</span>
                </Button>
              </Show>

              <span
                class={cx(
                  "inline-flex h-7 items-center gap-1.5 rounded-full border px-2.5 text-xs font-medium",
                  socketStatus() === "connected"
                    ? "border-transparent bg-status-done-bg text-status-done-fg"
                    : socketStatus() === "reconnecting"
                      ? "border-transparent bg-status-active-bg text-status-active-fg"
                      : "border-border-subtle bg-surface-muted text-text-secondary"
                )}
                data-state={socketStatus()}
              >
                <span
                  class={cx(
                    "size-2 rounded-full",
                    socketStatus() === "connected"
                      ? "bg-status-done-fg animate-pulse"
                      : socketStatus() === "reconnecting"
                        ? "bg-status-active-fg"
                        : "bg-status-muted-fg"
                  )}
                  aria-hidden="true"
                />
                <span>
                  {socketStatus() === "connected"
                    ? "Live WS"
                    : socketStatus() === "reconnecting"
                      ? "Reconnecting"
                      : "Offline"}
                </span>
              </span>

              <Show when={selectedProject()}>
                <button
                  type="button"
                  class={cx(
                    "inline-flex h-7 items-center gap-1.5 rounded-full border px-2.5 text-xs font-medium transition-colors forced-colors:data-[state=active]:border-[Highlight]",
                    workerSummary().connectedWorkers > 0
                      ? "border-accent/50 bg-accent-soft text-accent hover:border-accent"
                      : "border-border-subtle bg-surface-muted text-text-secondary hover:border-border-strong hover:text-text-primary"
                  )}
                  data-state={workerSummary().connectedWorkers > 0 ? "active" : "idle"}
                  aria-label={workerSummary().workersAriaLabel}
                  onClick={() => {
                    send({ type: "SET_TAB", tab: "telemetry" });
                    if (route().kind !== "workspace") {
                      navigateToWorkspace({ tab: "telemetry" });
                    }
                  }}
                >
                  <Cpu class="size-3 shrink-0" aria-hidden="true" />
                  <span class="tabular-nums">{workerSummary().workersLabel}</span>
                </button>
              </Show>

              <Show when={actor()}>
                {(a) => (
                  <span class="hidden h-7 items-center rounded-full border border-border-subtle bg-surface-muted px-2.5 font-mono text-xs font-medium text-text-secondary xl:inline-flex">
                    {a().displayName} ({a().role})
                  </span>
                )}
              </Show>

              <SegmentedControl
                ariaLabel="Color theme"
                value={theme()}
                onValueChange={setTheme}
                options={THEME_OPTIONS}
              />
            </div>
          </div>

          <Show when={route().kind !== "admin"}>
            <nav aria-label="Primary" class="border-t border-border-subtle/70 pt-1.5">
              <TabsNavList ariaLabel="Control plane sections" items={navTabs()} />
            </nav>
          </Show>
        </div>
      </header>

      <main
        id="main-content"
        class="mx-auto flex w-full max-w-[1680px] flex-1 flex-col gap-4 px-4 py-5 outline-none sm:px-6"
        tabindex={-1}
      >
        <Show when={banner()}>
          {(b) => (
            <div
              class={cx(
                "flex flex-wrap items-center justify-between gap-3 rounded-lg border px-3.5 py-2.5 text-sm font-medium",
                BANNER_TONE_CLASSES[b().tone]
              )}
              data-tone={b().tone}
              role={b().tone === "error" ? "alert" : "status"}
              aria-live={b().tone === "error" ? "assertive" : "polite"}
            >
              <div class="flex items-center gap-2">
                <Show
                  when={b().tone === "error"}
                  fallback={
                    <Show
                      when={b().tone === "success"}
                      fallback={<Info class="size-4 shrink-0" aria-hidden="true" />}
                    >
                      <CheckCircle2 class="size-4 shrink-0" aria-hidden="true" />
                    </Show>
                  }
                >
                  <AlertCircle class="size-4 shrink-0" aria-hidden="true" />
                </Show>
                <span>{b().text}</span>
              </div>
              <Button size="sm" onClick={() => send({ type: "DISMISS_BANNER" })}>
                Dismiss
              </Button>
            </div>
          )}
        </Show>

        <Switch
          fallback={
            <>
              <Show when={bootLoading()}>
                <section class="rounded-xl border border-border-subtle bg-surface p-6">
                  <h1 class="m-0 text-lg font-semibold text-text-primary">
                    Control Plane Workspace
                  </h1>
                  <p class="mt-1.5 mb-0 text-sm text-text-secondary">
                    Connecting to control plane…
                  </p>
                </section>
              </Show>

              <Show when={!bootLoading() && projects().length === 0}>
                <section class="mx-auto my-8 flex w-full max-w-xl flex-col items-start gap-3 rounded-xl border border-border-subtle bg-surface p-6 shadow-xs">
                  <h1 class="m-0 text-lg font-semibold tracking-tight text-text-primary">
                    No Projects Found
                  </h1>
                  <Show
                    when={canCreateProject()}
                    fallback={
                      <p class="m-0 text-sm leading-relaxed text-text-secondary">
                        No projects exist yet. An administrator with{" "}
                        <span class="font-mono">projects:write</span> access can create the first
                        project.
                      </p>
                    }
                  >
                    <p class="m-0 text-sm leading-relaxed text-text-secondary">
                      {devMode()
                        ? "Create your first project to start coordinating agent execution, or click Load Demo Data to explore the seeded CORE workspace."
                        : "Create your first project to start coordinating agent execution across your repositories."}
                    </p>
                    <div class="mt-1 flex flex-wrap items-center gap-2">
                      <Button
                        variant="primary"
                        onClick={() => send({ type: "SET_NEW_PROJECT_DIALOG", open: true })}
                      >
                        <Plus class="size-4 shrink-0" aria-hidden="true" />
                        <span>Create Project</span>
                      </Button>
                      <Show when={devMode()}>
                        <Button disabled={seeding()} onClick={() => send({ type: "SEED_DEMO" })}>
                          <Sparkles class="size-4 shrink-0" aria-hidden="true" />
                          <span>{seeding() ? "Loading Demo Data…" : "Load Demo Data"}</span>
                        </Button>
                      </Show>
                    </div>
                  </Show>
                </section>
              </Show>

              <Show when={!bootLoading() && selectedProjectId()}>
                <TabsPanel value="board">
                  <Show when={board()} fallback={renderLoadingPanel("board")}>
                    {(b) => (
                      <BoardView
                        board={b()}
                        viewMode={boardView()}
                        onViewModeChange={(nextView) => {
                          setBoardView(nextView);
                          writeStoredBoardView(nextView);
                        }}
                        canWriteTasks={canWriteTasks()}
                        onSelectWorkItem={(id) => send({ type: "OPEN_WORK_ITEM", workItemId: id })}
                        onOpenNewItem={() => send({ type: "SET_NEW_ITEM_DIALOG", open: true })}
                        onMutated={handleMutationSuccess}
                      />
                    )}
                  </Show>
                </TabsPanel>

                <TabsPanel value="dag">
                  <Show when={dag()} fallback={renderLoadingPanel("dag")}>
                    {(d) => (
                      <DagView
                        dag={d()}
                        onSelectWorkItem={(id) => send({ type: "OPEN_WORK_ITEM", workItemId: id })}
                        onMutated={handleMutationSuccess}
                      />
                    )}
                  </Show>
                </TabsPanel>

                <TabsPanel value="inbox">
                  <Show when={inbox()} fallback={renderLoadingPanel("inbox")}>
                    {(i) => (
                      <InboxView
                        inbox={i()}
                        repositories={repositories()}
                        refreshNonce={refreshNonce()}
                        onSelectWorkItem={(id) => send({ type: "OPEN_WORK_ITEM", workItemId: id })}
                        onMutated={handleMutationSuccess}
                      />
                    )}
                  </Show>
                </TabsPanel>

                <TabsPanel value="telemetry">
                  <Show when={telemetry()} fallback={renderLoadingPanel("telemetry")}>
                    {(t) => (
                      <TelemetryView
                        telemetry={t()}
                        fallbackItems={board()?.items ?? []}
                        workerClients={workerClients()}
                        projectKey={selectedProject()?.key ?? null}
                        onSelectWorkItem={(id) => send({ type: "OPEN_WORK_ITEM", workItemId: id })}
                      />
                    )}
                  </Show>
                </TabsPanel>

                <TabsPanel value="settings">
                  <Show
                    when={(() => {
                      const proj = selectedProject();
                      const vcs = vcsSettings();
                      return proj && vcs ? { proj, vcs } : null;
                    })()}
                    fallback={renderLoadingPanel("settings")}
                  >
                    {(s) => (
                      <ProjectSettingsView
                        project={s().proj}
                        vcsSettings={s().vcs}
                        vcsProviders={vcsProviders()}
                        repositories={repositories()}
                        onMutated={handleMutationSuccess}
                      />
                    )}
                  </Show>
                </TabsPanel>
              </Show>
            </>
          }
        >
          <Match
            when={(() => {
              const r = route();
              return r.kind === "ticket" ? r.idOrKey : null;
            })()}
          >
            {(idOrKey) => (
              <TicketDetailView
                idOrKey={idOrKey()}
                refreshNonce={refreshNonce()}
                backLabel={backLabel()}
                backHref={backHref()}
                onNavigateWorkspace={() => navigateToWorkspace()}
                onNavigateTicket={navigateToTicket}
                onTicketLoaded={handleTicketLoaded}
                onMutated={handleMutationSuccess}
              />
            )}
          </Match>

          <Match when={route().kind === "admin"}>
            <Show
              when={!bootLoading()}
              fallback={
                <section class="rounded-xl border border-border-subtle bg-surface p-6">
                  <h1 class="m-0 text-lg font-semibold text-text-primary">
                    Admin — Role Token Management
                  </h1>
                  <p class="mt-1.5 mb-0 text-sm text-text-secondary">
                    Connecting to control plane…
                  </p>
                </section>
              }
            >
              <AdminTokensView
                currentActor={actor()}
                projectKey={selectedProject()?.key ?? null}
                refreshNonce={refreshNonce()}
                backHref={backHref()}
                backLabel={(() => {
                  const sp = selectedProject();
                  return sp ? `Back to ${sp.key} Workspace` : "Back to Workspace";
                })()}
                onNavigateWorkspace={() => navigateToWorkspace()}
                onMutated={handleMutationSuccess}
              />
            </Show>
          </Match>
        </Switch>
      </main>

      <WorkItemDialog
        workItemId={selectedWorkItemId()}
        repositories={repositories()}
        refreshNonce={refreshNonce()}
        onClose={() => send({ type: "CLOSE_WORK_ITEM" })}
        onSelectWorkItem={(id) => send({ type: "OPEN_WORK_ITEM", workItemId: id })}
        onOpenFullPage={(itemKey) => navigateToTicket(itemKey)}
        onMutated={handleMutationSuccess}
      />

      <Show when={selectedProjectId()}>
        {(projectId) => (
          <NewWorkItemDialog
            open={newItemDialogOpen()}
            projectId={projectId()}
            repositories={repositories()}
            existingItems={board()?.items ?? []}
            onClose={() => send({ type: "SET_NEW_ITEM_DIALOG", open: false })}
            onCreated={(created) =>
              handleMutationSuccess(`Created ${created.itemKey}: ${created.title}`)
            }
          />
        )}
      </Show>

      <Show when={canCreateProject()}>
        <NewProjectDialog
          open={newProjectDialogOpen()}
          onClose={() => send({ type: "SET_NEW_PROJECT_DIALOG", open: false })}
          onCreated={(project) => {
            send({ type: "PROJECT_CREATED", project });
            if (route().kind !== "workspace") {
              navigateToWorkspace({ projectKey: project.key, tab: "board" });
            }
          }}
        />
      </Show>

      <ToastRegion />
    </Tabs>
  );
}
