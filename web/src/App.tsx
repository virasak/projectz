import type { JSX } from "@solidjs/web";
import { useActor } from "@xstate/solid";
import {
  createEffect,
  createMemo,
  createSignal,
  createUniqueId,
  Errored,
  Loading,
  lazy,
  Match,
  onCleanup,
  onSettled,
  Show,
  Switch,
  untrack,
} from "solid-js";
import { hasScope, type WorkerLogEntry, type WorkItemDetail } from "./api";
import { MobileBottomNav } from "./components/MobileBottomNav";
import { NewProjectDialog } from "./components/NewProjectDialog";
import { NewWorkItemDialog } from "./components/NewWorkItemDialog";
import {
  QuickWorkItemDialog,
  type QuickWorkItemPreset,
} from "./components/QuickWorkItemDialog";
import {
  createDesktopViewportSignal,
  ProjectSidebar,
  readStoredSidebarOpen,
  SIDEBAR_OPEN_STORAGE_KEY,
  writeStoredSidebarOpen,
} from "./components/ProjectSidebar";
import { ServiceWorkerUpdateBanner } from "./components/ServiceWorkerUpdateBanner";
import { BANNER_TONE_CLASSES } from "./components/StatusBadge";
import { Button } from "./components/ui/Button";
import { cx } from "./components/ui/classes";
import { Label } from "./components/ui/Field";
import {
  Activity,
  AlertCircle,
  BookOpen,
  CheckCircle2,
  Cpu,
  ExternalLink,
  GitBranch,
  Inbox,
  Info,
  LayoutGrid,
  PanelLeftClose,
  PanelLeftOpen,
  Pause,
  Plus,
  Rocket,
  Settings,
  Shield,
  Sparkles,
} from "./components/ui/icons";
import { SegmentedControl, type SegmentedOption } from "./components/ui/SegmentedControl";
import { Select } from "./components/ui/Select";
import { type TabNavItem, Tabs, TabsPanel } from "./components/ui/Tabs";
import { ToastRegion, toast } from "./components/ui/Toast";
import { WorkItemDialog } from "./components/WorkItemDialog";
import { computeOnboardingProgress } from "./lib/onboardingProgress";
import {
  createOnlineSignal,
  registerAppResumeSync,
  registerServiceWorkerUpdates,
  type ServiceWorkerUpdateController,
  syncThemeColorMeta,
  type ThemePreference,
} from "./lib/pwa";
import { createAppRouter } from "./lib/routerSignal";
import { countConnectedWorkersByRole } from "./lib/workerCounts";
import {
  type ActiveTab,
  getSocketDisplayStatus,
  workspaceMachine,
} from "./machines/workspaceMachine";
import {
  type BoardViewMode,
  buildAdminPath,
  buildDevicePath,
  buildManualPath,
  buildTicketPath,
  buildWorkspaceUrl,
  isPlainLeftClick,
} from "./router";
import { BoardView } from "./views/BoardView";

const AdminTokensView = lazy(() => import("./views/AdminTokensView"), {
  export: "AdminTokensView",
});
const DeviceApprovalView = lazy(() => import("./views/DeviceApprovalView"), {
  export: "DeviceApprovalView",
});
const DagView = lazy(() => import("./views/DagView"), { export: "DagView" });
const GetStartedView = lazy(() => import("./views/GetStartedView"), { export: "GetStartedView" });
const InboxView = lazy(() => import("./views/InboxView"), { export: "InboxView" });
const ProjectSettingsView = lazy(() => import("./views/ProjectSettingsView"), {
  export: "ProjectSettingsView",
});
const TelemetryView = lazy(() => import("./views/TelemetryView"), { export: "TelemetryView" });
const TicketDetailView = lazy(() => import("./views/TicketDetailView"), {
  export: "TicketDetailView",
});

function formatBoundaryError(raw: unknown): string {
  if (raw instanceof Error && raw.message) {
    return raw.message;
  }
  if (typeof raw === "string" && raw.length > 0) {
    return raw;
  }
  return "An unexpected rendering error occurred.";
}

function ViewErrorBoundary(props: { label: string; children: JSX.Element }) {
  return (
    <Errored
      fallback={(err, reset) => (
        <section
          role="alert"
          class="flex flex-col items-start gap-3 rounded-xl border border-status-quarantine-border bg-status-quarantine-bg/40 p-6 text-status-quarantine-fg"
        >
          <div class="flex items-center gap-2">
            <AlertCircle class="size-4 shrink-0" aria-hidden="true" />
            <h2 class="m-0 text-base font-semibold">Failed to render {props.label}</h2>
          </div>
          <p class="m-0 text-sm opacity-90">{formatBoundaryError(err())}</p>
          <Button size="sm" onClick={reset}>
            Retry
          </Button>
        </section>
      )}
    >
      {props.children}
    </Errored>
  );
}

