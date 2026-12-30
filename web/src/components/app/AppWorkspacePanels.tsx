import { createMemo, Loading, lazy, Show } from "solid-js";
import type {
  ProjectBoard,
  ProjectDag,
  ProjectInbox,
  ProjectRecord,
  ProjectRepositoryRecord,
  ProjectTelemetry,
  ProjectVcsSettings,
  VcsProviderMetadata,
  WorkerClientsResponse,
  WorkerLogEntry,
} from "../../api";
import type { ActiveTab } from "../../machines/workspaceMachine";
import type { BoardViewMode } from "../../router";
import { BoardView } from "../../views/BoardView";
import type { CreateWorkItemDialogMode } from "../QuickWorkItemDialog";
import { Button } from "../ui/Button";
import { Plus, Sparkles } from "../ui/icons";
import { TabsPanel } from "../ui/Tabs";
import { renderViewLoadingFallback, TAB_TITLES, ViewErrorBoundary } from "./ViewShellHelpers";

const DagView = lazy(() => import("../../views/DagView"), { export: "DagView" });
const GetStartedView = lazy(() => import("../../views/GetStartedView"), {
  export: "GetStartedView",
});
const CoordinationView = lazy(() => import("../../views/CoordinationView"), {
  export: "CoordinationView",
});
const InboxView = lazy(() => import("../../views/InboxView"), { export: "InboxView" });
const ProjectSettingsView = lazy(() => import("../../views/ProjectSettingsView"), {
  export: "ProjectSettingsView",
});
const TelemetryView = lazy(() => import("../../views/TelemetryView"), {
  export: "TelemetryView",
});

export interface AppWorkspacePanelsProps {
  bootLoading: boolean;
  projectLoading: boolean;
  projectsCount: number;
  selectedProjectId: string | null;
  selectedProject: ProjectRecord | null;
  activeTab: ActiveTab;
  devMode: boolean;
  controlPlaneVersion?: string | null;
  seeding: boolean;
  repositories: ProjectRepositoryRecord[];
  vcsSettings: ProjectVcsSettings | null;
  vcsProviders: VcsProviderMetadata[];
  board: ProjectBoard | null;
  boardView: BoardViewMode;
  dag: ProjectDag | null;
  inbox: ProjectInbox | null;
  telemetry: ProjectTelemetry | null;
  workerClients: WorkerClientsResponse | null;
  latestWorkerLogBatch: {
    seq: number;
    entries: readonly WorkerLogEntry[];
  } | null;
  socketConnected: boolean;
  refreshNonce: number;
  canCreateProject: boolean;
  canWriteTasks: boolean;
  canApproveGates: boolean;
  canDecideSpecs: boolean;
  onOpenNewProject: () => void;
  onSeedDemo: () => void;
  onNavigateTab: (tab: ActiveTab) => void;
  onViewModeChange: (view: BoardViewMode) => void;
  onSelectWorkItem: (id: string) => void;
  onOpenNewItem: (mode: CreateWorkItemDialogMode) => void;
  onNavigateAdmin: () => void;
  onNavigateDevice: () => void;
  onMutated: (message: string) => void;
}

