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

export function App() {
  const projectSelectId = useId();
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
      setBanner({
        tone: "error",
        text: err instanceof Error ? err.message : "Failed to load project workspace",
      });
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
          setBanner({
            tone: "error",
            text: err instanceof Error ? err.message : "Failed to load projects",
          });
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
      setBanner({
        tone: "success",
        text: seedRes.seeded
          ? "Seeded CORE demo project with 8 DAG work items, approval gate, R2 packet, and quarantined incident."
          : "CORE demo project already exists — loaded existing project.",
      });
    } catch (err: unknown) {
      setBanner({
        tone: "error",
        text: err instanceof Error ? err.message : "Failed to seed demo data",
      });
    } finally {
      setSeeding(false);
    }
  };

  const handleMutationSuccess = async (message: string) => {
    setBanner({ tone: "success", text: message });
    if (selectedProjectId) {
      await loadProjectData(selectedProjectId);
    }
  };

  const pendingInboxCount = inbox
    ? inbox.pendingGates.length + inbox.quarantinedItems.length
    : 0;

  return (
    <div className="app-shell">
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
                <label htmlFor={projectSelectId}>Project</label>
                <select
                  id={projectSelectId}
                  value={selectedProjectId ?? ""}
                  onChange={(e) => setSelectedProjectId(e.target.value || null)}
                >
                  {projects.map((project) => (
                    <option key={project.id} value={project.id}>
                      {project.key} — {project.name}
                    </option>
                  ))}
                </select>
              </div>
            ) : null}
          </div>

          <div className="header-controls">
            {devMode ? (
              <button
                type="button"
                className="btn btn-primary btn-sm"
                disabled={seeding}
                onClick={handleSeedDemoData}
              >
                {seeding ? "Loading Demo…" : "Load Demo Data"}
              </button>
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

            <div className="theme-toggle" role="group" aria-label="Color theme">
              {(["system", "light", "dark"] as const).map((option) => (
                <button
                  key={option}
                  type="button"
                  aria-pressed={theme === option}
                  onClick={() => setTheme(option)}
                >
                  {option === "system" ? "System" : option === "light" ? "Light" : "Dark"}
                </button>
              ))}
            </div>
          </div>
        </div>

        <nav aria-label="Primary" className="primary-nav">
          <ul>
            <li>
              <button
                type="button"
                className="nav-tab"
                aria-current={activeTab === "board" ? "page" : undefined}
                onClick={() => setActiveTab("board")}
              >
                Board
              </button>
            </li>
            <li>
              <button
                type="button"
                className="nav-tab"
                aria-current={activeTab === "dag" ? "page" : undefined}
                onClick={() => setActiveTab("dag")}
              >
                Dependency DAG
              </button>
            </li>
            <li>
              <button
                type="button"
                className="nav-tab"
                aria-current={activeTab === "inbox" ? "page" : undefined}
                onClick={() => setActiveTab("inbox")}
              >
                <span>Approval Inbox</span>
                {pendingInboxCount > 0 ? (
                  <span className="nav-count-badge">{pendingInboxCount}</span>
                ) : null}
              </button>
            </li>
            <li>
              <button
                type="button"
                className="nav-tab"
                aria-current={activeTab === "telemetry" ? "page" : undefined}
                onClick={() => setActiveTab("telemetry")}
              >
                Telemetry
              </button>
            </li>
          </ul>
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
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => setBanner(null)}
            >
              Dismiss
            </button>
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
              <button
                type="button"
                className="btn btn-primary"
                disabled={seeding}
                onClick={handleSeedDemoData}
              >
                {seeding ? "Loading Demo Data…" : "Load Demo Data"}
              </button>
            ) : null}
          </section>
        ) : null}

        {!bootLoading && selectedProjectId && projectLoading && !board ? (
          <section>
            <h1>{TAB_TITLES[activeTab]}</h1>
            <p>Loading project telemetry and work items…</p>
          </section>
        ) : null}

        {!bootLoading && selectedProjectId && activeTab === "board" && board ? (
          <BoardView
            board={board}
            onSelectWorkItem={(id) => setSelectedWorkItemId(id)}
            onOpenNewItem={() => setNewItemDialogOpen(true)}
          />
        ) : null}

        {!bootLoading && selectedProjectId && activeTab === "dag" && dag ? (
          <DagView
            dag={dag}
            onSelectWorkItem={(id) => setSelectedWorkItemId(id)}
            onMutated={handleMutationSuccess}
          />
        ) : null}

        {!bootLoading && selectedProjectId && activeTab === "inbox" && inbox ? (
          <InboxView
            inbox={inbox}
            refreshNonce={refreshNonce}
            onSelectWorkItem={(id) => setSelectedWorkItemId(id)}
            onMutated={handleMutationSuccess}
          />
        ) : null}

        {!bootLoading && selectedProjectId && activeTab === "telemetry" && telemetry ? (
          <TelemetryView
            telemetry={telemetry}
            fallbackItems={board?.items ?? []}
            onSelectWorkItem={(id) => setSelectedWorkItemId(id)}
          />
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
    </div>
  );
}