function renderViewLoadingFallback(title: string) {
  return (
    <section class="rounded-xl border border-border-subtle bg-surface p-6">
      <h1 class="m-0 text-lg font-semibold text-text-primary">{title}</h1>
      <p class="mt-1.5 mb-0 text-sm text-text-secondary">Loading view…</p>
    </section>
  );
}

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
  syncThemeColorMeta(theme);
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
  "get-started": "Get Started",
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
  const sidebarId = createUniqueId();
  let sidebarToggleRef: HTMLButtonElement | undefined;
  const [theme, setTheme] = createSignal<ThemePreference>(readStoredTheme());
  const [mobileDrawerOpen, setMobileDrawerOpen] = createSignal<boolean>(false);
  const isDesktop = createDesktopViewportSignal((desktop) => {
    if (desktop) {
      setMobileDrawerOpen(false);
    }
  });
  const [desktopSidebarOpen, setDesktopSidebarOpen] = createSignal<boolean>(
    readStoredSidebarOpen()
  );
  const [route, navigate] = createAppRouter();
  const initialRoute = untrack(route);
  const [boardView, setBoardView] = createSignal<BoardViewMode>(
    initialRoute.kind === "workspace" && initialRoute.view
      ? initialRoute.view
      : readStoredBoardView()
  );
  const [loadedTicket, setLoadedTicket] = createSignal<LoadedTicketMeta | null>(null);
  let workerLogBatchSeq = 0;
  const [latestWorkerLogBatch, setLatestWorkerLogBatch] = createSignal<{
    seq: number;
    entries: readonly WorkerLogEntry[];
  } | null>(null);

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
  const createWorkItemDialog = () => snapshot.context.createWorkItemDialog;
  const quickWorkItemPreset = (): QuickWorkItemPreset | null => {
    const mode = createWorkItemDialog();
    return mode !== null && mode !== "full" ? mode : null;
  };
  const newProjectDialogOpen = () => snapshot.context.newProjectDialogOpen;
  const banner = () => snapshot.context.banner;
  const refreshNonce = () => snapshot.context.refreshNonce;

  const bootLoading = () => snapshot.matches({ workspace: "booting" });
  const projectLoading = () => snapshot.matches({ workspace: { ready: "loadingProject" } });
  const seeding = () => snapshot.matches({ workspace: { ready: "seeding" } });
  const socketStatus = () => getSocketDisplayStatus(snapshot);
  const isOnline = createOnlineSignal();
  const effectiveSocketStatus = () => (!isOnline() ? "offline" : socketStatus());
  const [swUpdateReady, setSwUpdateReady] = createSignal(false);
  let swUpdateController: ServiceWorkerUpdateController | null = null;

  registerAppResumeSync(() => {
    send({ type: "RESUME_SYNC" });
  });

  if (typeof window.matchMedia === "function") {
    const colorSchemeMedia = window.matchMedia("(prefers-color-scheme: dark)");
    const handleColorSchemeChange = () => {
      if (theme() === "system") {
        syncThemeColorMeta("system");
      }
    };
    colorSchemeMedia.addEventListener("change", handleColorSchemeChange);
    onCleanup(() => {
      colorSchemeMedia.removeEventListener("change", handleColorSchemeChange);
    });
  }

  onSettled(() => {
    const notifySubscription = actorRef.on("NOTIFY", (event) => {
      if (event.tone === "success") {
        toast.success(event.title, { description: event.description });
      } else {
        toast.error(event.title, { description: event.description });
      }
    });
    const workerLogsSubscription = actorRef.on("WORKER_LOGS", (event) => {
      workerLogBatchSeq += 1;
      setLatestWorkerLogBatch({ seq: workerLogBatchSeq, entries: event.entries });
    });
    swUpdateController = registerServiceWorkerUpdates({
      enabled: import.meta.env.PROD,
      onUpdateAvailable: () => {
        setSwUpdateReady(true);
      },
    });
    return () => {
      notifySubscription.unsubscribe();
      workerLogsSubscription.unsubscribe();
      swUpdateController?.dispose();
      swUpdateController = null;
    };
  });

  createEffect(selectedProjectId, () => {
    setLatestWorkerLogBatch(null);
  });

  createEffect(theme, (nextTheme) => {
    applyThemePreference(nextTheme);
  });

  const sidebarVisible = () => (isDesktop() ? desktopSidebarOpen() : mobileDrawerOpen());
  const isMobileDrawerOpen = () => !isDesktop() && mobileDrawerOpen();
  let pendingRestoreFocus = false;
  let wasMobileDrawerOpen = false;

  const closeMobileDrawer = (options?: { restoreFocus?: boolean }) => {
    const wasOpen = !isDesktop() && mobileDrawerOpen();
    if (!wasOpen) {
      setMobileDrawerOpen(false);
      return;
    }
    if (options?.restoreFocus) {
      pendingRestoreFocus = true;
    }
    setMobileDrawerOpen(false);
  };

  createEffect(isMobileDrawerOpen, (open) => {
    if (wasMobileDrawerOpen && !open && pendingRestoreFocus) {
      pendingRestoreFocus = false;
      sidebarToggleRef?.focus();
    } else if (open) {
      pendingRestoreFocus = false;
    }
    wasMobileDrawerOpen = open;
  });

  const toggleSidebar = () => {
    if (isDesktop()) {
      const next = !desktopSidebarOpen();
      setDesktopSidebarOpen(next);
      writeStoredSidebarOpen(next);
    } else {
      setMobileDrawerOpen((prev) => !prev);
    }
  };

  const handleStorage = (event: StorageEvent) => {
    if (event.key === THEME_STORAGE_KEY) {
      if (event.newValue === "light" || event.newValue === "dark") {
        setTheme(event.newValue);
      } else {
        setTheme("system");
      }
      return;
    }
    if (event.key === SIDEBAR_OPEN_STORAGE_KEY) {
      setDesktopSidebarOpen(event.newValue !== "false");
    }
  };
  window.addEventListener("storage", handleStorage);
  onCleanup(() => window.removeEventListener("storage", handleStorage));

  let hasSyncedInitialRoute = false;
  createEffect(route, (nextRoute) => {
    if (!hasSyncedInitialRoute) {
      hasSyncedInitialRoute = true;
      return;
    }
    setMobileDrawerOpen(false);
    if (nextRoute.kind === "ticket" || nextRoute.kind === "admin" || nextRoute.kind === "device") {
      send({ type: "CLOSE_WORK_ITEM" });
      return;
    }
    const ctx = actorRef.getSnapshot().context;
    const nextTab = nextRoute.tab ?? "board";
    if (nextTab !== ctx.activeTab) {
      send({ type: "SET_TAB", tab: nextTab });
    }
    if (nextRoute.view) {
      setBoardView(nextRoute.view);
    } else if (nextTab === "board") {
      setBoardView("board");
    }
    if (nextRoute.projectKey) {
      const lower = nextRoute.projectKey.toLowerCase();
      const matched = ctx.projects.find(
        (p) => p.key.toLowerCase() === lower || p.id === nextRoute.projectKey
      );
      if (matched && matched.id !== ctx.selectedProjectId) {
        send({ type: "SELECT_PROJECT", projectId: matched.id });
      }
    }
  });

  const selectedProject = createMemo(
    () => projects().find((p) => p.id === selectedProjectId()) ?? null
  );

  let hasCanonicalizedWorkspace = false;
  const workspaceSyncUrl = createMemo<string | null>(() => {
    if (route().kind !== "workspace" || projects().length === 0) {
      return null;
    }
    const proj = selectedProject();
    if (!proj) {
      return null;
    }
    const tab = activeTab();
    return buildWorkspaceUrl({
      projectKey: proj.key,
      tab,
      view: tab === "board" ? boardView() : null,
    });
  });

  createEffect(workspaceSyncUrl, (targetUrl) => {
    if (!targetUrl || hasCanonicalizedWorkspace) {
      return;
    }
    hasCanonicalizedWorkspace = true;
    const currentUrl = `${window.location.pathname}${window.location.search}`;
    if (targetUrl !== currentUrl) {
      navigate(targetUrl, { replace: true });
    }
  });

  const ticketAutoSelectProjectId = createMemo<string | null>(() => {
    if (route().kind !== "ticket" || bootLoading()) {
      return null;
    }
    const ticketMeta = loadedTicket();
    if (!ticketMeta || ticketMeta.projectId === selectedProjectId()) {
      return null;
    }
    return projects().some((p) => p.id === ticketMeta.projectId) ? ticketMeta.projectId : null;
  });

  createEffect(ticketAutoSelectProjectId, (projectId) => {
    if (projectId) {
      send({ type: "SELECT_PROJECT", projectId });
    }
  });

  const documentTitle = createMemo<string>(() => {
    const currentRoute = route();
    if (currentRoute.kind === "workspace") {
      return `${TAB_TITLES[activeTab()]} | Agent PM Control Plane`;
    }
    if (currentRoute.kind === "admin") {
      return "Admin — Role Token Management | Agent PM Control Plane";
    }
    if (currentRoute.kind === "device") {
      return "Authorize Worker Device | Agent PM Control Plane";
    }
    const ticketMeta = loadedTicket();
    if (
      ticketMeta &&
      (ticketMeta.itemKey.toLowerCase() === currentRoute.idOrKey.toLowerCase() ||
        ticketMeta.id === currentRoute.idOrKey)
    ) {
      return `${ticketMeta.itemKey}: ${ticketMeta.title} | Agent PM Control Plane`;
    }
    return `${currentRoute.idOrKey} | Agent PM Control Plane`;
  });

  createEffect(documentTitle, (title) => {
    document.title = title;
  });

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
    view?: BoardViewMode | null;
    replace?: boolean;
  }) => {
    const selectedProj = projects().find((p) => p.id === selectedProjectId()) ?? null;
    const nextTab = options?.tab ?? activeTab();
    const nextProjectKey =
      options?.projectKey !== undefined
        ? options.projectKey
        : (selectedProj?.key ?? loadedTicket()?.projectKey ?? null);
    const nextView =
      nextTab === "board" ? (options?.view !== undefined ? options.view : boardView()) : null;
    const targetUrl = buildWorkspaceUrl({
      projectKey: nextProjectKey,
      tab: nextTab,
      view: nextView,
    });
    if (nextProjectKey) {
      hasCanonicalizedWorkspace = true;
    }
    navigate(targetUrl, options);
    if (!options?.replace) {
      window.scrollTo(0, 0);
    }
  };

  const navigateToAdmin = (options?: { replace?: boolean }) => {
    const targetUrl = buildAdminPath();
    closeMobileDrawer({ restoreFocus: true });
    send({ type: "CLOSE_WORK_ITEM" });
    navigate(targetUrl, options);
    if (!options?.replace) {
      window.scrollTo(0, 0);
    }
  };

  const navigateToDevice = (code: string | null, options?: { replace?: boolean }) => {
    const targetUrl = buildDevicePath(code);
    closeMobileDrawer({ restoreFocus: true });
    send({ type: "CLOSE_WORK_ITEM" });
    navigate(targetUrl, options);
    if (!options?.replace) {
      window.scrollTo(0, 0);
    }
  };

  const handleTicketLoaded = (detail: WorkItemDetail) => {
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

  const onboardingProgress = createMemo(() =>
    computeOnboardingProgress({
      project: selectedProject(),
      repositories: repositories(),
      vcsSettings: vcsSettings(),
      workerClients: workerClients(),
      board: board(),
    })
  );

  const projectOptions = createMemo(() =>
    projects().map((project) => ({
      value: project.id,
      label: `${project.key} — ${project.name}`,
    }))
  );

  const canReadActors = () => {
    const currentActor = actor();
    return currentActor !== null && hasScope(currentActor, "actors:read");
  };

  const navTabs: readonly TabNavItem<ActiveTab>[] = [
    {
      value: "get-started",
      label: "Get Started",
      shortLabel: "Start",
      icon: () => <Rocket class="size-4" />,
      badgeText: () => (selectedProject() ? onboardingProgress().badgeLabel : ""),
      badgeTone: () => (onboardingProgress().isComplete ? "done" : "neutral"),
    },
    {
      value: "board",
      label: "Board",
      shortLabel: "Board",
      icon: () => <LayoutGrid class="size-4" />,
    },
    {
      value: "dag",
      label: "Dependency DAG",
      shortLabel: "DAG",
      icon: () => <GitBranch class="size-4" />,
    },
    {
      value: "inbox",
      label: "Approval Inbox",
      shortLabel: "Inbox",
      icon: () => <Inbox class="size-4" />,
      badgeCount: pendingInboxCount,
    },
    {
      value: "telemetry",
      label: "Telemetry",
      shortLabel: "Stats",
      icon: () => <Activity class="size-4" />,
    },
    {
      value: "settings",
      label: "Settings",
      shortLabel: "Settings",
      icon: () => <Settings class="size-4" />,
    },
  ];
  const mobileNavTabs: readonly TabNavItem<ActiveTab>[] = navTabs.filter(
    (tab) => tab.value !== "get-started"
  );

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

  const settingsPanelData = createMemo(() => {
    if (activeTab() !== "settings") {
      return null;
    }
    const proj = selectedProject();
    const vcs = vcsSettings();
    return proj && vcs ? { proj, vcs } : null;
  });
  const ticketIdOrKey = createMemo(() => {
    const r = route();
    return r.kind === "ticket" ? r.idOrKey : null;
  });
  const adminBackLabel = createMemo(() => {
    const sp = selectedProject();
    return sp ? `Back to ${sp.key} Workspace` : "Back to Workspace";
  });
  const canCreateProject = () => {
    const currentActor = actor();
    return currentActor !== null && hasScope(currentActor, "projects:write");
  };
  const canWriteTasks = () => {
    const currentActor = actor();
    return currentActor !== null && hasScope(currentActor, "tasks:write");
  };
  const canApproveGates = () => {
    const currentActor = actor();
    return (
      currentActor !== null &&
      currentActor.role === "human" &&
      hasScope(currentActor, "approvals:decide")
    );
  };
  const workerSummary = createMemo(() => {
    const wc = workerClients();
    const dispatchPaused = wc?.dispatchPaused === true;
    const connectedWorkers = wc?.connectedCount ?? 0;
    const busyWorkers = wc?.busyCount ?? 0;
    const {
      builder: connectedBuilders,
      reviewer: connectedReviewers,
      pm: connectedPms,
    } = countConnectedWorkersByRole(wc?.workers ?? []);
    const workersUnit = connectedWorkers === 1 ? "Worker" : "Workers";
    const baseWorkersLabel =
      connectedPms > 0
        ? busyWorkers > 0
          ? `${connectedWorkers} ${workersUnit} (${connectedBuilders}B/${connectedReviewers}R/${connectedPms}P · ${busyWorkers} busy)`
          : `${connectedWorkers} ${workersUnit} (${connectedBuilders}B/${connectedReviewers}R/${connectedPms}P)`
        : connectedReviewers > 0
          ? busyWorkers > 0
            ? `${connectedWorkers} ${workersUnit} (${connectedBuilders}B/${connectedReviewers}R · ${busyWorkers} busy)`
            : `${connectedWorkers} ${workersUnit} (${connectedBuilders}B/${connectedReviewers}R)`
          : busyWorkers > 0
            ? `${connectedWorkers} ${workersUnit} (${busyWorkers} busy)`
            : `${connectedWorkers} ${workersUnit}`;
    const baseWorkersAriaLabel =
      connectedPms > 0
        ? `${connectedWorkers} ${workersUnit} (${connectedBuilders} builder, ${connectedReviewers} reviewer, ${connectedPms} PM) — view in Telemetry`
        : connectedReviewers > 0
          ? `${connectedWorkers} ${workersUnit} (${connectedBuilders} builder, ${connectedReviewers} reviewer) — view in Telemetry`
          : `${baseWorkersLabel} — view in Telemetry`;
    const workersLabel = dispatchPaused ? `Paused · ${baseWorkersLabel}` : baseWorkersLabel;
    const workersAriaLabel = dispatchPaused
      ? `Dispatch paused — ${baseWorkersAriaLabel}`
      : baseWorkersAriaLabel;
    return { connectedWorkers, dispatchPaused, workersLabel, workersAriaLabel };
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
      orientation="vertical"
      value={route().kind === "workspace" ? activeTab() : null}
      onValueChange={(tab) => {
        send({ type: "SET_TAB", tab });
        closeMobileDrawer({ restoreFocus: true });
        navigateToWorkspace({ tab });
      }}
      class="flex min-h-dvh flex-col bg-canvas text-text-primary"
    >
      <a
        href="#main-content"
        inert={isMobileDrawerOpen() || undefined}
        class="sr-only focus:not-sr-only focus:fixed focus:top-3 focus:left-3 focus:z-200 focus:rounded-md focus:bg-accent-solid focus:px-3 focus:py-2 focus:text-sm focus:font-semibold focus:text-accent-contrast focus:no-underline"
      >
        Skip to main content
      </a>

      <header
        inert={isMobileDrawerOpen() || undefined}
        class="sticky top-0 z-40 border-b border-border-subtle bg-surface/90 pt-[env(safe-area-inset-top,0px)] backdrop-blur-md"
      >
        <div class="flex w-full items-center justify-between gap-2 px-3 py-2 pl-[max(0.75rem,env(safe-area-inset-left,0px))] pr-[max(0.75rem,env(safe-area-inset-right,0px))] sm:px-5">
          <div class="flex min-w-0 flex-1 items-center gap-2 sm:gap-2.5">
            <Button
              ref={(el) => {
                sidebarToggleRef = el;
              }}
              variant="ghost"
              size="sm"
              data-icon-button="true"
              class="h-8 w-8 shrink-0 border border-border-subtle/80 bg-surface px-0 text-text-secondary hover:bg-surface-muted hover:text-text-primary"
              aria-expanded={sidebarVisible() ? "true" : "false"}
              aria-controls={sidebarId}
              aria-label={
                sidebarVisible() ? "Hide navigation sidebar" : "Show navigation sidebar"
              }
              title={sidebarVisible() ? "Hide navigation sidebar" : "Show navigation sidebar"}
              onClick={toggleSidebar}
            >
              <Show
                when={sidebarVisible()}
                fallback={<PanelLeftOpen class="size-4 shrink-0" aria-hidden="true" />}
              >
                <PanelLeftClose class="size-4 shrink-0" aria-hidden="true" />
              </Show>
            </Button>

            <a
              href={backHref()}
              class="inline-flex shrink-0 items-center gap-2 text-sm font-semibold tracking-tight text-text-primary no-underline hover:text-accent"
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
              <Show
                when={projects().length > 0}
                fallback={
                  <span>
                    Agent PM<span class="sr-only sm:not-sr-only"> Control Plane</span>
                  </span>
                }
              >
                <span class="sr-only sm:not-sr-only">Agent PM Control Plane</span>
              </Show>
            </a>

            <Show when={projects().length > 0}>
              <div class="flex min-w-0 flex-1 items-center gap-1.5 sm:flex-none sm:gap-2">
                <div class="flex min-w-0 flex-1 items-center gap-2 sm:flex-none">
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
                      if (nextId) {
                        const nextProj = projects().find((p) => p.id === nextId);
                        navigateToWorkspace({
                          projectKey: nextProj?.key ?? nextId,
                          tab: activeTab(),
                        });
                      }
                    }}
                    options={projectOptions()}
                    placeholder="Select project…"
                    class="min-w-0 flex-1 sm:w-52 sm:flex-none"
                  />
                </div>
                <Show when={canCreateProject()}>
                  <Button
                    size="sm"
                    aria-label="New Project"
                    class="shrink-0 max-sm:px-2"
                    onClick={() => send({ type: "SET_NEW_PROJECT_DIALOG", open: true })}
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
                effectiveSocketStatus() === "connected"
                  ? "border-transparent bg-status-done-bg text-status-done-fg"
                  : effectiveSocketStatus() === "reconnecting"
                    ? "border-transparent bg-status-active-bg text-status-active-fg"
                    : "border-border-subtle bg-surface-muted text-text-secondary"
              )}
              data-state={effectiveSocketStatus()}
            >
              <span
                class={cx(
                  "size-2 rounded-full",
                  effectiveSocketStatus() === "connected"
                    ? "bg-status-done-fg animate-pulse"
                    : effectiveSocketStatus() === "reconnecting"
                      ? "bg-status-active-fg"
                      : "bg-status-muted-fg"
                )}
                aria-hidden="true"
              />
              <span>
                {effectiveSocketStatus() === "connected"
                  ? "Live WS"
                  : effectiveSocketStatus() === "reconnecting"
                    ? "Reconnecting"
                    : "Offline"}
              </span>
            </span>
          </div>
        </div>
      </header>

      <div class="flex min-h-0 flex-1">
        <ProjectSidebar
          id={sidebarId}
          items={navTabs}
          isDesktop={isDesktop()}
          open={sidebarVisible()}
          projectLabel={selectedProject()?.key ?? loadedTicket()?.projectKey ?? null}
          onCloseMobile={closeMobileDrawer}
          onItemSelect={() => closeMobileDrawer({ restoreFocus: true })}
          footer={
            <div class="flex flex-col gap-2">
              <Show when={selectedProject()}>
                <button
                  type="button"
                  class={cx(
                    "inline-flex h-8 w-full cursor-pointer items-center gap-2 rounded-md border px-2.5 text-left text-xs font-medium transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring forced-colors:data-[state=active]:border-[Highlight]",
                    workerSummary().dispatchPaused
                      ? "border-status-active-fg/50 bg-status-active-bg text-status-active-fg hover:border-status-active-fg"
                      : workerSummary().connectedWorkers > 0
                        ? "border-accent/50 bg-accent-soft text-accent hover:border-accent"
                        : "border-border-subtle bg-surface-muted text-text-secondary hover:border-border-strong hover:text-text-primary"
                  )}
                  data-state={
                    workerSummary().dispatchPaused
                      ? "paused"
                      : workerSummary().connectedWorkers > 0
                        ? "active"
                        : "idle"
                  }
                  data-dispatch-paused={workerSummary().dispatchPaused ? "true" : "false"}
                  aria-label={workerSummary().workersAriaLabel}
                  title={workerSummary().workersLabel}
                  onClick={() => {
                    send({ type: "SET_TAB", tab: "telemetry" });
                    closeMobileDrawer({ restoreFocus: true });
                    navigateToWorkspace({ tab: "telemetry" });
                  }}
                >
                  <Show
                    when={workerSummary().dispatchPaused}
                    fallback={<Cpu class="size-3.5 shrink-0" aria-hidden="true" />}
                  >
                    <Pause class="size-3.5 shrink-0" aria-hidden="true" />
                  </Show>
                  <span class="min-w-0 flex-1 truncate tabular-nums">
                    {workerSummary().workersLabel}
                  </span>
                </button>
              </Show>

              <Show when={canReadActors()}>
                <a
                  href={buildAdminPath()}
                  data-touch-target="true"
                  class={cx(
                    "inline-flex h-8 w-full items-center gap-2 rounded-md border px-2.5 text-xs font-medium no-underline transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring forced-colors:aria-[current=page]:border-[Highlight] forced-colors:aria-[current=page]:outline-2 forced-colors:aria-[current=page]:-outline-offset-2 forced-colors:aria-[current=page]:outline-[Highlight]",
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
                  <span class="min-w-0 flex-1 truncate">Admin</span>
                </a>
              </Show>

              <a
                href={buildManualPath()}
                target="_blank"
                rel="noopener noreferrer"
                data-touch-target="true"
                class="inline-flex h-8 w-full items-center gap-2 rounded-md border border-border-subtle bg-surface px-2.5 text-xs font-medium text-text-secondary no-underline transition-colors hover:bg-surface-muted hover:text-text-primary focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring"
                onClick={() => closeMobileDrawer({ restoreFocus: true })}
              >
                <BookOpen class="size-3.5 shrink-0" aria-hidden="true" />
                <span class="min-w-0 flex-1 truncate">Manual</span>
                <ExternalLink class="size-3 shrink-0 opacity-70" aria-hidden="true" />
                <span class="sr-only"> (opens in a new tab)</span>
              </a>

              <Show when={devMode()}>
                <Button
                  variant="primary"
                  size="sm"
                  class="w-full justify-center"
                  disabled={seeding()}
                  onClick={() => send({ type: "SEED_DEMO" })}
                >
                  <Sparkles class="size-3.5 shrink-0" aria-hidden="true" />
                  <span>{seeding() ? "Loading Demo…" : "Load Demo Data"}</span>
                </Button>
              </Show>

              <SegmentedControl
                ariaLabel="Color theme"
                value={theme()}
                onValueChange={setTheme}
                options={THEME_OPTIONS}
                fullWidth
              />

              <Show when={actor()}>
                {(a) => (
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
                )}
              </Show>
            </div>
          }
        />

        <main
          id="main-content"
          inert={isMobileDrawerOpen() || undefined}
          class="mx-auto flex w-full max-w-[1920px] min-w-0 flex-1 flex-col gap-4 px-3 pt-4 pb-[calc(5rem+env(safe-area-inset-bottom,0px))] pl-[max(0.75rem,env(safe-area-inset-left,0px))] pr-[max(0.75rem,env(safe-area-inset-right,0px))] outline-none sm:px-6 lg:py-5"
          tabindex={-1}
        >
        <Show when={!isOnline()}>
          <div
            role="status"
            aria-live="polite"
            data-offline-banner="true"
            class={cx(
              "flex items-center gap-2 rounded-lg border px-3.5 py-2 text-xs font-medium sm:text-sm",
              BANNER_TONE_CLASSES.warning
            )}
          >
            <AlertCircle class="size-4 shrink-0" aria-hidden="true" />
            <span>
              You are offline. Viewing cached workspace — live updates will resume when connected.
            </span>
          </div>
        </Show>

        <Show when={swUpdateReady()}>
          <ServiceWorkerUpdateBanner
            onReload={() => swUpdateController?.applyUpdate()}
            onDismiss={() => setSwUpdateReady(false)}
          />
        </Show>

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
                <TabsPanel value="get-started">
                  <Show
                    when={activeTab() === "get-started" ? selectedProject() : null}
                    fallback={renderLoadingPanel("get-started")}
                  >
                    {(proj) => (
                      <ViewErrorBoundary label="Get Started">
                        <Loading fallback={renderViewLoadingFallback(TAB_TITLES["get-started"])}>
                          <GetStartedView
                            project={proj()}
                            repositories={repositories()}
                            vcsSettings={vcsSettings()}
                            workerClients={workerClients()}
                            board={board()}
                            canWriteProjects={canCreateProject()}
                            canWriteTasks={canWriteTasks()}
                            onNavigateTab={(tab) => {
                              send({ type: "SET_TAB", tab });
                              navigateToWorkspace({ tab });
                            }}
                            onOpenNewItem={(mode) =>
                              send({ type: "SET_CREATE_WORK_ITEM_DIALOG", mode })
                            }
                            onNavigateAdmin={() => navigateToAdmin()}
                            onNavigateDevice={() => navigateToDevice(null)}
                          />
                        </Loading>
                      </ViewErrorBoundary>
                    )}
                  </Show>
                </TabsPanel>

                <TabsPanel value="board">
                  <Show
                    when={activeTab() === "board" ? board() : null}
                    fallback={renderLoadingPanel("board")}
                  >
                    {(b) => (
                      <ViewErrorBoundary label="Execution Board">
                        <BoardView
                          board={b()}
                          viewMode={boardView()}
                          onViewModeChange={(nextView) => {
                            setBoardView(nextView);
                            writeStoredBoardView(nextView);
                            navigateToWorkspace({ tab: "board", view: nextView });
                          }}
                          canWriteTasks={canWriteTasks()}
                          onSelectWorkItem={(id) =>
                            send({ type: "OPEN_WORK_ITEM", workItemId: id })
                          }
                          onOpenNewItem={(mode) =>
                            send({ type: "SET_CREATE_WORK_ITEM_DIALOG", mode })
                          }
                          onMutated={handleMutationSuccess}
                        />
                      </ViewErrorBoundary>
                    )}
                  </Show>
                </TabsPanel>

                <TabsPanel value="dag">
                  <Show
                    when={activeTab() === "dag" ? dag() : null}
                    fallback={renderLoadingPanel("dag")}
                  >
                    {(d) => (
                      <ViewErrorBoundary label="Dependency DAG">
                        <Loading fallback={renderViewLoadingFallback(TAB_TITLES.dag)}>
                          <DagView
                            dag={d()}
                            canWriteTasks={canWriteTasks()}
                            onSelectWorkItem={(id) =>
                              send({ type: "OPEN_WORK_ITEM", workItemId: id })
                            }
                            onMutated={handleMutationSuccess}
                          />
                        </Loading>
                      </ViewErrorBoundary>
                    )}
                  </Show>
                </TabsPanel>

                <TabsPanel value="inbox">
                  <Show
                    when={activeTab() === "inbox" ? inbox() : null}
                    fallback={renderLoadingPanel("inbox")}
                  >
                    {(i) => (
                      <ViewErrorBoundary label="Approval Inbox">
                        <Loading fallback={renderViewLoadingFallback(TAB_TITLES.inbox)}>
                          <InboxView
                            inbox={i()}
                            repositories={repositories()}
                            canApproveGates={canApproveGates()}
                            refreshNonce={refreshNonce()}
                            onSelectWorkItem={(id) =>
                              send({ type: "OPEN_WORK_ITEM", workItemId: id })
                            }
                            onMutated={handleMutationSuccess}
                          />
                        </Loading>
                      </ViewErrorBoundary>
                    )}
                  </Show>
                </TabsPanel>

                <TabsPanel value="telemetry">
                  <Show
                    when={activeTab() === "telemetry" ? telemetry() : null}
                    fallback={renderLoadingPanel("telemetry")}
                  >
                    {(t) => (
                      <ViewErrorBoundary label="Telemetry">
                        <Loading fallback={renderViewLoadingFallback(TAB_TITLES.telemetry)}>
                          <TelemetryView
                            telemetry={t()}
                            fallbackItems={board()?.items ?? []}
                            workerClients={workerClients()}
                            projectKey={selectedProject()?.key ?? null}
                            projectId={selectedProjectId()}
                            latestWorkerLogBatch={latestWorkerLogBatch()}
                            socketConnected={effectiveSocketStatus() === "connected"}
                            canWriteProjects={canCreateProject()}
                            onMutated={handleMutationSuccess}
                            onSelectWorkItem={(id) =>
                              send({ type: "OPEN_WORK_ITEM", workItemId: id })
                            }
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
                            vcsProviders={vcsProviders()}
                            repositories={repositories()}
                            canWriteProjects={canCreateProject()}
                            onMutated={handleMutationSuccess}
                          />
                        </Loading>
                      </ViewErrorBoundary>
                    )}
                  </Show>
                </TabsPanel>
              </Show>
            </>
          }
        >
          <Match when={ticketIdOrKey()}>
            {(idOrKey) => (
              <ViewErrorBoundary label="Ticket Detail">
                <Loading fallback={renderViewLoadingFallback("Ticket Detail")}>
                  <TicketDetailView
                    idOrKey={idOrKey()}
                    canWriteTasks={canWriteTasks()}
                    canApproveGates={canApproveGates()}
                    refreshNonce={refreshNonce()}
                    backLabel={backLabel()}
                    backHref={backHref()}
                    onNavigateWorkspace={() => navigateToWorkspace()}
                    onNavigateTicket={navigateToTicket}
                    onTicketLoaded={handleTicketLoaded}
                    onMutated={handleMutationSuccess}
                  />
                </Loading>
              </ViewErrorBoundary>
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
              <ViewErrorBoundary label="Admin Role Token Management">
                <Loading fallback={renderViewLoadingFallback("Admin — Role Token Management")}>
                  <AdminTokensView
                    currentActor={actor()}
                    projectKey={selectedProject()?.key ?? null}
                    refreshNonce={refreshNonce()}
                    backHref={backHref()}
                    backLabel={adminBackLabel()}
                    onNavigateWorkspace={() => navigateToWorkspace()}
                    onNavigateDevice={(code) => navigateToDevice(code)}
                    onMutated={handleMutationSuccess}
                  />
                </Loading>
              </ViewErrorBoundary>
            </Show>
          </Match>

          <Match when={route().kind === "device"}>
            <Show
              when={!bootLoading()}
              fallback={
                <section class="rounded-xl border border-border-subtle bg-surface p-6">
                  <h1 class="m-0 text-lg font-semibold text-text-primary">
                    Authorize Worker Device
                  </h1>
                  <p class="mt-1.5 mb-0 text-sm text-text-secondary">
                    Connecting to control plane…
                  </p>
                </section>
              }
            >
              <ViewErrorBoundary label="Authorize Worker Device">
                <Loading fallback={renderViewLoadingFallback("Authorize Worker Device")}>
                  <DeviceApprovalView
                    code={(() => {
                      const r = route();
                      return r.kind === "device" ? r.code : null;
                    })()}
                    currentActor={actor()}
                    projects={projects()}
                    refreshNonce={refreshNonce()}
                    backHref={backHref()}
                    backLabel={adminBackLabel()}
                    onNavigateWorkspace={() => navigateToWorkspace()}
                    onNavigateDevice={(code) => navigateToDevice(code)}
                    onNavigateAdmin={() => navigateToAdmin()}
                    onMutated={handleMutationSuccess}
                  />
                </Loading>
              </ViewErrorBoundary>
            </Show>
          </Match>
        </Switch>
      </main>
      </div>

      <ViewErrorBoundary label="Work Item Drawer">
        <WorkItemDialog
          workItemId={selectedWorkItemId()}
          repositories={repositories()}
          canWriteTasks={canWriteTasks()}
          canApproveGates={canApproveGates()}
          refreshNonce={refreshNonce()}
          onClose={() => send({ type: "CLOSE_WORK_ITEM" })}
          onSelectWorkItem={(id) => send({ type: "OPEN_WORK_ITEM", workItemId: id })}
          onOpenFullPage={(itemKey) => navigateToTicket(itemKey)}
          onMutated={handleMutationSuccess}
        />
      </ViewErrorBoundary>

      <Show when={selectedProjectId()}>
        {(projectId) => (
          <>
            <ViewErrorBoundary label="Quick Create Work Item Dialog">
              <QuickWorkItemDialog
                preset={quickWorkItemPreset()}
                projectId={projectId()}
                onClose={() => send({ type: "SET_CREATE_WORK_ITEM_DIALOG", mode: null })}
                onCreated={(created) =>
                  handleMutationSuccess(`Created ${created.itemKey}: ${created.title}`)
                }
              />
            </ViewErrorBoundary>

            <ViewErrorBoundary label="Create Work Item Dialog">
              <NewWorkItemDialog
                open={createWorkItemDialog() === "full"}
                projectId={projectId()}
                repositories={repositories()}
                existingItems={board()?.items ?? []}
                onClose={() => send({ type: "SET_CREATE_WORK_ITEM_DIALOG", mode: null })}
                onCreated={(created) =>
                  handleMutationSuccess(`Created ${created.itemKey}: ${created.title}`)
                }
              />
            </ViewErrorBoundary>
          </>
        )}
      </Show>

      <Show when={canCreateProject()}>
        <ViewErrorBoundary label="Create Project Dialog">
          <NewProjectDialog
            open={newProjectDialogOpen()}
            onClose={() => send({ type: "SET_NEW_PROJECT_DIALOG", open: false })}
            onCreated={(project) => {
              const replace = route().kind === "workspace" && !hasCanonicalizedWorkspace;
              send({ type: "PROJECT_CREATED", project });
              navigateToWorkspace({
                projectKey: project.key,
                tab: "get-started",
                replace,
              });
            }}
          />
        </ViewErrorBoundary>
      </Show>

      <Show when={!isDesktop()}>
        <MobileBottomNav
          items={mobileNavTabs}
          activeTab={route().kind === "workspace" ? activeTab() : null}
          inert={isMobileDrawerOpen() || undefined}
          onSelect={(tab) => {
            send({ type: "SET_TAB", tab });
            closeMobileDrawer();
            navigateToWorkspace({ tab });
          }}
        />
      </Show>

      <ToastRegion inert={isMobileDrawerOpen() || undefined} />
    </Tabs>
  );
}
