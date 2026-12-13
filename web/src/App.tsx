import { useActorRef, useSelector } from "@xstate/react";
import { useEffect, useId, useRef, useState } from "react";
import { hasScope, type WorkItemDetail } from "./api";
import { NewProjectDialog } from "./components/NewProjectDialog";
import { NewWorkItemDialog } from "./components/NewWorkItemDialog";
import { Button } from "./components/ui/Button";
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
    { value: "board", label: "Board" },
    { value: "dag", label: "Dependency DAG" },
    {
      value: "inbox",
      label: "Approval Inbox",
      badgeCount: pendingInboxCount,
    },
    { value: "telemetry", label: "Telemetry" },
    { value: "settings", label: "Settings" },
  ];

  const renderLoadingPanel = (tab: ActiveTab) =>
    projectLoading ? (
      <section>
        <h1>{TAB_TITLES[tab]}</h1>
        <p>Loading project telemetry and work items…</p>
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
      className="app-shell"
    >
      <a href="#main-content" className="skip-link visually-hidden">
        Skip to main content
      </a>

      <header className="top-header">
        <div className="header-row">
          <div className="brand-group">
            <a
              href={backHref}
              className="brand-mark brand-link"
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
              <span className="brand-dot" aria-hidden="true" />
              <span>Agent PM Control Plane</span>
            </a>

            {projects.length > 0 ? (
              <>
                <div className="field-inline">
                  <Label id={projectLabelId} htmlFor={projectSelectId}>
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
                    className="project-select"
                  />
                </div>
                {canCreateProject ? (
                  <Button
                    size="sm"
                    onClick={() => actorRef.send({ type: "SET_NEW_PROJECT_DIALOG", open: true })}
                  >
                    New Project
                  </Button>
                ) : null}
              </>
            ) : null}
          </div>

          <div className="header-controls">
            {canReadActors ? (
              <a
                href={buildAdminPath()}
                className="global-nav-link"
                aria-current={route.kind === "admin" ? "page" : undefined}
                onClick={(event) => {
                  if (!isPlainLeftClick(event)) {
                    return;
                  }
                  event.preventDefault();
                  navigateToAdmin();
                }}
              >
                Admin
              </a>
            ) : null}

            {devMode ? (
              <Button
                variant="primary"
                size="sm"
                disabled={seeding}
                onClick={() => actorRef.send({ type: "SEED_DEMO" })}
              >
                {seeding ? "Loading Demo…" : "Load Demo Data"}
              </Button>
            ) : null}

            <span className="ws-badge" data-state={socketStatus}>
              <span className="ws-dot" aria-hidden="true" />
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
                className="workers-badge"
                data-state={connectedWorkers > 0 ? "active" : "idle"}
                aria-label={workersAriaLabel}
                onClick={() => {
                  actorRef.send({ type: "SET_TAB", tab: "telemetry" });
                  if (route.kind !== "workspace") {
                    navigateToWorkspace({ tab: "telemetry" });
                  }
                }}
              >
                <span className="workers-dot" aria-hidden="true" />
                <span>{workersLabel}</span>
              </button>
            ) : null}

            {actor ? (
              <span className="actor-pill mono">
                {actor.displayName} ({actor.role})
              </span>
            ) : null}

            <SegmentedControl
              ariaLabel="Color theme"
              value={theme}
              onValueChange={setTheme}
              options={THEME_OPTIONS}
              className="theme-toggle"
            />
          </div>
        </div>

        {route.kind !== "admin" ? (
          <nav aria-label="Primary" className="primary-nav">
            <TabsNavList
              ariaLabel="Control plane sections"
              items={navTabs}
              className="primary-nav-list"
            />
          </nav>
        ) : null}
      </header>

      <main id="main-content" className="main-container" tabIndex={-1}>
        {banner ? (
          <div
            className="status-banner"
            data-tone={banner.tone}
            role={banner.tone === "error" ? "alert" : "status"}
            aria-live={banner.tone === "error" ? "assertive" : "polite"}
          >
            <span>{banner.text}</span>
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
            <section>
              <h1>Admin — Role Token Management</h1>
              <p>Connecting to control plane…</p>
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
              <section>
                <h1>Control Plane Workspace</h1>
                <p>Connecting to control plane…</p>
              </section>
            ) : null}

            {!bootLoading && projects.length === 0 ? (
              <section className="empty-state">
                <h1>No Projects Found</h1>
                {canCreateProject ? (
                  <>
                    <p>
                      {devMode
                        ? "Create your first project to start coordinating agent execution, or click Load Demo Data to explore the seeded CORE workspace."
                        : "Create your first project to start coordinating agent execution across your repositories."}
                    </p>
                    <div className="empty-state-actions">
                      <Button
                        variant="primary"
                        onClick={() =>
                          actorRef.send({ type: "SET_NEW_PROJECT_DIALOG", open: true })
                        }
                      >
                        Create Project
                      </Button>
                      {devMode ? (
                        <Button
                          disabled={seeding}
                          onClick={() => actorRef.send({ type: "SEED_DEMO" })}
                        >
                          {seeding ? "Loading Demo Data…" : "Load Demo Data"}
                        </Button>
                      ) : null}
                    </div>
                  </>
                ) : (
                  <p>
                    No projects exist yet. An administrator with{" "}
                    <span className="mono">projects:write</span> access can create the first
                    project.
                  </p>
                )}
              </section>
            ) : null}

            {!bootLoading && selectedProjectId ? (
              <>
                <TabsPanel value="board" className="tabs-panel">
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

                <TabsPanel value="dag" className="tabs-panel">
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

                <TabsPanel value="inbox" className="tabs-panel">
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

                <TabsPanel value="telemetry" className="tabs-panel">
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

                <TabsPanel value="settings" className="tabs-panel">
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
