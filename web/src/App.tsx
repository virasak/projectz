import { useActorRef, useSelector } from "@xstate/react";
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
} from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import { hasScope, type WorkItemDetail } from "./api";
import { NewProjectDialog } from "./components/NewProjectDialog";
import { NewWorkItemDialog } from "./components/NewWorkItemDialog";
import { BANNER_TONE_CLASSES } from "./components/StatusBadge";
import { Button } from "./components/ui/Button";
import { cx } from "./components/ui/classes";
import { Label } from "./components/ui/Field";
import {
  SegmentedControl,
  type SegmentedOption,
} from "./components/ui/SegmentedControl";
import { Select } from "./components/ui/Select";
import { Tabs, TabsNavList, TabsPanel, type TabNavItem } from "./components/ui/Tabs";
import { ToastRegion, toast } from "./components/ui/Toast";
import { WorkItemDialog } from "./components/WorkItemDialog";
import {
  getSocketDisplayStatus,
  workspaceMachine,
  type ActiveTab,
} from "./machines/workspaceMachine";
import {
  buildAdminPath,
  buildTicketPath,
  buildWorkspaceUrl,
  isPlainLeftClick,
  parseLocation,
  type AppRoute,
  type BoardViewMode,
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
  const projectSelectId = useId();
  const projectLabelId = useId();
  const [theme, setTheme] = useState<ThemePreference>(() => readStoredTheme());
  const [route, setRoute] = useState<AppRoute>(() =>
    parseLocation(window.location.pathname, window.location.search)
  );
  const [initialRoute] = useState<AppRoute>(() => route);
  const [boardView, setBoardView] = useState<BoardViewMode>(() =>
    initialRoute.kind === "workspace" && initialRoute.view
      ? initialRoute.view
      : readStoredBoardView()
  );
  const [loadedTicket, setLoadedTicket] = useState<LoadedTicketMeta | null>(null);

  const actorRef = useActorRef(workspaceMachine, {
    input: {
      initialTab:
        initialRoute.kind === "workspace" && initialRoute.tab
          ? initialRoute.tab
          : undefined,
      initialProjectKey:
        initialRoute.kind === "workspace" ? initialRoute.projectKey : null,
    },
  });

  const devMode = useSelector(actorRef, (s) => s.context.devMode);
  const actor = useSelector(actorRef, (s) => s.context.actor);
  const projects = useSelector(actorRef, (s) => s.context.projects);
  const selectedProjectId = useSelector(actorRef, (s) => s.context.selectedProjectId);
  const activeTab = useSelector(actorRef, (s) => s.context.activeTab);
  const repositories = useSelector(actorRef, (s) => s.context.repositories);
  const vcsSettings = useSelector(actorRef, (s) => s.context.vcsSettings);
  const vcsProviders = useSelector(actorRef, (s) => s.context.vcsProviders);
  const board = useSelector(actorRef, (s) => s.context.board);
  const dag = useSelector(actorRef, (s) => s.context.dag);
  const inbox = useSelector(actorRef, (s) => s.context.inbox);
  const telemetry = useSelector(actorRef, (s) => s.context.telemetry);
  const workerClients = useSelector(actorRef, (s) => s.context.workerClients);
  const selectedWorkItemId = useSelector(actorRef, (s) => s.context.selectedWorkItemId);
  const newItemDialogOpen = useSelector(actorRef, (s) => s.context.newItemDialogOpen);
  const newProjectDialogOpen = useSelector(actorRef, (s) => s.context.newProjectDialogOpen);
  const banner = useSelector(actorRef, (s) => s.context.banner);
  const refreshNonce = useSelector(actorRef, (s) => s.context.refreshNonce);

  const bootLoading = useSelector(actorRef, (s) => s.matches({ workspace: "booting" }));
  const projectLoading = useSelector(actorRef, (s) =>
    s.matches({ workspace: { ready: "loadingProject" } })
  );
  const seeding = useSelector(actorRef, (s) => s.matches({ workspace: { ready: "seeding" } }));
  const socketStatus = useSelector(actorRef, getSocketDisplayStatus);

  const projectsRef = useRef(projects);
  projectsRef.current = projects;
  const selectedProjectIdRef = useRef(selectedProjectId);
  selectedProjectIdRef.current = selectedProjectId;
  const activeTabRef = useRef(activeTab);
  activeTabRef.current = activeTab;

  useEffect(() => {
    const subscription = actorRef.on("NOTIFY", (event) => {
      if (event.tone === "success") {
        toast.success(event.title, { description: event.description });
      } else {
        toast.error(event.title, { description: event.description });
      }
    });
    return () => subscription.unsubscribe();
  }, [actorRef]);

  useEffect(() => {
    applyThemePreference(theme);
  }, [theme]);

  useEffect(() => {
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
    return () => window.removeEventListener("storage", handleStorage);
  }, []);

  useEffect(() => {
    const handlePopState = () => {
      const nextRoute = parseLocation(window.location.pathname, window.location.search);
      setRoute(nextRoute);
      if (nextRoute.kind === "ticket" || nextRoute.kind === "admin") {
        actorRef.send({ type: "CLOSE_WORK_ITEM" });
        return;
      }
      const nextTab = nextRoute.tab ?? "board";
      if (nextTab !== activeTabRef.current) {
        actorRef.send({ type: "SET_TAB", tab: nextTab });
      }
      if (nextRoute.view) {
        setBoardView(nextRoute.view);
      } else if (nextTab === "board") {
        setBoardView("board");
      }
      if (nextRoute.projectKey) {
        const lower = nextRoute.projectKey.toLowerCase();
        const matched = projectsRef.current.find(
          (p) => p.key.toLowerCase() === lower || p.id === nextRoute.projectKey
        );
        if (matched && matched.id !== selectedProjectIdRef.current) {
          actorRef.send({ type: "SELECT_PROJECT", projectId: matched.id });
        }
      }
    };
    window.addEventListener("popstate", handlePopState);
    return () => window.removeEventListener("popstate", handlePopState);
  }, [actorRef]);

  useEffect(() => {
    if (route.kind !== "workspace" || projects.length === 0) {
      return;
    }
    const selectedProject = projects.find((p) => p.id === selectedProjectId);
    if (!selectedProject) {
      return;
    }
    const targetUrl = buildWorkspaceUrl({
      projectKey: selectedProject.key,
      tab: activeTab,
      view: activeTab === "board" ? boardView : null,
    });
    const currentUrl = `${window.location.pathname}${window.location.search}`;
    if (targetUrl !== currentUrl) {
      window.history.replaceState(null, "", targetUrl);
    }
  }, [route.kind, projects, selectedProjectId, activeTab, boardView]);

  useEffect(() => {
    if (
      route.kind !== "ticket" ||
      bootLoading ||
      !loadedTicket ||
      loadedTicket.projectId === selectedProjectId
    ) {
      return;
    }
    if (projects.some((p) => p.id === loadedTicket.projectId)) {
      actorRef.send({ type: "SELECT_PROJECT", projectId: loadedTicket.projectId });
    }
  }, [actorRef, route.kind, bootLoading, loadedTicket, selectedProjectId, projects]);

  useEffect(() => {
    if (route.kind === "workspace") {
      document.title = `${TAB_TITLES[activeTab]} | Agent PM Control Plane`;
      return;
    }
    if (route.kind === "admin") {
      document.title = "Admin — Role Token Management | Agent PM Control Plane";
      return;
    }
    if (
      loadedTicket &&
      (loadedTicket.itemKey.toLowerCase() === route.idOrKey.toLowerCase() ||
        loadedTicket.id === route.idOrKey)
    ) {
      document.title = `${loadedTicket.itemKey}: ${loadedTicket.title} | Agent PM Control Plane`;
      return;
    }
    document.title = `${route.idOrKey} | Agent PM Control Plane`;
  }, [route, activeTab, loadedTicket]);

  const navigateToTicket = (idOrKey: string, options?: { replace?: boolean }) => {
    const targetUrl = buildTicketPath(idOrKey);
    const currentUrl = `${window.location.pathname}${window.location.search}`;
    if (targetUrl !== currentUrl) {
      if (options?.replace) {
        window.history.replaceState(null, "", targetUrl);
      } else {
        window.history.pushState(null, "", targetUrl);
      }
    }
    setRoute({ kind: "ticket", idOrKey });
    if (!options?.replace) {
      window.scrollTo(0, 0);
    }
  };

  const navigateToWorkspace = (options?: {
    tab?: ActiveTab;
    projectKey?: string | null;
    replace?: boolean;
  }) => {
    const selectedProject = projects.find((p) => p.id === selectedProjectId) ?? null;
    const nextTab = options?.tab ?? activeTab;
    const nextProjectKey =
      options?.projectKey !== undefined
        ? options.projectKey
        : (selectedProject?.key ?? loadedTicket?.projectKey ?? null);
    const nextView = nextTab === "board" ? boardView : null;
    const targetUrl = buildWorkspaceUrl({
      projectKey: nextProjectKey,
      tab: nextTab,
      view: nextView,
    });
    const currentUrl = `${window.location.pathname}${window.location.search}`;
    if (targetUrl !== currentUrl) {
      if (options?.replace) {
        window.history.replaceState(null, "", targetUrl);
      } else {
        window.history.pushState(null, "", targetUrl);
      }
    }
    setRoute({
      kind: "workspace",
      projectKey: nextProjectKey,
      tab: nextTab,
      view: nextView,
    });
    if (!options?.replace) {
      window.scrollTo(0, 0);
    }
  };

  const navigateToAdmin = (options?: { replace?: boolean }) => {
    const targetUrl = buildAdminPath();
    const currentUrl = `${window.location.pathname}${window.location.search}`;
    if (targetUrl !== currentUrl) {
      if (options?.replace) {
        window.history.replaceState(null, "", targetUrl);
      } else {
        window.history.pushState(null, "", targetUrl);
      }
    }
    actorRef.send({ type: "CLOSE_WORK_ITEM" });
    setRoute({ kind: "admin" });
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
    if (!bootLoading && detail.project.id !== selectedProjectId) {
      actorRef.send({ type: "SELECT_PROJECT", projectId: detail.project.id });
    }
  };

  const handleMutationSuccess = (message: string) => {
    actorRef.send({ type: "MUTATION_SUCCESS", message });
  };

  const pendingInboxCount = inbox
    ? inbox.pendingGates.length + inbox.quarantinedItems.length
    : 0;

  const projectOptions = projects.map((project) => ({
    value: project.id,
    label: `${project.key} — ${project.name}`,
  }));

  const canReadActors = actor === null || hasScope(actor, "actors:read");
  const navTabs: readonly TabNavItem<ActiveTab>[] = [
    { value: "board", label: "Board", icon: <LayoutGrid className="size-4" /> },
    { value: "dag", label: "Dependency DAG", icon: <GitBranch className="size-4" /> },
    {
      value: "inbox",
      label: "Approval Inbox",
      icon: <Inbox className="size-4" />,
      badgeCount: pendingInboxCount,
    },
    { value: "telemetry", label: "Telemetry", icon: <Activity className="size-4" /> },
    { value: "settings", label: "Settings", icon: <Settings className="size-4" /> },
  ];

  const renderLoadingPanel = (tab: ActiveTab) =>
    projectLoading ? (
      <section className="rounded-xl border border-border-subtle bg-surface p-6">
        <h1 className="m-0 text-lg font-semibold text-text-primary">{TAB_TITLES[tab]}</h1>
        <p className="mt-1.5 mb-0 text-sm text-text-secondary">
          Loading project telemetry and work items…
        </p>
      </section>
    ) : null;

  const selectedProject = projects.find((p) => p.id === selectedProjectId) ?? null;
  const canCreateProject = actor !== null && hasScope(actor, "projects:write");
  const canWriteTasks = actor !== null && hasScope(actor, "tasks:write");
  const connectedWorkers = workerClients?.connectedCount ?? 0;
  const busyWorkers = workerClients?.busyCount ?? 0;
  const connectedReviewers = (workerClients?.workers ?? []).filter(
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
  const backLabel = `Back to ${TAB_TITLES[activeTab]}`;
  const backHref = buildWorkspaceUrl({
    projectKey: selectedProject?.key ?? loadedTicket?.projectKey ?? null,
    tab: activeTab,
    view: activeTab === "board" ? boardView : null,
  });

  return (
    <Tabs
      value={route.kind === "workspace" ? activeTab : null}
      onValueChange={(tab) => {
        actorRef.send({ type: "SET_TAB", tab });
        if (route.kind !== "workspace") {
          navigateToWorkspace({ tab });
        }
      }}
      className="flex min-h-dvh flex-col bg-canvas text-text-primary"
    >
      <a
        href="#main-content"
        className="sr-only focus:not-sr-only focus:fixed focus:top-3 focus:left-3 focus:z-1000 focus:rounded-md focus:bg-accent-solid focus:px-4 focus:py-2.5 focus:text-sm focus:font-semibold focus:text-accent-contrast focus:no-underline"
      >
        Skip to main content
      </a>

      <header className="sticky top-0 z-40 border-b border-border-subtle bg-surface/90 backdrop-blur-md">
        <div className="mx-auto flex w-full max-w-[1680px] flex-col gap-2.5 px-4 pt-3 pb-2 sm:px-6">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex flex-wrap items-center gap-3">
              <a
                href={backHref}
                className="inline-flex items-center gap-2 text-sm font-semibold tracking-tight text-text-primary no-underline hover:text-accent"
                onClick={(event) => {
                  if (route.kind === "workspace" || !isPlainLeftClick(event)) {
                    if (route.kind === "workspace" && isPlainLeftClick(event)) {
                      event.preventDefault();
                    }
                    return;
                  }
                  event.preventDefault();
                  navigateToWorkspace();
                }}
              >
                <span
                  className="inline-flex size-2.5 rounded-full bg-accent-solid ring-4 ring-accent-soft"
                  aria-hidden="true"
                />
                <span>Agent PM Control Plane</span>
              </a>

              {projects.length > 0 ? (
                <div className="flex flex-wrap items-center gap-2">
                  <div className="flex items-center gap-2">
                    <Label id={projectLabelId} htmlFor={projectSelectId} className="sr-only sm:not-sr-only">
                      Project
                    </Label>
                    <Select
                      id={projectSelectId}
                      ariaLabelledBy={projectLabelId}
                      value={selectedProjectId}
                      onValueChange={(next) => {
                        const nextId = next || null;
                        actorRef.send({ type: "SELECT_PROJECT", projectId: nextId });
                        if (route.kind !== "workspace") {
                          const nextProj = projects.find((p) => p.id === nextId);
                          navigateToWorkspace({
                            projectKey: nextProj?.key ?? nextId,
                            tab: activeTab,
                          });
                        }
                      }}
                      options={projectOptions}
                      placeholder="Select project…"
                      className="w-56 sm:w-64"
                    />
                  </div>
                  {canCreateProject ? (
                    <Button
                      size="sm"
                      onClick={() => actorRef.send({ type: "SET_NEW_PROJECT_DIALOG", open: true })}
                    >
                      <Plus className="size-3.5 shrink-0" aria-hidden="true" />
                      <span>New Project</span>
                    </Button>
                  ) : null}
                </div>
              ) : null}
            </div>

            <div className="flex flex-wrap items-center gap-2">
              {canReadActors ? (
                <a
                  href={buildAdminPath()}
                  data-touch-target="true"
                  className={cx(
                    "inline-flex h-8 items-center gap-1.5 rounded-md border px-2.5 text-xs font-medium no-underline transition-colors forced-colors:aria-[current=page]:border-[Highlight] forced-colors:aria-[current=page]:outline-2 forced-colors:aria-[current=page]:-outline-offset-2 forced-colors:aria-[current=page]:outline-[Highlight]",
                    route.kind === "admin"
                      ? "border-accent bg-accent-soft text-accent"
                      : "border-border-subtle bg-surface text-text-secondary hover:bg-surface-muted hover:text-text-primary"
                  )}
                  aria-current={route.kind === "admin" ? "page" : undefined}
                  onClick={(event) => {
                    if (!isPlainLeftClick(event)) {
                      return;
                    }
                    event.preventDefault();
                    navigateToAdmin();
                  }}
                >
                  <Shield className="size-3.5 shrink-0" aria-hidden="true" />
                  <span>Admin</span>
                </a>
              ) : null}

              {devMode ? (
                <Button
                  variant="primary"
                  size="sm"
                  disabled={seeding}
                  onClick={() => actorRef.send({ type: "SEED_DEMO" })}
                >
                  <Sparkles className="size-3.5 shrink-0" aria-hidden="true" />
                  <span>{seeding ? "Loading Demo…" : "Load Demo Data"}</span>
                </Button>
              ) : null}

              <span
                className={cx(
                  "inline-flex h-7 items-center gap-1.5 rounded-full border px-2.5 text-xs font-medium",
                  socketStatus === "connected"
                    ? "border-transparent bg-status-done-bg text-status-done-fg"
                    : socketStatus === "reconnecting"
                      ? "border-transparent bg-status-active-bg text-status-active-fg"
                      : "border-border-subtle bg-surface-muted text-text-secondary"
                )}
                data-state={socketStatus}
              >
                <span
                  className={cx(
                    "size-2 rounded-full",
                    socketStatus === "connected"
                      ? "bg-status-done-fg animate-pulse"
                      : socketStatus === "reconnecting"
                        ? "bg-status-active-fg"
                        : "bg-status-muted-fg"
                  )}
                  aria-hidden="true"
                />
                <span>
                  {socketStatus === "connected"
                    ? "Live WS"
                    : socketStatus === "reconnecting"
                      ? "Reconnecting"
                      : "Offline"}
                </span>
              </span>

              {selectedProject ? (
                <button
                  type="button"
                  className={cx(
                    "inline-flex h-7 items-center gap-1.5 rounded-full border px-2.5 text-xs font-medium transition-colors forced-colors:data-[state=active]:border-[Highlight]",
                    connectedWorkers > 0
                      ? "border-accent/50 bg-accent-soft text-accent hover:border-accent"
                      : "border-border-subtle bg-surface-muted text-text-secondary hover:border-border-strong hover:text-text-primary"
                  )}
                  data-state={connectedWorkers > 0 ? "active" : "idle"}
                  aria-label={workersAriaLabel}
                  onClick={() => {
                    actorRef.send({ type: "SET_TAB", tab: "telemetry" });
                    if (route.kind !== "workspace") {
                      navigateToWorkspace({ tab: "telemetry" });
                    }
                  }}
                >
                  <Cpu className="size-3 shrink-0" aria-hidden="true" />
                  <span className="tabular-nums">{workersLabel}</span>
                </button>
              ) : null}

              {actor ? (
                <span className="hidden h-7 items-center rounded-full border border-border-subtle bg-surface-muted px-2.5 font-mono text-xs font-medium text-text-secondary xl:inline-flex">
                  {actor.displayName} ({actor.role})
                </span>
              ) : null}

              <SegmentedControl
                ariaLabel="Color theme"
                value={theme}
                onValueChange={setTheme}
                options={THEME_OPTIONS}
              />
            </div>
          </div>

          {route.kind !== "admin" ? (
            <nav aria-label="Primary" className="border-t border-border-subtle/70 pt-1.5">
              <TabsNavList ariaLabel="Control plane sections" items={navTabs} />
            </nav>
          ) : null}
        </div>
      </header>

      <main
        id="main-content"
        className="mx-auto flex w-full max-w-[1680px] flex-1 flex-col gap-4 px-4 py-5 outline-none sm:px-6"
        tabIndex={-1}
      >
        {banner ? (
          <div
            className={cx(
              "flex flex-wrap items-center justify-between gap-3 rounded-lg border px-3.5 py-2.5 text-sm font-medium",
              BANNER_TONE_CLASSES[banner.tone]
            )}
            data-tone={banner.tone}
            role={banner.tone === "error" ? "alert" : "status"}
            aria-live={banner.tone === "error" ? "assertive" : "polite"}
          >
            <div className="flex items-center gap-2">
              {banner.tone === "error" ? (
                <AlertCircle className="size-4 shrink-0" aria-hidden="true" />
              ) : banner.tone === "success" ? (
                <CheckCircle2 className="size-4 shrink-0" aria-hidden="true" />
              ) : (
                <Info className="size-4 shrink-0" aria-hidden="true" />
              )}
              <span>{banner.text}</span>
            </div>
            <Button size="sm" onClick={() => actorRef.send({ type: "DISMISS_BANNER" })}>
              Dismiss
            </Button>
          </div>
        ) : null}

        {route.kind === "ticket" ? (
          <TicketDetailView
            idOrKey={route.idOrKey}
            refreshNonce={refreshNonce}
            backLabel={backLabel}
            backHref={backHref}
            onNavigateWorkspace={() => navigateToWorkspace()}
            onNavigateTicket={navigateToTicket}
            onTicketLoaded={handleTicketLoaded}
            onMutated={handleMutationSuccess}
          />
        ) : route.kind === "admin" ? (
          bootLoading ? (
            <section className="rounded-xl border border-border-subtle bg-surface p-6">
              <h1 className="m-0 text-lg font-semibold text-text-primary">
                Admin — Role Token Management
              </h1>
              <p className="mt-1.5 mb-0 text-sm text-text-secondary">
                Connecting to control plane…
              </p>
            </section>
          ) : (
            <AdminTokensView
              currentActor={actor}
              projectKey={selectedProject?.key ?? null}
              refreshNonce={refreshNonce}
              backHref={backHref}
              backLabel={
                selectedProject ? `Back to ${selectedProject.key} Workspace` : "Back to Workspace"
              }
              onNavigateWorkspace={() => navigateToWorkspace()}
              onMutated={handleMutationSuccess}
            />
          )
        ) : (
          <>
            {bootLoading ? (
              <section className="rounded-xl border border-border-subtle bg-surface p-6">
                <h1 className="m-0 text-lg font-semibold text-text-primary">
                  Control Plane Workspace
                </h1>
                <p className="mt-1.5 mb-0 text-sm text-text-secondary">
                  Connecting to control plane…
                </p>
              </section>
            ) : null}

            {!bootLoading && projects.length === 0 ? (
              <section className="mx-auto my-8 flex w-full max-w-xl flex-col items-start gap-3 rounded-xl border border-border-subtle bg-surface p-6 shadow-xs">
                <h1 className="m-0 text-lg font-semibold tracking-tight text-text-primary">
                  No Projects Found
                </h1>
                {canCreateProject ? (
                  <>
                    <p className="m-0 text-sm leading-relaxed text-text-secondary">
                      {devMode
                        ? "Create your first project to start coordinating agent execution, or click Load Demo Data to explore the seeded CORE workspace."
                        : "Create your first project to start coordinating agent execution across your repositories."}
                    </p>
                    <div className="mt-1 flex flex-wrap items-center gap-2">
                      <Button
                        variant="primary"
                        onClick={() =>
                          actorRef.send({ type: "SET_NEW_PROJECT_DIALOG", open: true })
                        }
                      >
                        <Plus className="size-4 shrink-0" aria-hidden="true" />
                        <span>Create Project</span>
                      </Button>
                      {devMode ? (
                        <Button
                          disabled={seeding}
                          onClick={() => actorRef.send({ type: "SEED_DEMO" })}
                        >
                          <Sparkles className="size-4 shrink-0" aria-hidden="true" />
                          <span>{seeding ? "Loading Demo Data…" : "Load Demo Data"}</span>
                        </Button>
                      ) : null}
                    </div>
                  </>
                ) : (
                  <p className="m-0 text-sm text-text-secondary">
                    No projects exist yet. An administrator with{" "}
                    <span className="rounded bg-surface-muted px-1 py-0.5 font-mono text-xs">
                      projects:write
                    </span>{" "}
                    access can create the first project.
                  </p>
                )}
              </section>
            ) : null}

            {!bootLoading && selectedProjectId ? (
              <>
                <TabsPanel value="board">
                  {board ? (
                    <BoardView
                      board={board}
                      viewMode={boardView}
                      onViewModeChange={(nextView) => {
                        setBoardView(nextView);
                        writeStoredBoardView(nextView);
                      }}
                      canWriteTasks={canWriteTasks}
                      onSelectWorkItem={(id) =>
                        actorRef.send({ type: "OPEN_WORK_ITEM", workItemId: id })
                      }
                      onOpenNewItem={() =>
                        actorRef.send({ type: "SET_NEW_ITEM_DIALOG", open: true })
                      }
                      onMutated={handleMutationSuccess}
                    />
                  ) : (
                    renderLoadingPanel("board")
                  )}
                </TabsPanel>

                <TabsPanel value="dag">
                  {dag ? (
                    <DagView
                      dag={dag}
                      onSelectWorkItem={(id) =>
                        actorRef.send({ type: "OPEN_WORK_ITEM", workItemId: id })
                      }
                      onMutated={handleMutationSuccess}
                    />
                  ) : (
                    renderLoadingPanel("dag")
                  )}
                </TabsPanel>

                <TabsPanel value="inbox">
                  {inbox ? (
                    <InboxView
                      inbox={inbox}
                      repositories={repositories}
                      refreshNonce={refreshNonce}
                      onSelectWorkItem={(id) =>
                        actorRef.send({ type: "OPEN_WORK_ITEM", workItemId: id })
                      }
                      onMutated={handleMutationSuccess}
                    />
                  ) : (
                    renderLoadingPanel("inbox")
                  )}
                </TabsPanel>

                <TabsPanel value="telemetry">
                  {telemetry ? (
                    <TelemetryView
                      telemetry={telemetry}
                      fallbackItems={board?.items ?? []}
                      workerClients={workerClients}
                      projectKey={selectedProject?.key ?? null}
                      onSelectWorkItem={(id) =>
                        actorRef.send({ type: "OPEN_WORK_ITEM", workItemId: id })
                      }
                    />
                  ) : (
                    renderLoadingPanel("telemetry")
                  )}
                </TabsPanel>

                <TabsPanel value="settings">
                  {selectedProject && vcsSettings ? (
                    <ProjectSettingsView
                      key={selectedProject.id}
                      project={selectedProject}
                      vcsSettings={vcsSettings}
                      vcsProviders={vcsProviders}
                      repositories={repositories}
                      onMutated={handleMutationSuccess}
                    />
                  ) : (
                    renderLoadingPanel("settings")
                  )}
                </TabsPanel>
              </>
            ) : null}
          </>
        )}
      </main>

      <WorkItemDialog
        workItemId={selectedWorkItemId}
        repositories={repositories}
        refreshNonce={refreshNonce}
        onClose={() => actorRef.send({ type: "CLOSE_WORK_ITEM" })}
        onSelectWorkItem={(id) => actorRef.send({ type: "OPEN_WORK_ITEM", workItemId: id })}
        onOpenFullPage={(itemKey) => navigateToTicket(itemKey)}
        onMutated={handleMutationSuccess}
      />

      {selectedProjectId ? (
        <NewWorkItemDialog
          open={newItemDialogOpen}
          projectId={selectedProjectId}
          repositories={repositories}
          existingItems={board?.items ?? []}
          onClose={() => actorRef.send({ type: "SET_NEW_ITEM_DIALOG", open: false })}
          onCreated={(created) =>
            handleMutationSuccess(`Created ${created.itemKey}: ${created.title}`)
          }
        />
      ) : null}

      {canCreateProject ? (
        <NewProjectDialog
          open={newProjectDialogOpen}
          onClose={() => actorRef.send({ type: "SET_NEW_PROJECT_DIALOG", open: false })}
          onCreated={(project) => {
            actorRef.send({ type: "PROJECT_CREATED", project });
            if (route.kind !== "workspace") {
              navigateToWorkspace({ projectKey: project.key, tab: "board" });
            }
          }}
        />
      ) : null}

      <ToastRegion />
    </Tabs>
  );
}
