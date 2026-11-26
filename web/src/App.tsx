import { useCallback, useEffect, useId, useRef, useState } from "react";
import {
  fetchConfig,
  fetchMe,
  fetchProjectBoard,
  fetchProjectDag,
  fetchProjectInbox,
  fetchProjectRepositories,
  fetchProjects,
  fetchProjectTelemetry,
  triggerDevSeed,
  useProjectSocket,
  type AuthenticatedActor,
  type BoardEvent,
  type ProjectBoard,
  type ProjectDag,
  type ProjectInbox,
  type ProjectRecord,
  type ProjectRepositoryRecord,
  type ProjectTelemetry,
} from "./api";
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
import { BoardView } from "./views/BoardView";
import { DagView } from "./views/DagView";
import { InboxView } from "./views/InboxView";
import { TelemetryView } from "./views/TelemetryView";

type ActiveTab = "board" | "dag" | "inbox" | "telemetry";
type ThemePreference = "system" | "light" | "dark";

const THEME_STORAGE_KEY = "agent-pm-theme";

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
};

const THEME_OPTIONS: readonly SegmentedOption<ThemePreference>[] = [
  { value: "system", label: "System" },
  { value: "light", label: "Light" },
  { value: "dark", label: "Dark" },
];

export function App() {
  const projectSelectId = useId();
  const projectLabelId = useId();
  const [devMode, setDevMode] = useState(false);
  const [actor, setActor] = useState<AuthenticatedActor | null>(null);
  const [projects, setProjects] = useState<ProjectRecord[]>([]);
  const [selectedProjectId, setSelectedProjectId] = useState<string | null>(null);
  const [activeTab, setActiveTab] = useState<ActiveTab>("board");
  const [theme, setTheme] = useState<ThemePreference>(() => readStoredTheme());

  const [repositories, setRepositories] = useState<ProjectRepositoryRecord[]>([]);
  const [board, setBoard] = useState<ProjectBoard | null>(null);
  const [dag, setDag] = useState<ProjectDag | null>(null);
  const [inbox, setInbox] = useState<ProjectInbox | null>(null);
  const [telemetry, setTelemetry] = useState<ProjectTelemetry | null>(null);

  const [bootLoading, setBootLoading] = useState(true);
  const [projectLoading, setProjectLoading] = useState(false);
  const [seeding, setSeeding] = useState(false);
  const [banner, setBanner] = useState<{ tone: "info" | "success" | "error"; text: string } | null>(
    null
  );

  const [selectedWorkItemId, setSelectedWorkItemId] = useState<string | null>(null);
  const [newItemDialogOpen, setNewItemDialogOpen] = useState(false);
  const [refreshNonce, setRefreshNonce] = useState(0);
  const wsRefreshTimerRef = useRef<number | null>(null);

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
    document.title = `${TAB_TITLES[activeTab]} | Agent PM Control Plane`;
  }, [activeTab]);

  const loadProjectData = useCallback(async (projectId: string) => {
    setProjectLoading(true);
    try {
      const [reposRes, boardRes, dagRes, inboxRes, telemetryRes] = await Promise.all([
        fetchProjectRepositories(projectId),
        fetchProjectBoard(projectId),
        fetchProjectDag(projectId),
        fetchProjectInbox(projectId),
        fetchProjectTelemetry(projectId),
      ]);
      setRepositories(reposRes);
      setBoard(boardRes);
      setDag(dagRes);
      setInbox(inboxRes);
      setTelemetry(telemetryRes);
      setRefreshNonce((prev) => prev + 1);
    } catch (err: unknown) {
      const message =
        err instanceof Error ? err.message : "Failed to load project workspace";
      setBanner({
        tone: "error",
        text: message,
      });
      toast.error("Workspace load failed", { description: message });
    } finally {
      setProjectLoading(false);
    }
  }, []);

  useEffect(() => {
    let cancelled = false;
    setBootLoading(true);

    Promise.all([
      fetchConfig().catch(() => ({ devMode: false })),
      fetchMe().catch(() => null),
      fetchProjects().catch((err: unknown) => {
        if (!cancelled) {
          const message =
            err instanceof Error ? err.message : "Failed to load projects";
          setBanner({
            tone: "error",
            text: message,
          });
          toast.error("Failed to load projects", { description: message });
        }
        const emptyProjects: ProjectRecord[] = [];
        return emptyProjects;
      }),
    ])
      .then(([cfg, meRes, projectList]) => {
        if (cancelled) {
          return;
        }
        setDevMode(cfg.devMode || Boolean(meRes?.devBypassAuth));
        if (meRes) {
          setActor(meRes.actor);
        }
        setProjects(projectList);
        const firstProject = projectList[0];
        if (firstProject) {
          setSelectedProjectId(firstProject.id);
        }
      })
      .finally(() => {
        if (!cancelled) {
          setBootLoading(false);
        }
      });

    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    if (!selectedProjectId) {
      setBoard(null);
      setDag(null);
      setInbox(null);
      setTelemetry(null);
      setRepositories([]);
      return;
    }
    void loadProjectData(selectedProjectId);
  }, [selectedProjectId, loadProjectData]);

  const handleSocketEvent = useCallback(
    (_event: BoardEvent) => {
      if (!selectedProjectId) {
        return;
      }
      if (wsRefreshTimerRef.current !== null) {
        window.clearTimeout(wsRefreshTimerRef.current);
      }
      wsRefreshTimerRef.current = window.setTimeout(() => {
        wsRefreshTimerRef.current = null;
        void loadProjectData(selectedProjectId);
      }, 150);
    },
    [selectedProjectId, loadProjectData]
  );

  useEffect(() => {
    return () => {
      if (wsRefreshTimerRef.current !== null) {
        window.clearTimeout(wsRefreshTimerRef.current);
      }
    };
  }, []);

  const socketStatus = useProjectSocket(selectedProjectId, handleSocketEvent);

  const handleSeedDemoData = async () => {
    setSeeding(true);
    setBanner(null);
    try {
      const seedRes = await triggerDevSeed();
      const updatedProjects = await fetchProjects();
      setProjects(updatedProjects);
      setSelectedProjectId(seedRes.projectId);
      await loadProjectData(seedRes.projectId);
      const message = seedRes.seeded
        ? "Seeded CORE demo project with 8 DAG work items, approval gate, R2 packet, and quarantined incident."
        : "CORE demo project already exists — loaded existing project.";
      setBanner({
        tone: "success",
        text: message,
      });
      toast.success(seedRes.seeded ? "Demo data loaded" : "Demo project ready", {
        description: message,
      });
    } catch (err: unknown) {
      const message =
        err instanceof Error ? err.message : "Failed to seed demo data";
      setBanner({
        tone: "error",
        text: message,
      });
      toast.error("Failed to load demo data", { description: message });
    } finally {
      setSeeding(false);
    }
  };

  const handleMutationSuccess = async (message: string) => {
    setBanner({ tone: "success", text: message });
    toast.success("Action completed", { description: message });
    if (selectedProjectId) {
      await loadProjectData(selectedProjectId);
    }
  };

  const pendingInboxCount = inbox
    ? inbox.pendingGates.length + inbox.quarantinedItems.length
    : 0;

  const projectOptions = projects.map((project) => ({
    value: project.id,
    label: `${project.key} — ${project.name}`,
  }));

  const navTabs: readonly TabNavItem<ActiveTab>[] = [
    { value: "board", label: "Board" },
    { value: "dag", label: "Dependency DAG" },
    {
      value: "inbox",
      label: "Approval Inbox",
      badgeCount: pendingInboxCount,
    },
    { value: "telemetry", label: "Telemetry" },
  ];

  const renderLoadingPanel = (tab: ActiveTab) =>
    projectLoading ? (
      <section>
        <h1>{TAB_TITLES[tab]}</h1>
        <p>Loading project telemetry and work items…</p>
      </section>
    ) : null;

  return (
    <Tabs value={activeTab} onValueChange={setActiveTab} className="app-shell">
      <a href="#main-content" className="skip-link visually-hidden">
        Skip to main content
      </a>

      <header className="top-header">
        <div className="header-row">
          <div className="brand-group">
            <div className="brand-mark">
              <span className="brand-dot" aria-hidden="true" />
              <span>Agent PM Control Plane</span>
            </div>

            {projects.length > 0 ? (
              <div className="field-inline">
                <Label id={projectLabelId} htmlFor={projectSelectId}>
                  Project
                </Label>
                <Select
                  id={projectSelectId}
                  ariaLabelledBy={projectLabelId}
                  value={selectedProjectId}
                  onValueChange={(next) => setSelectedProjectId(next || null)}
                  options={projectOptions}
                  placeholder="Select project…"
                  className="project-select"
                />
              </div>
            ) : null}
          </div>

          <div className="header-controls">
            {devMode ? (
              <Button
                variant="primary"
                size="sm"
                disabled={seeding}
                onClick={handleSeedDemoData}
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

        <nav aria-label="Primary" className="primary-nav">
          <TabsNavList
            ariaLabel="Control plane sections"
            items={navTabs}
            className="primary-nav-list"
          />
        </nav>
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
            <Button size="sm" onClick={() => setBanner(null)}>
              Dismiss
            </Button>
          </div>
        ) : null}

        {bootLoading ? (
          <section>
            <h1>Control Plane Workspace</h1>
            <p>Connecting to control plane…</p>
          </section>
        ) : null}

        {!bootLoading && projects.length === 0 ? (
          <section className="empty-state">
            <h1>No Projects Found</h1>
            <p>
              {devMode
                ? "Load the seeded CORE demo project to explore the multi-layer DAG, trust-boundary approval gate, R2 verification packet, and quarantined runaway task."
                : "Create a project via the REST API or MCP server to start coordinating agent execution."}
            </p>
            {devMode ? (
              <Button
                variant="primary"
                disabled={seeding}
                onClick={handleSeedDemoData}
              >
                {seeding ? "Loading Demo Data…" : "Load Demo Data"}
              </Button>
            ) : null}
          </section>
        ) : null}

        {!bootLoading && selectedProjectId ? (
          <>
            <TabsPanel value="board" className="tabs-panel">
              {board ? (
                <BoardView
                  board={board}
                  onSelectWorkItem={(id) => setSelectedWorkItemId(id)}
                  onOpenNewItem={() => setNewItemDialogOpen(true)}
                />
              ) : (
                renderLoadingPanel("board")
              )}
            </TabsPanel>

            <TabsPanel value="dag" className="tabs-panel">
              {dag ? (
                <DagView
                  dag={dag}
                  onSelectWorkItem={(id) => setSelectedWorkItemId(id)}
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
                  refreshNonce={refreshNonce}
                  onSelectWorkItem={(id) => setSelectedWorkItemId(id)}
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
                  onSelectWorkItem={(id) => setSelectedWorkItemId(id)}
                />
              ) : (
                renderLoadingPanel("telemetry")
              )}
            </TabsPanel>
          </>
        ) : null}
      </main>

      <WorkItemDialog
        workItemId={selectedWorkItemId}
        refreshNonce={refreshNonce}
        onClose={() => setSelectedWorkItemId(null)}
        onSelectWorkItem={(id) => setSelectedWorkItemId(id)}
        onMutated={handleMutationSuccess}
      />

      {selectedProjectId ? (
        <NewWorkItemDialog
          open={newItemDialogOpen}
          projectId={selectedProjectId}
          repositories={repositories}
          existingItems={board?.items ?? []}
          onClose={() => setNewItemDialogOpen(false)}
          onCreated={async (created) => {
            await handleMutationSuccess(`Created ${created.itemKey}: ${created.title}`);
          }}
        />
      ) : null}

      <ToastRegion />
    </Tabs>
  );
}
