import { useActor } from "@xstate/solid";
import {
  createEffect,
  createMemo,
  createSignal,
  createUniqueId,
  Loading,
  lazy,
  Match,
  onCleanup,
  onSettled,
  Show,
  Switch,
  untrack,
} from "solid-js";
import {
  hasScope,
  isSafeRelativeNotificationUrl,
  PushNotificationPayloadSchema,
  type WorkerLogEntry,
  type WorkItemDetail,
  type WorkItemStatus,
} from "./api";
import { AppHeader } from "./components/app/AppHeader";
import { AppSidebarFooter } from "./components/app/AppSidebarFooter";
import { AppWorkspacePanels } from "./components/app/AppWorkspacePanels";
import {
  applyThemePreference,
  readStoredBoardView,
  readStoredTheme,
  THEME_STORAGE_KEY,
  writeStoredBoardView,
} from "./components/app/shellStorage";
import {
  renderViewLoadingFallback,
  TAB_TITLES,
  ViewErrorBoundary,
} from "./components/app/ViewShellHelpers";
import { formatWorkerSummary } from "./components/app/workerSummary";
import { MobileBottomNav } from "./components/MobileBottomNav";
import { NewProjectDialog } from "./components/NewProjectDialog";
import { NewWorkItemDialog } from "./components/NewWorkItemDialog";
import { NotificationsDialog } from "./components/NotificationsDialog";
import {
  createDesktopViewportSignal,
  ProjectSidebar,
  readStoredSidebarOpen,
  SIDEBAR_OPEN_STORAGE_KEY,
  writeStoredSidebarOpen,
} from "./components/ProjectSidebar";
import { QuickWorkItemDialog, type QuickWorkItemPreset } from "./components/QuickWorkItemDialog";
import { ServiceWorkerUpdateBanner } from "./components/ServiceWorkerUpdateBanner";
import { BANNER_TONE_CLASSES } from "./components/StatusBadge";
import { Button } from "./components/ui/Button";
import { cx } from "./components/ui/classes";
import {
  Activity,
  AlertCircle,
  CheckCircle2,
  GitBranch,
  Inbox,
  Info,
  LayoutGrid,
  Radio,
  Rocket,
  Settings,
} from "./components/ui/icons";
import { type TabNavItem, Tabs } from "./components/ui/Tabs";
import { ToastRegion, toast } from "./components/ui/Toast";
import { WorkItemDialog } from "./components/WorkItemDialog";
import {
  buildNotificationDedupeKey,
  classifyIncomingBoardEvent,
  createNotificationDeduper,
  type LocalNotificationPreferences,
  readLocalNotificationPreferences,
  writeLocalNotificationPreferences,
} from "./lib/notifications";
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
import {
  type ActiveTab,
  getSocketDisplayStatus,
  workspaceMachine,
} from "./machines/workspaceMachine";
import {
  type BoardViewMode,
  buildAdminPath,
  buildDevicePath,
  buildStatechartPath,
  buildTicketPath,
  buildWorkspaceUrl,
} from "./router";

const AdminTokensView = lazy(() => import("./views/AdminTokensView"), {
  export: "AdminTokensView",
});
const DeviceApprovalView = lazy(() => import("./views/DeviceApprovalView"), {
  export: "DeviceApprovalView",
});
const StatechartView = lazy(() => import("./views/StatechartView"), {
  export: "StatechartView",
});
const TicketDetailView = lazy(() => import("./views/TicketDetailView"), {
  export: "TicketDetailView",
});