export function AppWorkspacePanels(props: AppWorkspacePanelsProps) {
  const renderLoadingPanel = (tab: ActiveTab) => (
    <Show when={props.projectLoading}>
      <section class="rounded-xl border border-border-subtle bg-surface p-6">
        <h1 class="m-0 text-lg font-semibold text-text-primary">{TAB_TITLES[tab]}</h1>
        <p class="mt-1.5 mb-0 text-sm text-text-secondary">
          Loading project telemetry and work items…
        </p>
      </section>
    </Show>
  );

  const settingsPanelData = createMemo(() => {
    if (props.activeTab !== "settings") {
      return null;
    }
    const proj = props.selectedProject;
    const vcs = props.vcsSettings;
    return proj && vcs ? { proj, vcs } : null;
  });

  return (
    <>
      <Show when={props.bootLoading}>
        <section class="rounded-xl border border-border-subtle bg-surface p-6">
          <h1 class="m-0 text-lg font-semibold text-text-primary">Control Plane Workspace</h1>
          <p class="mt-1.5 mb-0 text-sm text-text-secondary">Connecting to control plane…</p>
        </section>
      </Show>

      <Show when={!props.bootLoading && props.projectsCount === 0}>
        <section class="mx-auto my-8 flex w-full max-w-xl flex-col items-start gap-3 rounded-xl border border-border-subtle bg-surface p-6 shadow-xs">
          <h1 class="m-0 text-lg font-semibold tracking-tight text-text-primary">
            No Projects Found
          </h1>
          <Show
            when={props.canCreateProject}
            fallback={
              <p class="m-0 text-sm leading-relaxed text-text-secondary">
                No projects exist yet. An administrator with{" "}
                <span class="font-mono">projects:write</span> access can create the first project.
              </p>
            }
          >
            <p class="m-0 text-sm leading-relaxed text-text-secondary">
              {props.devMode
                ? "Create your first project to start coordinating agent execution, or click Load Demo Data to explore the seeded CORE workspace."
                : "Create your first project to start coordinating agent execution across your repositories."}
            </p>
            <div class="mt-1 flex flex-wrap items-center gap-2">
              <Button variant="primary" onClick={props.onOpenNewProject}>
                <Plus class="size-4 shrink-0" aria-hidden="true" />
                <span>Create Project</span>
              </Button>
              <Show when={props.devMode}>
                <Button disabled={props.seeding} onClick={props.onSeedDemo}>
                  <Sparkles class="size-4 shrink-0" aria-hidden="true" />
                  <span>{props.seeding ? "Loading Demo Data…" : "Load Demo Data"}</span>
                </Button>
              </Show>
            </div>
          </Show>
        </section>
      </Show>

      <Show when={!props.bootLoading && props.selectedProjectId}>
        <TabsPanel value="get-started">
          <Show
            when={props.activeTab === "get-started" ? props.selectedProject : null}
            fallback={renderLoadingPanel("get-started")}
          >
            {(proj) => (
              <ViewErrorBoundary label="Get Started">
                <Loading fallback={renderViewLoadingFallback(TAB_TITLES["get-started"])}>
                  <GetStartedView
                    project={proj()}
                    repositories={props.repositories}
                    vcsSettings={props.vcsSettings}
                    workerClients={props.workerClients}
                    board={props.board}
                    canWriteProjects={props.canCreateProject}
                    canWriteTasks={props.canWriteTasks}
                    onNavigateTab={props.onNavigateTab}
                    onOpenNewItem={props.onOpenNewItem}
                    onNavigateAdmin={props.onNavigateAdmin}
                    onNavigateDevice={props.onNavigateDevice}
                  />
                </Loading>
              </ViewErrorBoundary>
            )}
          </Show>
        </TabsPanel>

        <TabsPanel value="board">
          <Show
            when={props.activeTab === "board" ? props.board : null}
            fallback={renderLoadingPanel("board")}
          >
            {(b) => (
              <ViewErrorBoundary label="Execution Board">
                <BoardView
                  board={b()}
                  viewMode={props.boardView}
                  onViewModeChange={props.onViewModeChange}
                  canWriteTasks={props.canWriteTasks}
                  onSelectWorkItem={props.onSelectWorkItem}
                  onOpenNewItem={props.onOpenNewItem}
                  onMutated={props.onMutated}
                />
              </ViewErrorBoundary>
            )}
          </Show>
        </TabsPanel>

        <TabsPanel value="dag">
          <Show
            when={props.activeTab === "dag" ? props.dag : null}
            fallback={renderLoadingPanel("dag")}
          >
            {(d) => (
              <ViewErrorBoundary label="Dependency DAG">
                <Loading fallback={renderViewLoadingFallback(TAB_TITLES.dag)}>
                  <DagView
                    dag={d()}
                    canWriteTasks={props.canWriteTasks}
                    onSelectWorkItem={props.onSelectWorkItem}
                    onMutated={props.onMutated}
                  />
                </Loading>
              </ViewErrorBoundary>
            )}
          </Show>
        </TabsPanel>

        <TabsPanel value="inbox">
          <Show
            when={props.activeTab === "inbox" ? props.inbox : null}
            fallback={renderLoadingPanel("inbox")}
          >
            {(i) => (
              <ViewErrorBoundary label="Approval Inbox">
                <Loading fallback={renderViewLoadingFallback(TAB_TITLES.inbox)}>
                  <InboxView
                    inbox={i()}
                    repositories={props.repositories}
                    canApproveGates={props.canApproveGates}
                    canDecideSpecs={props.canDecideSpecs}
                    refreshNonce={props.refreshNonce}
                    onSelectWorkItem={props.onSelectWorkItem}
                    onMutated={props.onMutated}
                  />
                </Loading>
              </ViewErrorBoundary>
            )}
          </Show>
        </TabsPanel>

        <TabsPanel value="coordination">
          <Show
            when={props.activeTab === "coordination" ? props.selectedProjectId : null}
            fallback={renderLoadingPanel("coordination")}
          >
            {(projectId) => (
              <ViewErrorBoundary label="Coordination">
                <Loading fallback={renderViewLoadingFallback(TAB_TITLES.coordination)}>
                  <CoordinationView
                    projectId={projectId()}
                    canWriteTasks={props.canWriteTasks}
                    refreshNonce={props.refreshNonce}
                    onSelectWorkItem={props.onSelectWorkItem}
                  />
                </Loading>
              </ViewErrorBoundary>
            )}
          </Show>
        </TabsPanel>

        <TabsPanel value="telemetry">
          <Show
            when={props.activeTab === "telemetry" ? props.telemetry : null}
            fallback={renderLoadingPanel("telemetry")}
          >
            {(t) => (
              <ViewErrorBoundary label="Telemetry">
                <Loading fallback={renderViewLoadingFallback(TAB_TITLES.telemetry)}>
                  <TelemetryView
                    telemetry={t()}
                    fallbackItems={props.board?.items ?? []}
                    workerClients={props.workerClients}
                    projectKey={props.selectedProject?.key ?? null}
                    projectId={props.selectedProjectId}
                    latestWorkerLogBatch={props.latestWorkerLogBatch}
                    socketConnected={props.socketConnected}
                    canWriteProjects={props.canCreateProject}
                    controlPlaneVersion={props.controlPlaneVersion}
                    onMutated={props.onMutated}
                    onSelectWorkItem={props.onSelectWorkItem}
                  />
                </Loading>
              </ViewErrorBoundary>
            )}
          </Show>
        </TabsPanel>

        <TabsPanel value="settings">
          <Show when={settingsPanelData()} fallback={renderLoadingPanel("settings")}>
            {(s) => (
              <ViewErrorBoundary label="Project Settings">
                <Loading fallback={renderViewLoadingFallback(TAB_TITLES.settings)}>
                  <ProjectSettingsView
                    project={s().proj}
                    vcsSettings={s().vcs}
                    vcsProviders={props.vcsProviders}
                    repositories={props.repositories}
                    canWriteProjects={props.canCreateProject}
                    onMutated={props.onMutated}
                  />
                </Loading>
              </ViewErrorBoundary>
            )}
          </Show>
        </TabsPanel>
      </Show>
    </>
  );
}
