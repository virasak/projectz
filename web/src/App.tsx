import { useActorRef, useSelector } from "@xstate/react";
import { useEffect, useId, useState } from "react";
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
import { BoardView } from "./views/BoardView";
import { DagView } from "./views/DagView";
import { InboxView } from "./views/InboxView";
import { TelemetryView } from "./views/TelemetryView";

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
  const [theme, setTheme] = useState<ThemePreference>(() => readStoredTheme());

  const actorRef = useActorRef(workspaceMachine);

  const devMode = useSelector(actorRef, (s) => s.context.devMode);
  const actor = useSelector(actorRef, (s) => s.context.actor);
  const projects = useSelector(actorRef, (s) => s.context.projects);
  const selectedProjectId = useSelector(actorRef, (s) => s.context.selectedProjectId);
  const activeTab = useSelector(actorRef, (s) => s.context.activeTab);
  const repositories = useSelector(actorRef, (s) => s.context.repositories);
  const board = useSelector(actorRef, (s) => s.context.board);
  const dag = useSelector(actorRef, (s) => s.context.dag);
  const inbox = useSelector(actorRef, (s) => s.context.inbox);
  const telemetry = useSelector(actorRef, (s) => s.context.telemetry);
  const selectedWorkItemId = useSelector(actorRef, (s) => s.context.selectedWorkItemId);
  const newItemDialogOpen = useSelector(actorRef, (s) => s.context.newItemDialogOpen);
  const banner = useSelector(actorRef, (s) => s.context.banner);
  const refreshNonce = useSelector(actorRef, (s) => s.context.refreshNonce);

  const bootLoading = useSelector(actorRef, (s) => s.matches({ workspace: "booting" }));
  const projectLoading = useSelector(actorRef, (s) =>
    s.matches({ workspace: { ready: "loadingProject" } })
  );
  const seeding = useSelector(actorRef, (s) => s.matches({ workspace: { ready: "seeding" } }));
  const socketStatus = useSelector(actorRef, getSocketDisplayStatus);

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
    document.title = `${TAB_TITLES[activeTab]} | Agent PM Control Plane`;
  }, [activeTab]);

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
    <Tabs
      value={activeTab}
      onValueChange={(tab) => actorRef.send({ type: "SET_TAB", tab })}
      className="app-shell"
    >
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
                  onValueChange={(next) =>
                    actorRef.send({ type: "SELECT_PROJECT", projectId: next || null })
                  }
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
            <Button size="sm" onClick={() => actorRef.send({ type: "DISMISS_BANNER" })}>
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
                ? "Load the seeded CORE demo project to explore the multi-layer DAG, trust-boundary approval gate, R2 verification packet, and quarantined incident."
                : "Create a project via the REST API or MCP server to start coordinating agent execution."}
            </p>
            {devMode ? (
              <Button
                variant="primary"
                disabled={seeding}
                onClick={() => actorRef.send({ type: "SEED_DEMO" })}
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
                  onSelectWorkItem={(id) => actorRef.send({ type: "OPEN_WORK_ITEM", workItemId: id })}
                  onOpenNewItem={() =>
                    actorRef.send({ type: "SET_NEW_ITEM_DIALOG", open: true })
                  }
                />
              ) : (
                renderLoadingPanel("board")
              )}
            </TabsPanel>

            <TabsPanel value="dag" className="tabs-panel">
              {dag ? (
                <DagView
                  dag={dag}
                  onSelectWorkItem={(id) => actorRef.send({ type: "OPEN_WORK_ITEM", workItemId: id })}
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
                  onSelectWorkItem={(id) => actorRef.send({ type: "OPEN_WORK_ITEM", workItemId: id })}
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
                  onSelectWorkItem={(id) => actorRef.send({ type: "OPEN_WORK_ITEM", workItemId: id })}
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
        onClose={() => actorRef.send({ type: "CLOSE_WORK_ITEM" })}
        onSelectWorkItem={(id) => actorRef.send({ type: "OPEN_WORK_ITEM", workItemId: id })}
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

      <ToastRegion />
    </Tabs>
  );
}