interface LoadedTicketMeta {
  id: string;
  itemKey: string;
  title: string;
  projectId: string;
  projectKey: string;
}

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
  const controlPlaneVersion = () => snapshot.context.controlPlaneVersion;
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
  const [notificationsDialogOpen, setNotificationsDialogOpen] = createSignal(false);
  const [notificationsEnabled, setNotificationsEnabled] = createSignal(false);
  const [notificationPrefs, setNotificationPrefs] = createSignal<LocalNotificationPreferences>(
    readLocalNotificationPreferences()
  );
  const notificationDeduper = createNotificationDeduper();
  let swUpdateController: ServiceWorkerUpdateController | null = null;

  const handleNotificationPrefsChange = (next: LocalNotificationPreferences) => {
    setNotificationPrefs(next);
    writeLocalNotificationPreferences(next);
  };

  const showNotificationToast = (input: {
    category: "attention" | "state_change" | "worker";
    title: string;
    body: string;
    url: string;
  }) => {
    const action = isSafeRelativeNotificationUrl(input.url)
      ? {
          label: "Open",
          onAction: () => {
            navigate(input.url);
          },
        }
      : undefined;
    const options = {
      description: input.body,
      ...(action ? { action } : {}),
    };
    if (input.category === "attention") {
      toast.warning(input.title, options);
    } else {
      toast.info(input.title, options);
    }
  };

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
    const boardEventSubscription = actorRef.on("BOARD_EVENT", ({ event }) => {
      const prefs = notificationPrefs();
      if (!prefs.foregroundToasts) {
        return;
      }
      const itemKeyById = new Map<string, string>();
      for (const item of board()?.items ?? []) {
        itemKeyById.set(item.id, item.itemKey);
      }
      const projectKey = selectedProject()?.key ?? event.projectId ?? "";
      const classified = classifyIncomingBoardEvent(event, { projectKey, itemKeyById });
      if (!classified || !prefs.categories[classified.descriptor.category]) {
        return;
      }
      const dedupeKey = buildNotificationDedupeKey({
        eventId: classified.eventId,
        tag: classified.descriptor.tag,
        kind: event.kind,
      });
      if (dedupeKey && !notificationDeduper.shouldNotify(dedupeKey)) {
        return;
      }
      showNotificationToast(classified.descriptor);
    });
    const handleServiceWorkerMessage = (messageEvent: MessageEvent) => {
      const data: unknown = messageEvent.data;
      if (
        typeof data !== "object" ||
        data === null ||
        !("type" in data) ||
        data.type !== "PUSH_RECEIVED"
      ) {
        return;
      }
      if (!("payload" in data)) {
        return;
      }
      const parsed = PushNotificationPayloadSchema.safeParse(data.payload);
      if (!parsed.success) {
        return;
      }
      const payload = parsed.data;
      const prefs = notificationPrefs();
      if (!prefs.foregroundToasts || !prefs.categories[payload.category]) {
        return;
      }
      const dedupeKey = buildNotificationDedupeKey({
        eventId: payload.eventId,
        tag: payload.tag,
      });
      if (dedupeKey && !notificationDeduper.shouldNotify(dedupeKey)) {
        return;
      }
      showNotificationToast(payload);
    };
    const serviceWorker =
      typeof navigator !== "undefined" && "serviceWorker" in navigator
        ? navigator.serviceWorker
        : null;
    serviceWorker?.addEventListener("message", handleServiceWorkerMessage);
    swUpdateController = registerServiceWorkerUpdates({
      enabled: import.meta.env.PROD,
      onUpdateAvailable: () => {
        setSwUpdateReady(true);
      },
    });
    return () => {
      notifySubscription.unsubscribe();
      workerLogsSubscription.unsubscribe();
      boardEventSubscription.unsubscribe();
      serviceWorker?.removeEventListener("message", handleServiceWorkerMessage);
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
    if (
      nextRoute.kind === "ticket" ||
      nextRoute.kind === "admin" ||
      nextRoute.kind === "device" ||
      nextRoute.kind === "statechart"
    ) {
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
    if (currentRoute.kind === "statechart") {
      return "Full Statechart | Agent PM Control Plane";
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

  const navigateToStatechart = (
    status?: WorkItemStatus | null,
    options?: { replace?: boolean }
  ) => {
    const targetUrl = buildStatechartPath(status);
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
      ? currentInbox.pendingGates.length +
          currentInbox.quarantinedItems.length +
          (currentInbox.awaitingSpecApprovalItems?.length ?? 0)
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
      value: "coordination",
      label: "Coordination",
      shortLabel: "Coord",
      icon: () => <Radio class="size-4" />,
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
  const canDecideSpecs = () => {
    const currentActor = actor();
    return (
      currentActor !== null &&
      currentActor.role === "human" &&
      hasScope(currentActor, "tasks:write")
    );
  };
  const canApproveGates = () => {
    const currentActor = actor();
    return (
      currentActor !== null &&
      currentActor.role === "human" &&
      hasScope(currentActor, "approvals:decide")
    );
  };
  const workerSummary = createMemo(() => formatWorkerSummary(workerClients()));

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

      <AppHeader
        inert={isMobileDrawerOpen() || undefined}
        isDesktop={isDesktop()}
        sidebarVisible={sidebarVisible()}
        sidebarId={sidebarId}
        onToggleRef={(el) => {
          sidebarToggleRef = el;
        }}
        onToggleSidebar={toggleSidebar}
        backHref={backHref()}
        isWorkspaceRoute={route().kind === "workspace"}
        onNavigateWorkspace={() => navigateToWorkspace()}
        hasProjects={projects().length > 0}
        projectLabelId={projectLabelId}
        projectSelectId={projectSelectId}
        selectedProjectId={selectedProjectId()}
        projectOptions={projectOptions()}
        onSelectProject={(nextId) => {
          send({ type: "SELECT_PROJECT", projectId: nextId });
          if (nextId) {
            const nextProj = projects().find((p) => p.id === nextId);
            navigateToWorkspace({
              projectKey: nextProj?.key ?? nextId,
              tab: activeTab(),
            });
          }
        }}
        canCreateProject={canCreateProject()}
        onOpenNewProject={() => send({ type: "SET_NEW_PROJECT_DIALOG", open: true })}
        socketStatus={effectiveSocketStatus()}
      />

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
            <AppSidebarFooter
              hasSelectedProject={selectedProject() !== null}
              workerSummary={workerSummary()}
              onOpenTelemetry={() => {
                send({ type: "SET_TAB", tab: "telemetry" });
                closeMobileDrawer({ restoreFocus: true });
                navigateToWorkspace({ tab: "telemetry" });
              }}
              onOpenNotifications={() => {
                closeMobileDrawer({ restoreFocus: true });
                setNotificationsDialogOpen(true);
              }}
              notificationsEnabled={notificationsEnabled()}
              canReadActors={canReadActors()}
              isAdminRoute={route().kind === "admin"}
              onNavigateAdmin={() => navigateToAdmin()}
              isStatechartRoute={route().kind === "statechart"}
              onNavigateStatechart={() => navigateToStatechart()}
              onManualClick={() => closeMobileDrawer({ restoreFocus: true })}
              collapsed={isDesktop() && !desktopSidebarOpen()}
              devMode={devMode()}
              seeding={seeding()}
              onSeedDemo={() => send({ type: "SEED_DEMO" })}
              theme={theme()}
              onThemeChange={setTheme}
              actor={actor()}
              controlPlaneVersion={controlPlaneVersion()}
            />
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
              <AppWorkspacePanels
                bootLoading={bootLoading()}
                projectLoading={projectLoading()}
                projectsCount={projects().length}
                selectedProjectId={selectedProjectId()}
                selectedProject={selectedProject()}
                activeTab={activeTab()}
                devMode={devMode()}
                controlPlaneVersion={controlPlaneVersion()}
                seeding={seeding()}
                repositories={repositories()}
                vcsSettings={vcsSettings()}
                vcsProviders={vcsProviders()}
                board={board()}
                boardView={boardView()}
                dag={dag()}
                inbox={inbox()}
                telemetry={telemetry()}
                workerClients={workerClients()}
                latestWorkerLogBatch={latestWorkerLogBatch()}
                socketConnected={effectiveSocketStatus() === "connected"}
                refreshNonce={refreshNonce()}
                canCreateProject={canCreateProject()}
                canWriteTasks={canWriteTasks()}
                canApproveGates={canApproveGates()}
                canDecideSpecs={canDecideSpecs()}
                onOpenNewProject={() => send({ type: "SET_NEW_PROJECT_DIALOG", open: true })}
                onSeedDemo={() => send({ type: "SEED_DEMO" })}
                onNavigateTab={(tab) => {
                  send({ type: "SET_TAB", tab });
                  navigateToWorkspace({ tab });
                }}
                onViewModeChange={(nextView) => {
                  setBoardView(nextView);
                  writeStoredBoardView(nextView);
                  navigateToWorkspace({ tab: "board", view: nextView });
                }}
                onSelectWorkItem={(id) => send({ type: "OPEN_WORK_ITEM", workItemId: id })}
                onOpenNewItem={(mode) => send({ type: "SET_CREATE_WORK_ITEM_DIALOG", mode })}
                onNavigateAdmin={() => navigateToAdmin()}
                onNavigateDevice={() => navigateToDevice(null)}
                onMutated={handleMutationSuccess}
              />
            }
          >
            <Match when={ticketIdOrKey()}>
              {(idOrKey) => (
                <ViewErrorBoundary label="Ticket Detail">
                  <Loading fallback={renderViewLoadingFallback("Ticket Detail")}>
                    <TicketDetailView
                      idOrKey={idOrKey()}
                      currentActor={actor()}
                      canWriteTasks={canWriteTasks()}
                      canApproveGates={canApproveGates()}
                      refreshNonce={refreshNonce()}
                      backLabel={backLabel()}
                      backHref={backHref()}
                      onNavigateWorkspace={() => navigateToWorkspace()}
                      onNavigateTicket={navigateToTicket}
                      onNavigateStatechart={(status) => navigateToStatechart(status)}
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

            <Match when={route().kind === "statechart"}>
              <ViewErrorBoundary label="Full Statechart">
                <Loading fallback={renderViewLoadingFallback("Full Statechart")}>
                  <StatechartView
                    initialStatus={(() => {
                      const r = route();
                      return r.kind === "statechart" ? r.status : null;
                    })()}
                    backHref={backHref()}
                    backLabel={adminBackLabel()}
                    onNavigateBack={() => navigateToWorkspace()}
                    onStatusSelect={(status) => navigateToStatechart(status, { replace: true })}
                  />
                </Loading>
              </ViewErrorBoundary>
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
                      controlPlaneVersion={controlPlaneVersion()}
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
          currentActor={actor()}
          repositories={repositories()}
          canWriteTasks={canWriteTasks()}
          canApproveGates={canApproveGates()}
          refreshNonce={refreshNonce()}
          onClose={() => send({ type: "CLOSE_WORK_ITEM" })}
          onSelectWorkItem={(id) => send({ type: "OPEN_WORK_ITEM", workItemId: id })}
          onOpenFullPage={(itemKey) => navigateToTicket(itemKey)}
          onNavigateStatechart={(status) => navigateToStatechart(status)}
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

      <ViewErrorBoundary label="Notifications Dialog">
        <NotificationsDialog
          open={notificationsDialogOpen()}
          onClose={() => setNotificationsDialogOpen(false)}
          selectedProject={selectedProject()}
          localPrefs={notificationPrefs()}
          onLocalPrefsChange={handleNotificationPrefsChange}
          onStatusChanged={setNotificationsEnabled}
        />
      </ViewErrorBoundary>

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
