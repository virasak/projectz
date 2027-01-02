import type { JSX } from "@solidjs/web";
import { render } from "@solidjs/web";
import { useActor } from "@xstate/solid";
import { createRoot, createSignal, flush } from "solid-js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createMachine } from "xstate";
import {
  createSnapshotFromWorkItem,
  getWorkItemCapabilities,
  isSpecComplete,
} from "../src/domain/state-machine";
import { DECLARE_BLOCKER_EVENT_CAUSE } from "../src/domain/types";
import { App } from "../web/src/App";
import {
  ACTOR_ROLE_METADATA,
  type ActorRecord,
  type AuthenticatedActor,
  type ProjectBoard,
  type ProjectDag,
  type ProjectEventRecord,
  type ProjectInbox,
  type ProjectRecord,
  type ProjectRepositoryRecord,
  type ProjectTelemetry,
  type ProjectVcsSettings,
  type ReviewVerdictSummary,
  type VcsProviderMetadata,
  type WorkerClientRecord,
  type WorkerClientsResponse,
  type WorkerLogEntry,
  type WorkerLogsResponse,
  type WorkItemDetail,
  WorkItemDetailSchema,
  type WorkItemMergeEligibility,
  type WorkItemRecord,
  type WorkItemStatus,
  uploadWorkItemMedia,
} from "../web/src/api";
import { ActorTokenDialog } from "../web/src/components/ActorTokenDialog";
import { MarkdownView } from "../web/src/components/MarkdownView";
import { NewProjectDialog } from "../web/src/components/NewProjectDialog";
import { NewWorkItemDialog } from "../web/src/components/NewWorkItemDialog";
import { NewWorkItemMenu } from "../web/src/components/NewWorkItemMenu";
import {
  readStoredSidebarOpen,
  SIDEBAR_OPEN_STORAGE_KEY,
  writeStoredSidebarOpen,
} from "../web/src/components/ProjectSidebar";
import {
  QUICK_WORK_ITEM_PRESETS,
  QuickWorkItemDialog,
  type QuickWorkItemPreset,
} from "../web/src/components/QuickWorkItemDialog";
import { StatechartInspector } from "../web/src/components/StatechartInspector";
import { VcsSyncHealthSection } from "../web/src/components/settings/VcsSyncHealthSection";
import {
  type RevealedActorToken,
  TokenRevealDialog,
} from "../web/src/components/TokenRevealDialog";
import { MergePrConfirmDialog } from "../web/src/components/ticket/MergePrConfirmDialog";
import { StateTrajectory } from "../web/src/components/ticket/StateTrajectory";
import { TicketMergePrSection } from "../web/src/components/ticket/TicketMergePrSection";
import { TicketPullRequestsAndReviews } from "../web/src/components/ticket/TicketPullRequestsAndReviews";
import { TicketSidebar } from "../web/src/components/ticket/TicketSidebar";
import { VerdictSummaryPills } from "../web/src/components/VerdictSummaryPills";
import { toast } from "../web/src/components/ui/Toast";
import { WorkerLogsPanel } from "../web/src/components/WorkerLogsPanel";
import { WorkItemDialog } from "../web/src/components/WorkItemDialog";
import { KANBAN_COLUMNS } from "../web/src/lib/boardDnd";
import { ALL_LANES_VALUE, ALL_STATUSES_VALUE, filterBoardItems } from "../web/src/lib/boardItems";
import { createNowClock } from "../web/src/lib/clock";
import {
  BOARD_ORDER_STORAGE_KEY,
  INBOX_ORDER_STORAGE_KEY,
} from "../web/src/components/app/shellStorage";
import { formatTimestamp } from "../web/src/lib/format";
import { createKeyedStore } from "../web/src/lib/stores";
import { buildManualPath } from "../web/src/router";
import { AdminTokensView } from "../web/src/views/AdminTokensView";
import { BoardView } from "../web/src/views/BoardView";
import { DagView } from "../web/src/views/DagView";
import { GetStartedView } from "../web/src/views/GetStartedView";
import { InboxView } from "../web/src/views/InboxView";
import { ProjectSettingsView } from "../web/src/views/ProjectSettingsView";
import { TelemetryView } from "../web/src/views/TelemetryView";
import { TicketDetailView } from "../web/src/views/TicketDetailView";

const disposers: Array<() => void> = [];

function mountSolid(factory: () => JSX.Element): HTMLElement {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const dispose = render(factory, host);
  disposers.push(() => {
    dispose();
    host.remove();
  });
  return host;
}

function cleanupAll() {
  while (disposers.length > 0) {
    const dispose = disposers.pop();
    dispose?.();
  }
}

afterEach(() => {
  cleanupAll();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function setInputValue(el: HTMLInputElement | HTMLTextAreaElement, value: string): void {
  el.value = value;
  el.dispatchEvent(new Event("input", { bubbles: true }));
}

function findButtonByText(root: ParentNode, text: string): HTMLButtonElement | undefined {
  return Array.from(root.querySelectorAll("button")).find((btn) =>
    (btn.textContent ?? "").includes(text)
  );
}

function inboxOptions(root: ParentNode): HTMLElement[] {
  return Array.from(root.querySelectorAll('[data-inbox-pane="list"] [role="option"]'));
}

function selectInboxOption(root: ParentNode, label: string): HTMLElement {
  const option = inboxOptions(root).find((element) => (element.textContent ?? "").includes(label));
  if (!option) {
    throw new Error(`missing inbox option ${label}`);
  }
  option.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
  option.dispatchEvent(new PointerEvent("pointerup", { bubbles: true }));
  option.click();
  flush();
  return option;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

/** Keeps Project Settings mounts from calling the live VCS sync endpoints. */
function stubSettingsDeliveries(deliveries: unknown[] = []): void {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/vcs/webhook-deliveries")) {
        return jsonResponse({ deliveries });
      }
      return jsonResponse({});
    })
  );
}

function clickDetailTab(root: ParentNode, label: string): HTMLButtonElement {
  const tab = Array.from(root.querySelectorAll<HTMLButtonElement>('[role="tab"]')).find((el) => {
    const text = (el.textContent ?? "").trim();
    return text === label || new RegExp(`^${label}\\d+$`).test(text);
  });
  if (!tab) {
    throw new Error(`Detail tab "${label}" not found`);
  }
  tab.click();
  flush();
  return tab;
}

function makeCountsByStatus(
  overrides?: Partial<Record<WorkItemStatus, number>>
): Record<WorkItemStatus, number> {
  return {
    backlog: 0,
    specifying: 0,
    awaiting_spec_approval: 0,
    ready: 0,
    leased: 0,
    in_progress: 0,
    awaiting_external: 0,
    in_review: 0,
    changes_requested: 0,
    awaiting_human_approval: 0,
    blocked: 0,
    done: 0,
    quarantined: 0,
    canceled: 0,
    ...overrides,
  };
}

function makeProject(overrides?: Partial<ProjectRecord>): ProjectRecord {
  return {
    id: "proj-1",
    key: "CORE",
    name: "Core Platform",
    description: "Control plane project",
    defaultBudget: {
      maxAttempts: 3,
      maxFixRounds: 2,
      maxAgentTurns: 10,
      maxCostUsd: 2.5,
    },
    trustBoundaryGlobs: ["src/auth/**"],
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

function makeWorkItem(overrides?: Partial<WorkItemRecord>): WorkItemRecord {
  return {
    id: "wi-1",
    projectId: "proj-1",
    itemKey: "CORE-1",
    parentId: null,
    type: "feature",
    title: "Implement statechart verification",
    specMarkdown: "Add tests",
    acceptanceCriteria: ["Typecheck passes"],
    specFeedback: null,
    status: "ready",
    priority: 1,
    targetRepoId: "repo-1",
    labels: ["xstate"],
    lane: null,
    isBrief: false,
    externalWait: null,
    budget: {
      maxAttempts: 3,
      maxFixRounds: 2,
      maxAgentTurns: 10,
      maxCostUsd: 2.5,
    },
    attemptsUsed: 0,
    fixRoundsUsed: 0,
    turnsUsed: 5,
    costUsdUsed: 1.0,
    activeLeaseActorId: null,
    activeFencingToken: 0,
    leaseExpiresAt: null,
    reviewLeases: [],
    createdBy: "human-1",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

function withServerAllowedActions(detail: WorkItemDetail): WorkItemDetail {
  const item = detail.workItem;
  const snap = createSnapshotFromWorkItem({
    workItemId: item.id,
    projectId: item.projectId,
    itemKey: item.itemKey,
    type: item.type,
    status: item.status,
    budget: item.budget,
    attemptsUsed: item.attemptsUsed,
    fixRoundsUsed: item.fixRoundsUsed,
    turnsUsed: item.turnsUsed,
    costUsdUsed: item.costUsdUsed,
    activeLeaseActorId: item.activeLeaseActorId,
    activeFencingToken: item.activeFencingToken,
    leaseExpiresAt: item.leaseExpiresAt,
    externalWait: item.externalWait,
    trustBoundaryGlobs: detail.project.trustBoundaryGlobs,
  });
  const pendingGatesCount = detail.approvalGates.filter((g) => g.status === "pending").length;
  const caps = getWorkItemCapabilities(snap, {
    specComplete: isSpecComplete(item),
    pendingGatesCount,
  });
  return { ...detail, allowedActions: caps.actions };
}

function makeWorkItemDetail(workItem: WorkItemRecord, project = makeProject()): WorkItemDetail {
  return {
    workItem,
    project,
    parent: null,
    children: [],
    targetRepo: null,
    blockers: [],
    blockedItems: [],
    checkpoints: [],
    pullRequests: [],
    reviewVerdicts: [],
    reviewFindings: [],
    approvalGates: [],
    allowedActions: [],
    media: [],
    artifactUris: [],
    events: [],
    roleMessages: [],
    usageEvents: [],
    lastReviewedSha: null,
    openBlockers: [],
    permalink: `http://localhost/tickets/${workItem.itemKey}`,
  };
}

function makeVerdictSummary(overrides?: Partial<ReviewVerdictSummary>): ReviewVerdictSummary {
  return {
    id: "rv-1",
    workItemId: "wi-1",
    focus: "code",
    verdict: "pass",
    isAdvisory: false,
    reviewedSha: "abc1234567890def",
    actorId: "reviewer-code",
    summary: "All checks green",
    blockerCount: 0,
    createdAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

function makeActorUser(overrides?: Partial<AuthenticatedActor>): AuthenticatedActor {
  return {
    id: "human-1",
    displayName: "Operator",
    role: "human",
    scopes: ["*"],
    authSource: "dev_bypass",
    ...overrides,
  };
}

function makeVcsProviders(): VcsProviderMetadata[] {
  return [
    {
      id: "none",
      displayName: "None (Disabled)",
      description: "Disable external VCS webhook ingestion.",
      supportsWebhooks: false,
      supportsPrComments: false,
      supportsAutoMerge: false,
    },
    {
      id: "github",
      displayName: "GitHub",
      description: "Receive GitHub webhooks and post PR comments.",
      supportsWebhooks: true,
      supportsPrComments: true,
      supportsAutoMerge: true,
    },
  ];
}

describe("NewProjectDialog", () => {
  it("renders expected fields when open and omits them when closed", () => {
    mountSolid(() => <NewProjectDialog open={true} onClose={vi.fn()} onCreated={vi.fn()} />);

    const openText = document.body.textContent ?? "";
    expect(openText).toContain("Create Project");
    expect(openText).toContain("Project Key");
    expect(openText).toContain("Project Name");
    expect(openText).toContain("Description (optional)");
    expect(openText).toContain("Trust Boundary Globs (optional)");
    expect(openText).toContain("Default Work-Item Budget (optional)");
    expect(openText).toContain("Max Attempts");
    expect(openText).toContain("Max Fix Rounds");
    expect(openText).toContain("Max Agent Turns");
    expect(openText).toContain("Max Cost USD");
    expect(openText).toContain("Cancel");

    cleanupAll();
    mountSolid(() => <NewProjectDialog open={false} onClose={vi.fn()} onCreated={vi.fn()} />);

    const closedText = document.body.textContent ?? "";
    expect(closedText).not.toContain("Project Key");
    expect(closedText).not.toContain("Default Work-Item Budget");
  });
});

describe("TelemetryView", () => {
  it("renders empty workers guidance and populated worker roster", () => {
    const project = makeProject();
    const item = makeWorkItem();
    const telemetry: ProjectTelemetry = {
      projectId: project.id,
      totalWorkItems: 1,
      countsByStatus: makeCountsByStatus({ ready: 1 }),
      totals: {
        attemptsUsed: 0,
        fixRoundsUsed: 0,
        turnsUsed: 5,
        costUsdUsed: 1.0,
        runCount: 0,
        inputTokens: 0,
        outputTokens: 0,
        cachedTokens: 0,
        unpricedRunCount: 0,
        costSources: { reported: 0, estimated: 0, unpriced: 0 },
      },
      activeLeases: 0,
      pendingApprovals: 0,
      openPullRequests: 0,
      actorRoleBreakdown: [],
      modelUsageBreakdown: [],
      modelsByWorkItemId: {},
      usageByWorkItemId: {},
      items: [item],
    };

    const emptyHost = mountSolid(() => (
      <TelemetryView
        telemetry={telemetry}
        fallbackItems={[item]}
        workerClients={{
          projectId: project.id,
          connectedCount: 0,
          idleCount: 0,
          busyCount: 0,
          drainingCount: 0,
          dispatchPaused: false,
          dispatchPausedAt: null,
          dispatchPausedBy: null,
          dispatchPausedReason: null,
          workers: [],
        }}
        projectKey="CORE"
        onSelectWorkItem={vi.fn()}
      />
    ));

    const emptyText = emptyHost.textContent ?? "";
    expect(emptyText).toContain("Connected Workers");
    expect(emptyText).toContain("Connected Worker Clients");
    expect(emptyText).toContain(
      "0 idle · 0 busy · 0 draining · 0 builder · 0 reviewer · 0 triage"
    );
    expect(emptyText).toContain(
      "0 connected (0 idle · 0 busy · 0 draining) · 0 builder · 0 reviewer · 0 triage"
    );
    expect(emptyText).toContain(
      "npm run builder -- --url <origin> --project CORE --token <BUILDER_TOKEN>"
    );
    expect(emptyText).toContain(
      "npm run reviewer -- --url <origin> --project CORE --token <REVIEWER_TOKEN> --focus code"
    );
    expect(emptyText).toContain(
      "npm run triage -- --url <origin> --project CORE --token <TRIAGE_TOKEN>"
    );

    const populatedClients: WorkerClientsResponse = {
      projectId: project.id,
      connectedCount: 4,
      idleCount: 2,
      busyCount: 1,
      drainingCount: 1,
      dispatchPaused: false,
      dispatchPausedAt: null,
      dispatchPausedBy: null,
      dispatchPausedReason: null,
      workers: [
        {
          clientId: "wc-1",
          projectId: project.id,
          clientName: "Builder One",
          actorId: "builder-1",
          actorDisplayName: "Builder Agent 1",
          role: "builder",
          reviewFocus: null,
          isAdvisory: false,
          runtime: "claude",
          model: null,
          effort: null,
          lane: null,
          status: "busy",
          connected: true,
          maxConcurrency: 2,
          activeJobs: [
            {
              runId: "run-1",
              workItemId: "wi-12",
              itemKey: "CORE-12",
              fencingToken: 1,
              pid: null,
              branch: "feat/demo",
              startedAt: "2026-01-01T00:00:00.000Z",
            },
          ],
          completedCount: 4,
          failedCount: 1,
          lastHeartbeatAt: "2026-01-01T00:05:00.000Z",
          connectedAt: "2026-01-01T00:00:00.000Z",
          disconnectedAt: null,
          hostname: "builder-host-1",
          version: "1.0.0",
        },
        {
          clientId: "wc-2",
          projectId: project.id,
          clientName: "Security Reviewer",
          actorId: "reviewer-sec",
          actorDisplayName: "Reviewer Security",
          role: "reviewer",
          reviewFocus: "security",
          isAdvisory: true,
          runtime: "codex",
          model: null,
          effort: null,
          lane: "security",
          status: "idle",
          connected: true,
          maxConcurrency: 1,
          activeJobs: [
            {
              runId: "run-2",
              workItemId: "wi-15",
              itemKey: "CORE-15",
              focus: "security",
              fencingToken: 2,
              pid: null,
              branch: "feat/demo",
              startedAt: "2026-01-01T00:01:00.000Z",
            },
          ],
          completedCount: 2,
          failedCount: 0,
          lastHeartbeatAt: "2026-01-01T00:05:00.000Z",
          connectedAt: "2026-01-01T00:00:00.000Z",
          disconnectedAt: null,
          hostname: "reviewer-host-1",
          version: "1.0.0",
        },
        {
          clientId: "wc-3",
          projectId: project.id,
          clientName: "Draining Worker",
          actorId: "builder-2",
          actorDisplayName: "Builder Agent 2",
          role: "builder",
          reviewFocus: null,
          isAdvisory: false,
          runtime: "custom",
          model: null,
          effort: null,
          lane: "frontend",
          status: "draining",
          connected: true,
          maxConcurrency: 1,
          activeJobs: [],
          completedCount: 1,
          failedCount: 0,
          lastHeartbeatAt: "2026-01-01T00:04:00.000Z",
          connectedAt: "2026-01-01T00:00:00.000Z",
          disconnectedAt: null,
          hostname: "builder-host-2",
          version: null,
        },
        {
          clientId: "wc-triage-1",
          projectId: project.id,
          clientName: "Triage Worker",
          actorId: "triage-1",
          actorDisplayName: "Triage Agent 1",
          role: "triage",
          reviewFocus: null,
          isAdvisory: false,
          runtime: "codex",
          model: null,
          effort: null,
          lane: null,
          status: "idle",
          connected: true,
          maxConcurrency: 1,
          activeJobs: [],
          completedCount: 3,
          failedCount: 0,
          lastHeartbeatAt: "2026-01-01T00:05:00.000Z",
          connectedAt: "2026-01-01T00:00:00.000Z",
          disconnectedAt: null,
          hostname: "triage-host-1",
          version: "1.0.0",
        },
        {
          clientId: "wc-triage-offline",
          projectId: project.id,
          clientName: "Offline Triage",
          actorId: "triage-2",
          actorDisplayName: "Triage Agent 2",
          role: "triage",
          reviewFocus: null,
          isAdvisory: false,
          runtime: "claude",
          model: null,
          effort: null,
          lane: null,
          status: "disconnected",
          connected: false,
          maxConcurrency: 1,
          activeJobs: [],
          completedCount: 0,
          failedCount: 0,
          lastHeartbeatAt: "2026-01-01T00:01:00.000Z",
          connectedAt: "2026-01-01T00:00:00.000Z",
          disconnectedAt: "2026-01-01T00:02:00.000Z",
          hostname: "triage-host-2",
          version: null,
        },
        {
          clientId: "wc-4",
          projectId: project.id,
          clientName: "Offline Builder",
          actorId: "builder-3",
          actorDisplayName: "Builder Agent 3",
          role: "builder",
          reviewFocus: null,
          isAdvisory: false,
          runtime: "custom",
          model: null,
          effort: null,
          lane: null,
          status: "disconnected",
          connected: false,
          maxConcurrency: 1,
          activeJobs: [],
          completedCount: 0,
          failedCount: 0,
          lastHeartbeatAt: "2026-01-01T00:01:00.000Z",
          connectedAt: "2026-01-01T00:00:00.000Z",
          disconnectedAt: "2026-01-01T00:02:00.000Z",
          hostname: "builder-host-3",
          version: null,
        },
        {
          clientId: "wc-5",
          projectId: project.id,
          clientName: "Offline Reviewer",
          actorId: "reviewer-code",
          actorDisplayName: "Reviewer Code",
          role: "reviewer",
          reviewFocus: "code",
          isAdvisory: false,
          runtime: "claude",
          model: null,
          effort: null,
          lane: null,
          status: "disconnected",
          connected: false,
          maxConcurrency: 1,
          activeJobs: [],
          completedCount: 0,
          failedCount: 0,
          lastHeartbeatAt: "2026-01-01T00:01:00.000Z",
          connectedAt: "2026-01-01T00:00:00.000Z",
          disconnectedAt: "2026-01-01T00:02:00.000Z",
          hostname: "reviewer-host-2",
          version: null,
        },
      ],
    };

    const populatedHost = mountSolid(() => (
      <TelemetryView
        telemetry={telemetry}
        fallbackItems={[item]}
        workerClients={populatedClients}
        projectKey="CORE"
        onSelectWorkItem={vi.fn()}
      />
    ));

    const popText = populatedHost.textContent ?? "";
    const popHtml = populatedHost.innerHTML;
    expect(popText).toContain("Builder One");
    expect(popText).toContain("Triage Worker");
    expect(popText).toContain("2 idle · 1 busy · 1 draining · 2 builder · 1 reviewer · 1 triage");
    expect(popText).toContain(
      "4 connected (2 idle · 1 busy · 1 draining) · 2 builder · 1 reviewer · 1 triage"
    );
    const triageRolePill = populatedHost.querySelector(
      '[data-worker-role="triage"]'
    ) as HTMLElement | null;
    expect(triageRolePill).not.toBeNull();
    expect(triageRolePill?.className).toContain("bg-status-done-bg");
    expect(triageRolePill?.className).toContain("text-status-done-fg");
    expect(triageRolePill?.className).not.toContain("bg-status-ready-bg");
    expect(triageRolePill?.className).not.toContain("text-status-ready-fg");
    expect(popText).toContain("all lanes");
    expect(popText).toContain("1 / 2");
    expect(popText).toContain("CORE-12");
    expect(popText).toContain("4 / 1");
    expect(popText).toContain("security");
    expect(popText).toContain("advisory");
    expect(popText).toContain("CORE-15 (security)");
    expect(popHtml).toContain('data-worker-status="busy"');
    expect(popHtml).toContain('data-worker-status="idle"');
    expect(popHtml).toContain('data-worker-status="draining"');
    expect(popHtml).not.toContain('data-worker-status="disconnected"');
    expect(popText).not.toContain("Offline Builder");
    expect(popText).not.toContain("Offline Triage");
    expect(popText).not.toContain("Offline Reviewer");
    expect(popHtml).toContain('aria-label="Filter worker clients by status"');
    expect(popHtml).toContain("Online worker clients (4)");
    const selectedTab = populatedHost.querySelector(
      '[role="tab"][aria-selected="true"]'
    ) as HTMLElement | null;
    expect(selectedTab?.textContent).toContain("Online");
    expect(selectedTab?.textContent).toContain("4");
    const offlineTab = Array.from(populatedHost.querySelectorAll('[role="tab"]')).find((el) =>
      (el.textContent ?? "").includes("Offline")
    );
    expect(offlineTab?.textContent).toContain("3");
    expect(popHtml).toContain('datetime="2026-01-01T00:05:00.000Z"');
    expect(popText).toContain("No events yet");
    expect(popHtml).toContain('aria-label="Inspect logs for Builder One"');

    clickDetailTab(populatedHost, "Offline");
    flush();
    expect(populatedHost.textContent).toContain("Offline Builder");
    expect(populatedHost.textContent).toContain("Offline Triage");
    expect(populatedHost.textContent).toContain("Offline Reviewer");
    expect(populatedHost.textContent).not.toContain("Builder One");
    expect(populatedHost.innerHTML).toContain('data-worker-status="disconnected"');
    expect(populatedHost.innerHTML).toContain("Offline worker clients (3)");
    expect(populatedHost.textContent).toContain(
      "4 connected (2 idle · 1 busy · 1 draining) · 2 builder · 1 reviewer · 1 triage"
    );

    clickDetailTab(populatedHost, "All");
    flush();
    const allNames = Array.from(populatedHost.querySelectorAll("tbody th")).map((el) =>
      (el.textContent ?? "").replace(/\s+/g, " ")
    );
    expect(allNames.some((name) => name.includes("Builder One"))).toBe(true);
    expect(allNames.some((name) => name.includes("Offline Builder"))).toBe(true);
    const builderIndex = allNames.findIndex((name) => name.includes("Builder One"));
    const offlineIndex = allNames.findIndex((name) => name.includes("Offline Builder"));
    expect(builderIndex).toBeGreaterThanOrEqual(0);
    expect(offlineIndex).toBeGreaterThan(builderIndex);
    expect(populatedHost.innerHTML).toContain("All worker clients (7)");
  });

  it("shows latest worker event and toggles selected worker logs filter", async () => {
    const project = makeProject();
    const item = makeWorkItem();
    const telemetry: ProjectTelemetry = {
      projectId: project.id,
      totalWorkItems: 1,
      countsByStatus: makeCountsByStatus({ ready: 1 }),
      totals: {
        attemptsUsed: 0,
        fixRoundsUsed: 0,
        turnsUsed: 1,
        costUsdUsed: 0.1,
        runCount: 0,
        inputTokens: 0,
        outputTokens: 0,
        cachedTokens: 0,
        unpricedRunCount: 0,
        costSources: { reported: 0, estimated: 0, unpriced: 0 },
      },
      activeLeases: 1,
      pendingApprovals: 0,
      openPullRequests: 0,
      actorRoleBreakdown: [],
      modelUsageBreakdown: [],
      modelsByWorkItemId: {},
      usageByWorkItemId: {},
      items: [item],
    };
    const clients: WorkerClientsResponse = {
      projectId: project.id,
      connectedCount: 1,
      idleCount: 0,
      busyCount: 1,
      drainingCount: 0,
      dispatchPaused: false,
      dispatchPausedAt: null,
      dispatchPausedBy: null,
      dispatchPausedReason: null,
      workers: [
        {
          clientId: "wc-1",
          projectId: project.id,
          clientName: "Builder Alpha",
          actorId: "builder-1",
          actorDisplayName: "Builder Agent 1",
          role: "builder",
          reviewFocus: null,
          isAdvisory: false,
          runtime: "claude",
          model: null,
          effort: null,
          lane: null,
          status: "busy",
          connected: true,
          maxConcurrency: 1,
          activeJobs: [],
          completedCount: 1,
          failedCount: 0,
          lastHeartbeatAt: "2026-01-01T00:05:00.000Z",
          connectedAt: "2026-01-01T00:00:00.000Z",
          disconnectedAt: null,
          hostname: "alpha.local",
          version: "1.0.0",
          lastEvent: "task_claimed",
          lastEventLevel: "warn",
          lastEventMessage: "Retrying claim on CORE-1",
          lastEventAt: "2026-01-01T00:04:30.000Z",
        },
      ],
    };

    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
      const payload: WorkerLogsResponse = {
        projectId: project.id,
        entries: [],
        latestId: 0,
        hasMore: false,
      };
      return new Response(JSON.stringify(payload), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    });

    const host = mountSolid(() => (
      <TelemetryView
        telemetry={telemetry}
        fallbackItems={[item]}
        workerClients={clients}
        projectKey="CORE"
        projectId={project.id}
        socketConnected={true}
        onSelectWorkItem={vi.fn()}
      />
    ));

    expect(fetchMock).not.toHaveBeenCalled();
    expect(host.textContent).not.toContain("Worker Activity & Logs");

    expect(host.textContent).toContain("task_claimed");
    expect(host.textContent).toContain("Retrying claim on CORE-1");
    expect(host.textContent).toContain("warn");

    const logsBtn = host.querySelector(
      'button[aria-label="Inspect logs for Builder Alpha"]'
    ) as HTMLButtonElement | null;
    expect(logsBtn).not.toBeNull();
    expect(logsBtn?.getAttribute("aria-pressed")).toBe("false");

    logsBtn?.click();
    flush();

    expect(logsBtn?.getAttribute("aria-pressed")).toBe("true");
    await vi.waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        expect.stringContaining("clientId=wc-1"),
        expect.anything()
      );
    });
    expect(document.body.textContent).toContain("Worker Logs — Builder Alpha");
    expect(document.body.textContent).toContain("alpha.local · v1.0.0 · Builder Agent 1");
    const stream = document.body.querySelector("[data-stream-state]");
    expect(stream?.getAttribute("data-stream-state")).toBe("live");
    expect(stream?.textContent).toContain("Live");

    const closeBtn = findButtonByText(document.body, "Close");
    expect(closeBtn).toBeDefined();
    closeBtn?.click();
    flush();
    expect(logsBtn?.getAttribute("aria-pressed")).toBe("false");
    expect(document.body.querySelector('[role="dialog"]')?.hasAttribute("data-closed")).toBe(true);
    expect(document.body.querySelector('[aria-label="Worker logs and events output"]')).toBeNull();
  });

  it("displays sub-cent spend and formatted tokens globally, per role, and per item", () => {
    const project = makeProject();
    const item = makeWorkItem({
      id: "wi-spend",
      itemKey: "CORE-9",
      turnsUsed: 12,
      costUsdUsed: 0.0042,
    });
    const telemetry: ProjectTelemetry = {
      projectId: project.id,
      totalWorkItems: 1,
      countsByStatus: makeCountsByStatus({ in_progress: 1 }),
      activeLeases: 1,
      pendingApprovals: 0,
      openPullRequests: 0,
      totals: {
        attemptsUsed: 1,
        fixRoundsUsed: 0,
        turnsUsed: 12,
        costUsdUsed: 0.0042,
        runCount: 2,
        inputTokens: 12500,
        outputTokens: 950,
        cachedTokens: 1500000,
        unpricedRunCount: 0,
        costSources: { reported: 2, estimated: 0, unpriced: 0 },
      },
      actorRoleBreakdown: [
        {
          role: "builder_agent",
          actorCount: 1,
          activeLeases: 1,
          checkpointsCount: 2,
          turnsUsed: 12,
          costUsdUsed: 0.0042,
          reviewFindingsCount: 0,
          approvalsDecidedCount: 0,
          runCount: 2,
          inputTokens: 12500,
          outputTokens: 950,
          cachedTokens: 1500000,
          unpricedRunCount: 0,
          costSources: { reported: 2, estimated: 0, unpriced: 0 },
        },
      ],
      modelUsageBreakdown: [],
      modelsByWorkItemId: {},
      usageByWorkItemId: {
        "wi-spend": {
          runCount: 2,
          turnsUsed: 12,
          inputTokens: 12500,
          outputTokens: 950,
          cachedTokens: 1500000,
          costUsdUsed: 0.0042,
          unpricedRunCount: 0,
          costSources: { reported: 2, estimated: 0, unpriced: 0 },
        },
      },
      items: [item],
    };

    const host = mountSolid(() => (
      <TelemetryView
        telemetry={telemetry}
        fallbackItems={[item]}
        projectKey="CORE"
        onSelectWorkItem={vi.fn()}
      />
    ));

    const text = host.textContent ?? "";
    expect(text).toContain("$0.0042");
    expect(text).toContain("12.5k in · 950 out · 1.5M cached");
    expect(text).toContain("12.5k / 950 / 1.5M");
    expect(host.querySelector('[title*="12,500 in"]')).not.toBeNull();
    expect(host.querySelector('[data-cost-source="unpriced"]')).toBeNull();
  });

  it("displays explicit Unpriced badges instead of $0.00 when all runs are unpriced", () => {
    const project = makeProject();
    const item = makeWorkItem({
      id: "wi-unpriced",
      itemKey: "CORE-10",
      turnsUsed: 4,
      costUsdUsed: 0,
    });
    const telemetry: ProjectTelemetry = {
      projectId: project.id,
      totalWorkItems: 1,
      countsByStatus: makeCountsByStatus({ in_review: 1 }),
      activeLeases: 0,
      pendingApprovals: 0,
      openPullRequests: 1,
      totals: {
        attemptsUsed: 1,
        fixRoundsUsed: 0,
        turnsUsed: 4,
        costUsdUsed: 0,
        runCount: 2,
        inputTokens: 4200,
        outputTokens: 800,
        cachedTokens: 0,
        unpricedRunCount: 2,
        costSources: { reported: 0, estimated: 0, unpriced: 2 },
      },
      actorRoleBreakdown: [
        {
          role: "reviewer_agent",
          actorCount: 1,
          activeLeases: 0,
          checkpointsCount: 0,
          turnsUsed: 4,
          costUsdUsed: 0,
          reviewFindingsCount: 1,
          approvalsDecidedCount: 0,
          runCount: 2,
          inputTokens: 4200,
          outputTokens: 800,
          cachedTokens: 0,
          unpricedRunCount: 2,
          costSources: { reported: 0, estimated: 0, unpriced: 2 },
        },
      ],
      modelUsageBreakdown: [],
      modelsByWorkItemId: {},
      usageByWorkItemId: {
        "wi-unpriced": {
          runCount: 2,
          turnsUsed: 4,
          inputTokens: 4200,
          outputTokens: 800,
          cachedTokens: 0,
          costUsdUsed: 0,
          unpricedRunCount: 2,
          costSources: { reported: 0, estimated: 0, unpriced: 2 },
        },
      },
      items: [item],
    };

    const host = mountSolid(() => (
      <TelemetryView
        telemetry={telemetry}
        fallbackItems={[item]}
        projectKey="CORE"
        onSelectWorkItem={vi.fn()}
      />
    ));

    const text = host.textContent ?? "";
    expect(text).toContain("Unpriced");
    expect(text).toContain("2 unpriced run(s)");
    expect(text).not.toContain("$0.00");
    expect(host.querySelectorAll('[data-cost-source="unpriced"]').length).toBeGreaterThanOrEqual(3);
  });

  it("displays mixed priced spend with +N unpriced badge", () => {
    const project = makeProject();
    const item = makeWorkItem({
      id: "wi-mixed",
      itemKey: "CORE-11",
      turnsUsed: 18,
      costUsdUsed: 1.25,
    });
    const telemetry: ProjectTelemetry = {
      projectId: project.id,
      totalWorkItems: 1,
      countsByStatus: makeCountsByStatus({ done: 1 }),
      activeLeases: 0,
      pendingApprovals: 0,
      openPullRequests: 0,
      totals: {
        attemptsUsed: 2,
        fixRoundsUsed: 1,
        turnsUsed: 18,
        costUsdUsed: 1.25,
        runCount: 4,
        inputTokens: 8400,
        outputTokens: 1200,
        cachedTokens: 3000,
        unpricedRunCount: 2,
        costSources: { reported: 2, estimated: 0, unpriced: 2 },
      },
      actorRoleBreakdown: [
        {
          role: "builder_agent",
          actorCount: 1,
          activeLeases: 0,
          checkpointsCount: 2,
          turnsUsed: 18,
          costUsdUsed: 1.25,
          reviewFindingsCount: 0,
          approvalsDecidedCount: 0,
          runCount: 4,
          inputTokens: 8400,
          outputTokens: 1200,
          cachedTokens: 3000,
          unpricedRunCount: 2,
          costSources: { reported: 2, estimated: 0, unpriced: 2 },
        },
      ],
      modelUsageBreakdown: [],
      modelsByWorkItemId: {},
      usageByWorkItemId: {
        "wi-mixed": {
          runCount: 4,
          turnsUsed: 18,
          inputTokens: 8400,
          outputTokens: 1200,
          cachedTokens: 3000,
          costUsdUsed: 1.25,
          unpricedRunCount: 2,
          costSources: { reported: 2, estimated: 0, unpriced: 2 },
        },
      },
      items: [item],
    };

    const host = mountSolid(() => (
      <TelemetryView
        telemetry={telemetry}
        fallbackItems={[item]}
        projectKey="CORE"
        onSelectWorkItem={vi.fn()}
      />
    ));

    const text = host.textContent ?? "";
    expect(text).toContain("$1.25");
    expect(text).toContain("+2 unpriced");
    expect(text).toContain("8.4k in · 1.2k out · 3k cached");
    expect(host.querySelectorAll('[data-cost-source="unpriced"]').length).toBe(3);
  });

  it("shows Pause Workers controls only for writers when dispatch is active", () => {
    const project = makeProject();
    const item = makeWorkItem();
    const telemetry: ProjectTelemetry = {
      projectId: project.id,
      totalWorkItems: 1,
      countsByStatus: makeCountsByStatus({ ready: 1 }),
      totals: {
        attemptsUsed: 0,
        fixRoundsUsed: 0,
        turnsUsed: 0,
        costUsdUsed: 0,
        runCount: 0,
        inputTokens: 0,
        outputTokens: 0,
        cachedTokens: 0,
        unpricedRunCount: 0,
        costSources: { reported: 0, estimated: 0, unpriced: 0 },
      },
      activeLeases: 0,
      pendingApprovals: 0,
      openPullRequests: 0,
      actorRoleBreakdown: [],
      modelUsageBreakdown: [],
      modelsByWorkItemId: {},
      usageByWorkItemId: {},
      items: [item],
    };
    const activeWorkers: WorkerClientsResponse = {
      projectId: project.id,
      connectedCount: 1,
      idleCount: 1,
      busyCount: 0,
      drainingCount: 0,
      dispatchPaused: false,
      dispatchPausedAt: null,
      dispatchPausedBy: null,
      dispatchPausedReason: null,
      workers: [],
    };

    const writerHost = mountSolid(() => (
      <TelemetryView
        telemetry={telemetry}
        fallbackItems={[item]}
        workerClients={activeWorkers}
        projectId={project.id}
        projectKey={project.key}
        canWriteProjects={true}
        onSelectWorkItem={vi.fn()}
      />
    ));
    expect(writerHost.querySelector('button[data-action="pause-workers"]')).not.toBeNull();
    expect(writerHost.querySelector('input[aria-label="Pause reason (optional)"]')).not.toBeNull();
    expect(writerHost.querySelector('[data-dispatch-paused-banner="true"]')).toBeNull();
    expect(writerHost.querySelector('[data-dispatch-paused="true"]')).toBeNull();

    const viewerHost = mountSolid(() => (
      <TelemetryView
        telemetry={telemetry}
        fallbackItems={[item]}
        workerClients={activeWorkers}
        projectId={project.id}
        projectKey={project.key}
        canWriteProjects={false}
        onSelectWorkItem={vi.fn()}
      />
    ));
    expect(viewerHost.querySelector('button[data-action="pause-workers"]')).toBeNull();
    expect(viewerHost.querySelector('button[data-action="resume-workers"]')).toBeNull();
    expect(viewerHost.querySelector('input[aria-label="Pause reason (optional)"]')).toBeNull();
  });

  it("renders Dispatch Paused banner, drain status, metadata, and KPI pill for writers and read-only viewers", () => {
    const project = makeProject();
    const item = makeWorkItem();
    const telemetry: ProjectTelemetry = {
      projectId: project.id,
      totalWorkItems: 1,
      countsByStatus: makeCountsByStatus({ in_progress: 1 }),
      totals: {
        attemptsUsed: 0,
        fixRoundsUsed: 0,
        turnsUsed: 0,
        costUsdUsed: 0,
        runCount: 0,
        inputTokens: 0,
        outputTokens: 0,
        cachedTokens: 0,
        unpricedRunCount: 0,
        costSources: { reported: 0, estimated: 0, unpriced: 0 },
      },
      activeLeases: 1,
      pendingApprovals: 0,
      openPullRequests: 0,
      actorRoleBreakdown: [],
      modelUsageBreakdown: [],
      modelsByWorkItemId: {},
      usageByWorkItemId: {},
      items: [item],
    };
    const pausedAt = "2026-04-01T12:34:00.000Z";
    const pausedWorkers: WorkerClientsResponse = {
      projectId: project.id,
      connectedCount: 2,
      idleCount: 0,
      busyCount: 2,
      drainingCount: 0,
      dispatchPaused: true,
      dispatchPausedAt: pausedAt,
      dispatchPausedBy: "human-ops",
      dispatchPausedReason: "Upgrading worker daemon",
      workers: [],
    };

    const writerHost = mountSolid(() => (
      <TelemetryView
        telemetry={telemetry}
        fallbackItems={[item]}
        workerClients={pausedWorkers}
        projectId={project.id}
        projectKey={project.key}
        canWriteProjects={true}
        onSelectWorkItem={vi.fn()}
      />
    ));

    const banner = writerHost.querySelector('[data-dispatch-paused-banner="true"]');
    expect(banner).not.toBeNull();
    expect(banner?.getAttribute("role")).toBe("status");
    const bannerText = banner?.textContent ?? "";
    expect(bannerText).toContain("Dispatch Paused");
    expect(bannerText).toContain("Paused by human-ops");
    expect(bannerText).toContain("Upgrading worker daemon");
    expect(bannerText).toContain("Draining: 2 busy jobs in flight");
    expect(banner?.querySelector("time")?.getAttribute("datetime")).toBe(pausedAt);
    expect(writerHost.querySelector('[data-dispatch-paused="true"]')?.textContent).toContain(
      "Paused"
    );
    expect(writerHost.querySelector('button[data-action="resume-workers"]')).not.toBeNull();
    expect(writerHost.querySelector('button[data-action="pause-workers"]')).toBeNull();

    const viewerHost = mountSolid(() => (
      <TelemetryView
        telemetry={telemetry}
        fallbackItems={[item]}
        workerClients={{ ...pausedWorkers, busyCount: 0 }}
        projectId={project.id}
        projectKey={project.key}
        canWriteProjects={false}
        onSelectWorkItem={vi.fn()}
      />
    ));

    const viewerBanner = viewerHost.querySelector('[data-dispatch-paused-banner="true"]');
    expect(viewerBanner).not.toBeNull();
    expect(viewerBanner?.textContent).toContain("0 busy — safe to upgrade");
    expect(viewerHost.querySelector('[data-dispatch-paused="true"]')?.textContent).toContain(
      "Paused"
    );
    expect(viewerHost.querySelector('button[data-action="resume-workers"]')).toBeNull();
    expect(viewerHost.querySelector('button[data-action="pause-workers"]')).toBeNull();
  });

  it("calls pause and resume worker endpoints and notifies onMutated", async () => {
    const project = makeProject();
    const item = makeWorkItem();
    const telemetry: ProjectTelemetry = {
      projectId: project.id,
      totalWorkItems: 1,
      countsByStatus: makeCountsByStatus({ ready: 1 }),
      totals: {
        attemptsUsed: 0,
        fixRoundsUsed: 0,
        turnsUsed: 0,
        costUsdUsed: 0,
        runCount: 0,
        inputTokens: 0,
        outputTokens: 0,
        cachedTokens: 0,
        unpricedRunCount: 0,
        costSources: { reported: 0, estimated: 0, unpriced: 0 },
      },
      activeLeases: 0,
      pendingApprovals: 0,
      openPullRequests: 0,
      actorRoleBreakdown: [],
      modelUsageBreakdown: [],
      modelsByWorkItemId: {},
      usageByWorkItemId: {},
      items: [item],
    };
    const activeWorkers: WorkerClientsResponse = {
      projectId: project.id,
      connectedCount: 1,
      idleCount: 1,
      busyCount: 0,
      drainingCount: 0,
      dispatchPaused: false,
      dispatchPausedAt: null,
      dispatchPausedBy: null,
      dispatchPausedReason: null,
      workers: [],
    };
    const pausedWorkers: WorkerClientsResponse = {
      ...activeWorkers,
      dispatchPaused: true,
      dispatchPausedAt: "2026-04-01T12:34:00.000Z",
      dispatchPausedBy: "human-ops",
      dispatchPausedReason: "Deploying hotfix",
    };

    const fetchMock = vi.fn().mockImplementation((input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/workers/pause")) {
        return Promise.resolve(
          new Response(JSON.stringify(pausedWorkers), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          })
        );
      }
      if (url.endsWith("/workers/resume")) {
        return Promise.resolve(
          new Response(JSON.stringify(activeWorkers), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          })
        );
      }
      return Promise.resolve(
        new Response(JSON.stringify({ entries: [], hasMore: false }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        })
      );
    });
    vi.stubGlobal("fetch", fetchMock);

    const onMutated = vi.fn();
    const [workersState, setWorkersState] = createSignal<WorkerClientsResponse>(activeWorkers);
    const host = mountSolid(() => (
      <TelemetryView
        telemetry={telemetry}
        fallbackItems={[item]}
        workerClients={workersState()}
        projectId={project.id}
        projectKey={project.key}
        canWriteProjects={true}
        onMutated={onMutated}
        onSelectWorkItem={vi.fn()}
      />
    ));

    const reasonInput = host.querySelector(
      'input[aria-label="Pause reason (optional)"]'
    ) as HTMLInputElement;
    reasonInput.value = "  Deploying hotfix  ";
    reasonInput.dispatchEvent(new Event("input", { bubbles: true }));
    flush();

    const pauseBtn = host.querySelector('button[data-action="pause-workers"]') as HTMLButtonElement;
    pauseBtn.click();
    await vi.waitFor(() => {
      expect(onMutated).toHaveBeenCalledWith("Worker dispatch paused.");
    });

    const pauseCall = fetchMock.mock.calls.find(([url]) => String(url).endsWith("/workers/pause"));
    expect(pauseCall).toBeDefined();
    expect(String(pauseCall?.[0])).toBe(`/api/v1/projects/${project.id}/workers/pause`);
    expect(pauseCall?.[1]?.method).toBe("POST");
    expect(JSON.parse(String(pauseCall?.[1]?.body))).toEqual({ reason: "Deploying hotfix" });
    expect(reasonInput.value).toBe("");

    setWorkersState(pausedWorkers);
    flush();

    const resumeBtn = host.querySelector(
      'button[data-action="resume-workers"]'
    ) as HTMLButtonElement;
    expect(resumeBtn).not.toBeNull();
    resumeBtn.click();
    await vi.waitFor(() => {
      expect(onMutated).toHaveBeenCalledWith("Worker dispatch resumed.");
    });

    const resumeCall = fetchMock.mock.calls.find(([url]) =>
      String(url).endsWith("/workers/resume")
    );
    expect(resumeCall).toBeDefined();
    expect(String(resumeCall?.[0])).toBe(`/api/v1/projects/${project.id}/workers/resume`);
    expect(resumeCall?.[1]?.method).toBe("POST");
  });

  it("shows Stop button only for connected workers when canWriteProjects is true", () => {
    const project = makeProject();
    const item = makeWorkItem({ id: "wi-10", itemKey: "CORE-10" });
    const telemetry: ProjectTelemetry = {
      projectId: project.id,
      totalWorkItems: 1,
      countsByStatus: makeCountsByStatus({ in_progress: 1 }),
      totals: {
        attemptsUsed: 0,
        fixRoundsUsed: 0,
        turnsUsed: 0,
        costUsdUsed: 0,
        runCount: 0,
        inputTokens: 0,
        outputTokens: 0,
        cachedTokens: 0,
        unpricedRunCount: 0,
        costSources: { reported: 0, estimated: 0, unpriced: 0 },
      },
      activeLeases: 1,
      pendingApprovals: 0,
      openPullRequests: 0,
      actorRoleBreakdown: [],
      modelUsageBreakdown: [],
      modelsByWorkItemId: {},
      usageByWorkItemId: {},
      items: [item],
    };
    const workers: WorkerClientsResponse = {
      projectId: project.id,
      connectedCount: 1,
      idleCount: 0,
      busyCount: 1,
      drainingCount: 0,
      dispatchPaused: false,
      dispatchPausedAt: null,
      dispatchPausedBy: null,
      dispatchPausedReason: null,
      workers: [
        {
          clientId: "wc-on",
          projectId: project.id,
          clientName: "Builder Alpha",
          actorId: "builder-alpha",
          actorDisplayName: "Builder Alpha",
          role: "builder",
          reviewFocus: null,
          isAdvisory: false,
          runtime: "codex",
          model: null,
          effort: null,
          lane: null,
          status: "busy",
          connected: true,
          maxConcurrency: 1,
          activeJobs: [
            {
              runId: "run-10",
              workItemId: "wi-10",
              itemKey: "CORE-10",
              startedAt: "2026-04-01T12:00:00.000Z",
              fencingToken: 1,
              pid: 4242,
              branch: "feat/core-10",
            },
          ],
          completedCount: 1,
          failedCount: 0,
          lastHeartbeatAt: "2026-04-01T12:01:00.000Z",
          connectedAt: "2026-04-01T11:50:00.000Z",
          disconnectedAt: null,
          hostname: "alpha.local",
          version: "2.0.0",
        },
        {
          clientId: "wc-off",
          projectId: project.id,
          clientName: "Builder Ghost",
          actorId: "builder-ghost",
          actorDisplayName: "Builder Ghost",
          role: "builder",
          reviewFocus: null,
          isAdvisory: false,
          runtime: "claude",
          model: null,
          effort: null,
          lane: null,
          status: "disconnected",
          connected: false,
          maxConcurrency: 1,
          activeJobs: [
            {
              runId: "run-off",
              workItemId: "wi-10",
              itemKey: "CORE-10",
              startedAt: "2026-04-01T11:00:00.000Z",
              fencingToken: 1,
              pid: 9999,
              branch: "feat/core-10",
            },
          ],
          completedCount: 0,
          failedCount: 1,
          lastHeartbeatAt: "2026-04-01T11:01:00.000Z",
          connectedAt: "2026-04-01T10:50:00.000Z",
          disconnectedAt: "2026-04-01T11:02:00.000Z",
          hostname: "ghost.local",
          version: "2.0.0",
        },
      ],
    };

    const writerHost = mountSolid(() => (
      <TelemetryView
        telemetry={telemetry}
        fallbackItems={[item]}
        workerClients={workers}
        projectId={project.id}
        projectKey={project.key}
        canWriteProjects={true}
        onSelectWorkItem={vi.fn()}
      />
    ));
    const onlineStopBtns = writerHost.querySelectorAll('button[data-action="stop-worker-job"]');
    expect(onlineStopBtns.length).toBe(1);
    expect(onlineStopBtns[0]?.getAttribute("aria-label")).toBe("Stop CORE-10 on Builder Alpha");

    const allTab = Array.from(writerHost.querySelectorAll('button[role="tab"]')).find((tab) =>
      (tab.textContent ?? "").includes("All")
    ) as HTMLButtonElement | undefined;
    expect(allTab).toBeDefined();
    allTab?.click();
    flush();

    const allStopBtns = writerHost.querySelectorAll('button[data-action="stop-worker-job"]');
    expect(allStopBtns.length).toBe(1);
    expect(allStopBtns[0]?.getAttribute("aria-label")).toBe("Stop CORE-10 on Builder Alpha");

    const viewerHost = mountSolid(() => (
      <TelemetryView
        telemetry={telemetry}
        fallbackItems={[item]}
        workerClients={workers}
        projectId={project.id}
        projectKey={project.key}
        canWriteProjects={false}
        onSelectWorkItem={vi.fn()}
      />
    ));
    expect(viewerHost.querySelector('button[data-action="stop-worker-job"]')).toBeNull();
  });

  it("opens force-stop confirmation dialog, cancels without fetching, and confirms with reason and pending state", async () => {
    const project = makeProject();
    const item = makeWorkItem({ id: "wi-11", itemKey: "CORE-11" });
    const telemetry: ProjectTelemetry = {
      projectId: project.id,
      totalWorkItems: 1,
      countsByStatus: makeCountsByStatus({ in_progress: 1 }),
      totals: {
        attemptsUsed: 0,
        fixRoundsUsed: 0,
        turnsUsed: 0,
        costUsdUsed: 0,
        runCount: 0,
        inputTokens: 0,
        outputTokens: 0,
        cachedTokens: 0,
        unpricedRunCount: 0,
        costSources: { reported: 0, estimated: 0, unpriced: 0 },
      },
      activeLeases: 1,
      pendingApprovals: 0,
      openPullRequests: 0,
      actorRoleBreakdown: [],
      modelUsageBreakdown: [],
      modelsByWorkItemId: {},
      usageByWorkItemId: {},
      items: [item],
    };
    const workers: WorkerClientsResponse = {
      projectId: project.id,
      connectedCount: 1,
      idleCount: 0,
      busyCount: 1,
      drainingCount: 0,
      dispatchPaused: false,
      dispatchPausedAt: null,
      dispatchPausedBy: null,
      dispatchPausedReason: null,
      workers: [
        {
          clientId: "wc-stop",
          projectId: project.id,
          clientName: "Builder Omega",
          actorId: "builder-omega",
          actorDisplayName: "Builder Omega",
          role: "builder",
          reviewFocus: null,
          isAdvisory: false,
          runtime: "claude",
          model: null,
          effort: null,
          lane: null,
          status: "busy",
          connected: true,
          maxConcurrency: 1,
          activeJobs: [
            {
              runId: "run-11",
              workItemId: "wi-11",
              itemKey: "CORE-11",
              startedAt: "2026-04-01T12:00:00.000Z",
              fencingToken: 2,
              pid: 5150,
              branch: "feat/core-11",
            },
          ],
          completedCount: 0,
          failedCount: 0,
          lastHeartbeatAt: "2026-04-01T12:01:00.000Z",
          connectedAt: "2026-04-01T11:55:00.000Z",
          disconnectedAt: null,
          hostname: "omega.local",
          version: "2.0.0",
        },
      ],
    };

    let resolveStop!: (response: Response) => void;
    const fetchMock = vi.fn().mockImplementation(
      () =>
        new Promise<Response>((resolve) => {
          resolveStop = resolve;
        })
    );
    vi.stubGlobal("fetch", fetchMock);

    const onMutated = vi.fn();
    const host = mountSolid(() => (
      <TelemetryView
        telemetry={telemetry}
        fallbackItems={[item]}
        workerClients={workers}
        projectId={project.id}
        projectKey={project.key}
        canWriteProjects={true}
        onMutated={onMutated}
        onSelectWorkItem={vi.fn()}
      />
    ));

    const stopBtn = host.querySelector(
      'button[data-action="stop-worker-job"]'
    ) as HTMLButtonElement;
    stopBtn.click();
    flush();

    const getOpenDialog = () =>
      Array.from(document.body.querySelectorAll('[role="dialog"]')).find(
        (el) => !el.hasAttribute("data-closed")
      ) as HTMLElement | undefined;

    let dialog = getOpenDialog();
    expect(dialog).toBeDefined();
    expect(dialog?.textContent).toContain("Force stop CORE-11?");
    expect(dialog?.textContent).toContain("Builder Omega");

    const cancelBtn = Array.from(dialog?.querySelectorAll("button") ?? []).find(
      (btn) => (btn.textContent ?? "").trim() === "Cancel"
    );
    expect(cancelBtn).toBeDefined();
    cancelBtn?.click();
    flush();

    expect(getOpenDialog()).toBeUndefined();
    expect(fetchMock).not.toHaveBeenCalled();

    stopBtn.click();
    flush();
    dialog = getOpenDialog();
    expect(dialog).toBeDefined();

    const reasonInput = dialog?.querySelector(
      'input[aria-label="Stop reason (optional)"]'
    ) as HTMLInputElement;
    reasonInput.value = "  Stuck in loop  ";
    reasonInput.dispatchEvent(new Event("input", { bubbles: true }));
    flush();

    const confirmBtn = dialog?.querySelector(
      'button[data-action="confirm-stop-worker-job"]'
    ) as HTMLButtonElement;
    confirmBtn.click();
    flush();

    expect(confirmBtn.textContent).toContain("Stopping…");
    expect(confirmBtn.disabled).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(String(fetchMock.mock.calls[0]?.[0])).toBe(
      `/api/v1/projects/${project.id}/worker-jobs/stop`
    );
    expect(fetchMock.mock.calls[0]?.[1]?.method).toBe("POST");
    expect(JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body))).toEqual({
      clientId: "wc-stop",
      runId: "run-11",
      reason: "Stuck in loop",
    });

    resolveStop(
      new Response(
        JSON.stringify({
          requested: true,
          clientId: "wc-stop",
          runId: "run-11",
          workItemId: "wi-11",
          itemKey: "CORE-11",
          role: "builder",
          previousStatus: "in_progress",
          nextStatus: "ready",
          releasedReviewLeaseId: null,
          reason: "Stuck in loop",
          requestedBy: "human-ops",
          timestamp: "2026-04-01T12:02:00.000Z",
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      )
    );

    await vi.waitFor(() => {
      expect(onMutated).toHaveBeenCalledWith("Stop requested for CORE-11 on Builder Omega.");
    });
    flush();
    expect(getOpenDialog()).toBeUndefined();
  });

  it("displays an error alert inside the force-stop dialog when the request rejects", async () => {
    const project = makeProject();
    const item = makeWorkItem({ id: "wi-12", itemKey: "CORE-12" });
    const telemetry: ProjectTelemetry = {
      projectId: project.id,
      totalWorkItems: 1,
      countsByStatus: makeCountsByStatus({ in_progress: 1 }),
      totals: {
        attemptsUsed: 0,
        fixRoundsUsed: 0,
        turnsUsed: 0,
        costUsdUsed: 0,
        runCount: 0,
        inputTokens: 0,
        outputTokens: 0,
        cachedTokens: 0,
        unpricedRunCount: 0,
        costSources: { reported: 0, estimated: 0, unpriced: 0 },
      },
      activeLeases: 1,
      pendingApprovals: 0,
      openPullRequests: 0,
      actorRoleBreakdown: [],
      modelUsageBreakdown: [],
      modelsByWorkItemId: {},
      usageByWorkItemId: {},
      items: [item],
    };
    const workers: WorkerClientsResponse = {
      projectId: project.id,
      connectedCount: 1,
      idleCount: 0,
      busyCount: 1,
      drainingCount: 0,
      dispatchPaused: false,
      dispatchPausedAt: null,
      dispatchPausedBy: null,
      dispatchPausedReason: null,
      workers: [
        {
          clientId: "wc-err",
          projectId: project.id,
          clientName: "Builder Delta",
          actorId: "builder-delta",
          actorDisplayName: "Builder Delta",
          role: "builder",
          reviewFocus: null,
          isAdvisory: false,
          runtime: "codex",
          model: null,
          effort: null,
          lane: null,
          status: "busy",
          connected: true,
          maxConcurrency: 1,
          activeJobs: [
            {
              runId: "run-12",
              workItemId: "wi-12",
              itemKey: "CORE-12",
              startedAt: "2026-04-01T12:00:00.000Z",
              fencingToken: 3,
              pid: 6161,
              branch: "feat/core-12",
            },
          ],
          completedCount: 0,
          failedCount: 0,
          lastHeartbeatAt: "2026-04-01T12:01:00.000Z",
          connectedAt: "2026-04-01T11:55:00.000Z",
          disconnectedAt: null,
          hostname: "delta.local",
          version: "2.0.0",
        },
      ],
    };

    const fetchMock = vi.fn().mockRejectedValue(new Error("Worker disconnected before stop"));
    vi.stubGlobal("fetch", fetchMock);

    const onMutated = vi.fn();
    const host = mountSolid(() => (
      <TelemetryView
        telemetry={telemetry}
        fallbackItems={[item]}
        workerClients={workers}
        projectId={project.id}
        projectKey={project.key}
        canWriteProjects={true}
        onMutated={onMutated}
        onSelectWorkItem={vi.fn()}
      />
    ));

    (host.querySelector('button[data-action="stop-worker-job"]') as HTMLButtonElement).click();
    flush();

    const getOpenDialog = () =>
      Array.from(document.body.querySelectorAll('[role="dialog"]')).find(
        (el) => !el.hasAttribute("data-closed")
      ) as HTMLElement | undefined;

    const confirmBtn = getOpenDialog()?.querySelector(
      'button[data-action="confirm-stop-worker-job"]'
    ) as HTMLButtonElement;
    confirmBtn.click();

    await vi.waitFor(() => {
      const alert = getOpenDialog()?.querySelector('[role="alert"]');
      expect(alert?.textContent).toContain("Worker disconnected before stop");
    });

    expect(getOpenDialog()).toBeDefined();
    expect(onMutated).not.toHaveBeenCalled();
  });

  it("filters online and offline empty states and resets the online tab when the project changes", () => {
    const project = makeProject();
    const otherProject = makeProject({ id: "proj-other", key: "OTHER" });
    const item = makeWorkItem();
    const telemetry: ProjectTelemetry = {
      projectId: project.id,
      totalWorkItems: 0,
      countsByStatus: makeCountsByStatus(),
      totals: {
        attemptsUsed: 0,
        fixRoundsUsed: 0,
        turnsUsed: 0,
        costUsdUsed: 0,
        runCount: 0,
        inputTokens: 0,
        outputTokens: 0,
        cachedTokens: 0,
        unpricedRunCount: 0,
        costSources: { reported: 0, estimated: 0, unpriced: 0 },
      },
      activeLeases: 0,
      pendingApprovals: 0,
      openPullRequests: 0,
      actorRoleBreakdown: [],
      modelUsageBreakdown: [],
      modelsByWorkItemId: {},
      usageByWorkItemId: {},
      items: [item],
    };
    const offlineOnly: WorkerClientsResponse = {
      projectId: project.id,
      connectedCount: 0,
      idleCount: 0,
      busyCount: 0,
      drainingCount: 0,
      dispatchPaused: false,
      dispatchPausedAt: null,
      dispatchPausedBy: null,
      dispatchPausedReason: null,
      workers: [
        {
          clientId: "wc-off",
          projectId: project.id,
          clientName: "Offline Builder",
          actorId: "builder-off",
          actorDisplayName: "Builder Offline",
          role: "builder",
          reviewFocus: null,
          isAdvisory: false,
          runtime: "claude",
          model: null,
          effort: null,
          lane: null,
          status: "disconnected",
          connected: false,
          maxConcurrency: 1,
          activeJobs: [],
          completedCount: 0,
          failedCount: 1,
          lastHeartbeatAt: "2026-01-01T00:01:00.000Z",
          connectedAt: "2026-01-01T00:00:00.000Z",
          disconnectedAt: "2026-01-01T00:02:00.000Z",
          hostname: "offline.local",
          version: null,
        },
      ],
    };
    const onlineOnly: WorkerClientsResponse = {
      projectId: otherProject.id,
      connectedCount: 1,
      idleCount: 1,
      busyCount: 0,
      drainingCount: 0,
      dispatchPaused: false,
      dispatchPausedAt: null,
      dispatchPausedBy: null,
      dispatchPausedReason: null,
      workers: [
        {
          clientId: "wc-on",
          projectId: otherProject.id,
          clientName: "Online Builder",
          actorId: "builder-on",
          actorDisplayName: "Builder Online",
          role: "builder",
          reviewFocus: null,
          isAdvisory: false,
          runtime: "codex",
          model: null,
          effort: null,
          lane: null,
          status: "idle",
          connected: true,
          maxConcurrency: 1,
          activeJobs: [],
          completedCount: 2,
          failedCount: 0,
          lastHeartbeatAt: "2026-01-01T00:05:00.000Z",
          connectedAt: "2026-01-01T00:00:00.000Z",
          disconnectedAt: null,
          hostname: "online.local",
          version: "2.0.0",
        },
      ],
    };

    const [projectId, setProjectId] = createSignal(project.id);
    const [clients, setClients] = createSignal(offlineOnly);
    const host = mountSolid(() => (
      <TelemetryView
        telemetry={telemetry}
        fallbackItems={[item]}
        workerClients={clients()}
        projectId={projectId()}
        projectKey="CORE"
        onSelectWorkItem={vi.fn()}
      />
    ));

    expect(host.textContent).toContain("No active workers are currently connected.");
    expect(host.textContent).not.toContain("npm run builder");
    const viewOffline = host.querySelector(
      'button[data-action="view-offline-workers"]'
    ) as HTMLButtonElement | null;
    expect(viewOffline?.textContent).toContain("View offline workers (1)");
    viewOffline?.click();
    flush();
    expect(host.textContent).toContain("Offline Builder");
    const selectedOffline = host.querySelector('[role="tab"][aria-selected="true"]');
    expect(selectedOffline?.textContent).toContain("Offline");

    const logsBtn = host.querySelector(
      'button[aria-label="Inspect logs for Offline Builder"]'
    ) as HTMLButtonElement | null;
    logsBtn?.click();
    flush();
    expect(logsBtn?.getAttribute("aria-pressed")).toBe("true");

    setProjectId(otherProject.id);
    setClients(onlineOnly);
    flush();

    const selectedOnline = host.querySelector('[role="tab"][aria-selected="true"]');
    expect(selectedOnline?.textContent).toContain("Online");
    expect(host.textContent).toContain("Online Builder");
    expect(host.textContent).not.toContain("Offline Builder");
    expect(document.body.textContent).not.toContain("Worker Logs —");
    expect(
      host
        .querySelector('button[aria-label="Inspect logs for Online Builder"]')
        ?.getAttribute("aria-pressed")
    ).toBe("false");

    clickDetailTab(host, "Offline");
    flush();
    expect(host.textContent).toContain("No offline workers recorded.");
    expect(host.textContent).not.toContain("npm run builder");
    expect(host.textContent).not.toContain("Online Builder");
  });

  it("opens worker logs in a drawer, switches workers, and closes before selecting a work item", async () => {
    const project = makeProject();
    const item = makeWorkItem();
    const telemetry: ProjectTelemetry = {
      projectId: project.id,
      totalWorkItems: 1,
      countsByStatus: makeCountsByStatus({ ready: 1 }),
      totals: {
        attemptsUsed: 0,
        fixRoundsUsed: 0,
        turnsUsed: 1,
        costUsdUsed: 0,
        runCount: 0,
        inputTokens: 0,
        outputTokens: 0,
        cachedTokens: 0,
        unpricedRunCount: 0,
        costSources: { reported: 0, estimated: 0, unpriced: 0 },
      },
      activeLeases: 0,
      pendingApprovals: 0,
      openPullRequests: 0,
      actorRoleBreakdown: [],
      modelUsageBreakdown: [],
      modelsByWorkItemId: {},
      usageByWorkItemId: {},
      items: [item],
    };
    const clients: WorkerClientsResponse = {
      projectId: project.id,
      connectedCount: 1,
      idleCount: 1,
      busyCount: 0,
      drainingCount: 0,
      dispatchPaused: false,
      dispatchPausedAt: null,
      dispatchPausedBy: null,
      dispatchPausedReason: null,
      workers: [
        {
          clientId: "wc-1",
          projectId: project.id,
          clientName: "Builder Alpha",
          actorId: "builder-1",
          actorDisplayName: "Builder Agent 1",
          role: "builder",
          reviewFocus: null,
          isAdvisory: false,
          runtime: "claude",
          model: null,
          effort: null,
          lane: null,
          status: "idle",
          connected: true,
          maxConcurrency: 1,
          activeJobs: [],
          completedCount: 0,
          failedCount: 0,
          lastHeartbeatAt: "2026-01-01T00:05:00.000Z",
          connectedAt: "2026-01-01T00:00:00.000Z",
          disconnectedAt: null,
          hostname: "alpha.local",
          version: "1.0.0",
        },
        {
          clientId: "wc-2",
          projectId: project.id,
          clientName: "Offline Beta",
          actorId: "builder-2",
          actorDisplayName: "Builder Agent 2",
          role: "builder",
          reviewFocus: null,
          isAdvisory: false,
          runtime: "codex",
          model: null,
          effort: null,
          lane: null,
          status: "disconnected",
          connected: false,
          maxConcurrency: 1,
          activeJobs: [],
          completedCount: 0,
          failedCount: 0,
          lastHeartbeatAt: "2026-01-01T00:01:00.000Z",
          connectedAt: "2026-01-01T00:00:00.000Z",
          disconnectedAt: "2026-01-01T00:02:00.000Z",
          hostname: "beta.local",
          version: null,
        },
      ],
    };
    const entry: WorkerLogEntry = {
      id: 4,
      projectId: project.id,
      clientId: "wc-1",
      clientName: "Builder Alpha",
      actorId: "builder-1",
      kind: "event",
      level: "info",
      stream: "daemon",
      event: "task_submitted",
      message: "Submitted CORE-4",
      workItemId: "wi-4",
      itemKey: "CORE-4",
      runId: "run-4",
      details: null,
      timestamp: "2026-01-01T00:05:00.000Z",
    };

    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
      return new Response(
        JSON.stringify({
          projectId: project.id,
          entries: [entry],
          latestId: 4,
          hasMore: false,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    });
    const onSelectWorkItem = vi.fn();
    const host = mountSolid(() => (
      <TelemetryView
        telemetry={telemetry}
        fallbackItems={[item]}
        workerClients={clients}
        projectId={project.id}
        projectKey="CORE"
        socketConnected={false}
        onSelectWorkItem={onSelectWorkItem}
      />
    ));

    expect(fetchMock).not.toHaveBeenCalled();
    expect(host.textContent).not.toContain("Offline Beta");

    const allLogs = host.querySelector(
      'button[data-action="open-all-worker-logs"]'
    ) as HTMLButtonElement | null;
    expect(allLogs).not.toBeNull();
    allLogs?.click();
    flush();

    await vi.waitFor(() => {
      expect(fetchMock).toHaveBeenCalled();
    });
    const firstUrl = String(fetchMock.mock.calls[0]?.[0]);
    expect(firstUrl).not.toContain("clientId=");
    expect(document.body.textContent).toContain("Worker Activity & Logs");
    expect(document.body.textContent).toContain(
      "Live activity and recent logs across all project workers."
    );
    expect(
      document.body.querySelector("[data-stream-state]")?.getAttribute("data-stream-state")
    ).toBe("offline");

    const label = Array.from(document.body.querySelectorAll("label")).find(
      (el) => (el.textContent ?? "").trim() === "Worker"
    );
    const triggerId = label?.getAttribute("for");
    const trigger = triggerId ? document.getElementById(triggerId) : null;
    expect(trigger).not.toBeNull();
    (trigger as HTMLElement).click();
    flush();
    const option = await vi.waitFor(() => {
      const found = Array.from(document.body.querySelectorAll('[role="option"]')).find((el) =>
        (el.textContent ?? "").includes("Builder Alpha")
      );
      expect(found).toBeDefined();
      return found as HTMLElement;
    });
    option.click();
    flush();
    await vi.waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        expect.stringContaining("clientId=wc-1"),
        expect.anything()
      );
    });
    expect(document.body.textContent).toContain("Worker Logs — Builder Alpha");

    await vi.waitFor(() => {
      expect(document.body.textContent).toContain("CORE-4");
    });
    const itemBtn = Array.from(document.body.querySelectorAll("button")).find(
      (btn) => (btn.textContent ?? "").trim() === "CORE-4"
    );
    expect(itemBtn).toBeDefined();
    itemBtn?.click();
    flush();
    expect(onSelectWorkItem).toHaveBeenCalledWith("wi-4");
    expect(document.body.querySelector('[role="dialog"]')?.hasAttribute("data-closed")).toBe(true);
    expect(document.body.querySelector('[aria-label="Worker logs and events output"]')).toBeNull();
    expect(
      host
        .querySelector('button[aria-label="Inspect logs for Builder Alpha"]')
        ?.getAttribute("aria-pressed")
    ).toBe("false");

    allLogs?.click();
    flush();
    await vi.waitFor(() => {
      expect(
        document.body.querySelector('[aria-label="Worker logs and events output"]')
      ).not.toBeNull();
    });
    document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    flush();
    expect(document.body.querySelector('[role="dialog"]')?.hasAttribute("data-closed")).toBe(true);
    expect(document.body.querySelector('[aria-label="Worker logs and events output"]')).toBeNull();
  });

  it("warns when a connected daemon is behind the control plane", () => {
    const project = makeProject();
    const item = makeWorkItem();
    const telemetry: ProjectTelemetry = {
      projectId: project.id,
      totalWorkItems: 1,
      countsByStatus: makeCountsByStatus({ ready: 1 }),
      totals: {
        attemptsUsed: 0,
        fixRoundsUsed: 0,
        turnsUsed: 0,
        costUsdUsed: 0,
        runCount: 0,
        inputTokens: 0,
        outputTokens: 0,
        cachedTokens: 0,
        unpricedRunCount: 0,
        costSources: { reported: 0, estimated: 0, unpriced: 0 },
      },
      activeLeases: 0,
      pendingApprovals: 0,
      openPullRequests: 0,
      actorRoleBreakdown: [],
      modelUsageBreakdown: [],
      modelsByWorkItemId: {},
      usageByWorkItemId: {},
      items: [item],
    };
    const baseWorker = {
      projectId: project.id,
      actorId: "builder-1",
      actorDisplayName: "Builder Agent 1",
      role: "builder" as const,
      reviewFocus: null,
      isAdvisory: false,
      runtime: "claude" as const,
      model: null,
      effort: null,
      lane: null,
      maxConcurrency: 1,
      activeJobs: [],
      completedCount: 0,
      failedCount: 0,
      lastHeartbeatAt: "2026-01-01T00:05:00.000Z",
      connectedAt: "2026-01-01T00:00:00.000Z",
      disconnectedAt: null,
    };
    const workers: WorkerClientRecord[] = [
      {
        ...baseWorker,
        clientId: "stale",
        clientName: "Stale Daemon",
        hostname: "stale.local",
        status: "idle",
        connected: true,
        version: "v0.8.0",
      },
      {
        ...baseWorker,
        clientId: "current",
        clientName: "Current Daemon",
        hostname: "current.local",
        status: "idle",
        connected: true,
        version: "v0.9.0",
      },
      {
        ...baseWorker,
        clientId: "unknown",
        clientName: "Unknown Daemon",
        hostname: "unknown.local",
        status: "busy",
        connected: true,
        version: null,
      },
      {
        ...baseWorker,
        clientId: "offline-stale",
        clientName: "Offline Stale",
        hostname: "offline.local",
        status: "disconnected",
        connected: false,
        version: "0.8.0",
        disconnectedAt: "2026-01-01T00:06:00.000Z",
      },
    ];
    const workerClients: WorkerClientsResponse = {
      projectId: project.id,
      connectedCount: 3,
      idleCount: 2,
      busyCount: 1,
      drainingCount: 0,
      dispatchPaused: false,
      dispatchPausedAt: null,
      dispatchPausedBy: null,
      dispatchPausedReason: null,
      workers,
    };

    const host = mountSolid(() => (
      <TelemetryView
        telemetry={telemetry}
        fallbackItems={[item]}
        workerClients={workerClients}
        projectKey="CORE"
        controlPlaneVersion="v0.9.0"
        onSelectWorkItem={vi.fn()}
      />
    ));

    const banner = host.querySelector("[data-version-skew-banner='true']");
    expect(banner?.getAttribute("role")).toBe("status");
    expect(banner?.textContent).toContain(
      "1 daemon is behind control plane v0.9.0. Upgrade projectz-worker, projectz-builder, projectz-reviewer, projectz-triage, and projectz-onboard together."
    );
    expect(host.textContent).not.toContain("vv0.9.0");
    expect(host.textContent).toContain("stale.local · v0.8.0");
    expect(host.textContent).toContain("current.local · v0.9.0");
    const stalePill = host.querySelector("[data-version-skew='behind']");
    expect(stalePill?.textContent).toContain("update CLI");
    expect(stalePill?.getAttribute("aria-label")).toBe(
      "Daemon v0.8.0 is behind control plane v0.9.0"
    );
    expect(host.querySelectorAll("[data-version-skew='behind']")).toHaveLength(1);

    const offlineTab = Array.from(host.querySelectorAll<HTMLButtonElement>('[role="tab"]')).find(
      (tab) => (tab.textContent ?? "").includes("Offline")
    );
    offlineTab?.click();
    flush();
    expect(host.textContent).toContain("offline.local · v0.8.0");
    expect(host.querySelector("[data-version-skew='behind']")?.textContent).toContain("update CLI");
    expect(host.querySelector("[data-version-skew-banner='true']")?.textContent).toContain(
      "1 daemon is behind"
    );

    const equalHost = mountSolid(() => (
      <TelemetryView
        telemetry={telemetry}
        fallbackItems={[item]}
        workerClients={{
          ...workerClients,
          workers: workers.map((worker) =>
            worker.clientId === "stale" ? { ...worker, version: "v0.9.0" } : worker
          ),
        }}
        projectKey="CORE"
        controlPlaneVersion="v0.9.0"
        onSelectWorkItem={vi.fn()}
      />
    ));
    expect(equalHost.querySelector("[data-version-skew-banner='true']")).toBeNull();
    expect(equalHost.querySelector("[data-version-skew='behind']")).toBeNull();
    expect(equalHost.textContent).not.toContain("vv0.9.0");

    const missingPlane = mountSolid(() => (
      <TelemetryView
        telemetry={telemetry}
        fallbackItems={[item]}
        workerClients={workerClients}
        projectKey="CORE"
        controlPlaneVersion={null}
        onSelectWorkItem={vi.fn()}
      />
    ));
    expect(missingPlane.querySelector("[data-version-skew-banner='true']")).toBeNull();
    expect(missingPlane.querySelector("[data-version-skew='behind']")).toBeNull();
  });
});

describe("WorkerLogsPanel", () => {
  function makeLogEntry(overrides: Partial<WorkerLogEntry> & { id: number }): WorkerLogEntry {
    return {
      projectId: "proj-1",
      clientId: "wc-1",
      clientName: "Builder Alpha",
      actorId: "builder-1",
      kind: "log",
      level: "info",
      stream: "stdout",
      event: "agent_output",
      message: `Log line ${overrides.id}`,
      workItemId: "wi-1",
      itemKey: "CORE-1",
      runId: "run-1",
      details: null,
      timestamp: "2026-01-01T00:05:00.000Z",
      ...overrides,
    };
  }

  function makeWorkers() {
    return [
      {
        clientId: "wc-1",
        projectId: "proj-1",
        clientName: "Builder Alpha",
        actorId: "builder-1",
        actorDisplayName: "Builder Agent 1",
        role: "builder" as const,
        reviewFocus: null,
        isAdvisory: false,
        runtime: "claude" as const,
        model: null,
        effort: null,
        lane: null,
        status: "busy" as const,
        connected: true,
        maxConcurrency: 1,
        activeJobs: [],
        completedCount: 0,
        failedCount: 0,
        lastHeartbeatAt: "2026-01-01T00:05:00.000Z",
        connectedAt: "2026-01-01T00:00:00.000Z",
        disconnectedAt: null,
        hostname: "alpha.local",
        version: "1.0.0",
      },
    ];
  }

  it("loads logs, filters by category/level/search, streams live batches without dupes, paginates earlier, clicks itemKey, and toggles follow", async () => {
    const initialEntries: WorkerLogEntry[] = [
      makeLogEntry({
        id: 10,
        kind: "event",
        stream: "daemon",
        level: "info",
        event: "task_claimed",
        message: "Claimed CORE-1",
        details: { fencingToken: 3 },
      }),
      makeLogEntry({
        id: 11,
        kind: "log",
        stream: "stdout",
        level: "info",
        event: "agent_output",
        message: "Compiling bundle",
      }),
      makeLogEntry({
        id: 12,
        kind: "log",
        stream: "daemon",
        level: "warn",
        event: "heartbeat_retry",
        message: "Heartbeat delayed",
      }),
      makeLogEntry({
        id: 13,
        kind: "log",
        stream: "stderr",
        level: "error",
        event: "agent_error",
        message: "Command exited with 1",
      }),
    ];

    const earlierEntries: WorkerLogEntry[] = [
      makeLogEntry({
        id: 9,
        kind: "event",
        stream: "daemon",
        level: "info",
        event: "worker_connected",
        message: "Worker joined",
        workItemId: null,
        itemKey: null,
      }),
    ];

    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = new URL(String(input), "http://localhost");
      const beforeId = url.searchParams.get("beforeId");
      const kind = url.searchParams.get("kind");
      const stream = url.searchParams.get("stream");
      const level = url.searchParams.get("level");

      if (beforeId === "10") {
        return new Response(
          JSON.stringify({
            projectId: "proj-1",
            entries: earlierEntries,
            latestId: 13,
            hasMore: false,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }

      const matched = initialEntries.filter((entry) => {
        if (kind && entry.kind !== kind) return false;
        if (stream && entry.stream !== stream) return false;
        if (level && entry.level !== level) return false;
        return true;
      });

      return new Response(
        JSON.stringify({
          projectId: "proj-1",
          entries: matched,
          latestId: 13,
          hasMore: true,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    });

    const onSelectWorkItem = vi.fn();
    const onSelectClientId = vi.fn();
    const [batch, setBatch] = createSignal<{
      seq: number;
      entries: readonly WorkerLogEntry[];
    } | null>(null);

    const host = mountSolid(() => (
      <WorkerLogsPanel
        projectId="proj-1"
        workers={makeWorkers()}
        selectedClientId={null}
        onSelectClientId={onSelectClientId}
        latestWorkerLogBatch={batch()}
        socketConnected={true}
        onSelectWorkItem={onSelectWorkItem}
      />
    ));

    await vi.waitFor(() => {
      expect(host.textContent).toContain("Claimed CORE-1");
    });

    const listEl = host.querySelector('ol[aria-label="Worker logs and events"]');
    expect(listEl?.getAttribute("aria-live")).toBe("off");
    expect(host.textContent).toContain("EVENT");
    expect(host.textContent).toContain("STDOUT");
    expect(host.textContent).toContain("STDERR");
    expect(host.textContent).toContain("DAEMON");
    expect(host.textContent).toContain("Details");
    expect(host.textContent).toContain("fencingToken");

    const itemKeyBtn = findButtonByText(host, "CORE-1");
    expect(itemKeyBtn).toBeDefined();
    itemKeyBtn?.click();
    expect(onSelectWorkItem).toHaveBeenCalledWith("wi-1");

    const followBtn = findButtonByText(host, "Follow");
    expect(followBtn?.getAttribute("aria-pressed")).toBe("true");
    followBtn?.click();
    flush();
    const pausedBtn = findButtonByText(host, "Paused");
    expect(pausedBtn?.getAttribute("aria-pressed")).toBe("false");

    setBatch({
      seq: 1,
      entries: [
        initialEntries[3] as WorkerLogEntry,
        makeLogEntry({
          id: 14,
          kind: "log",
          stream: "stdout",
          level: "info",
          event: "agent_output",
          message: "Live streamed line",
        }),
      ],
    });
    flush();

    expect(host.querySelectorAll("ol li")).toHaveLength(5);
    expect(host.textContent).toContain("Live streamed line");

    const loadEarlierBtn = findButtonByText(host, "Load earlier");
    expect(loadEarlierBtn).toBeDefined();
    loadEarlierBtn?.click();

    await vi.waitFor(() => {
      expect(host.textContent).toContain("Worker joined");
    });
    expect(fetchMock).toHaveBeenCalledWith(
      expect.stringContaining("beforeId=10"),
      expect.anything()
    );
    expect(host.querySelectorAll("ol li")).toHaveLength(6);

    const searchInput = host.querySelector('input[type="search"]') as HTMLInputElement;
    setInputValue(searchInput, "Live streamed");
    flush();
    expect(host.querySelectorAll("ol li")).toHaveLength(1);
    setInputValue(searchInput, "");
    flush();

    const openSelectAndChoose = async (labelText: string, optionText: string) => {
      const label = Array.from(host.querySelectorAll("label")).find(
        (el) => (el.textContent ?? "").trim() === labelText
      );
      const triggerId = label?.getAttribute("for");
      const trigger = triggerId ? document.getElementById(triggerId) : null;
      expect(trigger).not.toBeNull();
      (trigger as HTMLElement).click();
      flush();
      const option = await vi.waitFor(() => {
        const found = Array.from(document.body.querySelectorAll('[role="option"]')).find((el) =>
          (el.textContent ?? "").includes(optionText)
        );
        expect(found).toBeDefined();
        return found as HTMLElement;
      });
      option.click();
      flush();
    };

    await openSelectAndChoose("Category", "Important Events");
    await vi.waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        expect.stringContaining("kind=event"),
        expect.anything()
      );
      expect(host.textContent).toContain("Claimed CORE-1");
      expect(host.textContent).not.toContain("Compiling bundle");
    });

    await openSelectAndChoose("Category", "Agent Output");
    await vi.waitFor(() => {
      expect(host.textContent).toContain("Compiling bundle");
      expect(host.textContent).not.toContain("Heartbeat delayed");
    });

    await openSelectAndChoose("Category", "Daemon Logs");
    await vi.waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        expect.stringContaining("stream=daemon"),
        expect.anything()
      );
      expect(host.textContent).toContain("Heartbeat delayed");
    });

    await openSelectAndChoose("Category", "All activity");
    await openSelectAndChoose("Level", "Warnings & Errors");
    await vi.waitFor(() => {
      expect(host.textContent).toContain("Heartbeat delayed");
      expect(host.textContent).toContain("Command exited with 1");
      expect(host.textContent).not.toContain("Compiling bundle");
    });
  });

  it("renders alert error state with Retry and recovers on retry", async () => {
    const fetchMock = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ error: { code: "INTERNAL", message: "Logs unavailable" } }), {
          status: 500,
          headers: { "Content-Type": "application/json" },
        })
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            projectId: "proj-1",
            entries: [
              makeLogEntry({
                id: 1,
                message: "Recovered log line",
              }),
            ],
            latestId: 1,
            hasMore: false,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        )
      );

    const host = mountSolid(() => (
      <WorkerLogsPanel
        projectId="proj-1"
        workers={makeWorkers()}
        selectedClientId={null}
        onSelectClientId={vi.fn()}
        onSelectWorkItem={vi.fn()}
      />
    ));

    await vi.waitFor(() => {
      const alert = host.querySelector('[role="alert"]');
      expect(alert?.textContent).toContain("Logs unavailable");
    });

    const retryBtn = findButtonByText(host, "Retry");
    expect(retryBtn).toBeDefined();
    retryBtn?.click();

    await vi.waitFor(() => {
      expect(host.textContent).toContain("Recovered log line");
    });
    expect(host.querySelector('[role="alert"]')).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  async function selectDropdownOption(
    host: HTMLElement,
    labelText: string,
    optionText: string
  ): Promise<void> {
    const label = Array.from(host.querySelectorAll("label")).find(
      (el) => (el.textContent ?? "").trim() === labelText
    );
    const triggerId = label?.getAttribute("for");
    const trigger = triggerId ? document.getElementById(triggerId) : null;
    expect(trigger).not.toBeNull();
    (trigger as HTMLElement).click();
    flush();
    const option = await vi.waitFor(() => {
      const found = Array.from(document.body.querySelectorAll('[role="option"]')).find((el) =>
        (el.textContent ?? "").includes(optionText)
      );
      expect(found).toBeDefined();
      return found as HTMLElement;
    });
    option.click();
    flush();
  }

  function jsonResponse(payload: WorkerLogsResponse): Response {
    return new Response(JSON.stringify(payload), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  }

  it("queries warn and error in parallel for warn_error, merges/dedupes, paginates earlier, and respects hasMore", async () => {
    const calls: Array<{ url: URL; signal: AbortSignal | null | undefined }> = [];
    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = new URL(String(input), "http://localhost");
      calls.push({ url, signal: init?.signal });

      const level = url.searchParams.get("level");
      const beforeId = url.searchParams.get("beforeId");

      if (beforeId === "200") {
        if (level === "warn") {
          const entries = Array.from({ length: 55 }, (_, i) =>
            makeLogEntry({
              id: 1 + i * 2,
              level: "warn",
              stream: "daemon",
              message: `Old warn ${i}`,
            })
          );
          return jsonResponse({
            projectId: "proj-1",
            entries,
            latestId: 202,
            hasMore: false,
          });
        }
        if (level === "error") {
          const entries = Array.from({ length: 55 }, (_, i) =>
            makeLogEntry({
              id: 2 + i * 2,
              level: "error",
              stream: "daemon",
              message: `Old error ${i}`,
            })
          );
          return jsonResponse({
            projectId: "proj-1",
            entries,
            latestId: 202,
            hasMore: false,
          });
        }
      }

      if (level === "warn") {
        return jsonResponse({
          projectId: "proj-1",
          entries: [
            makeLogEntry({ id: 202, level: "warn", stream: "daemon", message: "Shared id 202" }),
            makeLogEntry({ id: 200, level: "warn", stream: "daemon", message: "Warn 200" }),
          ],
          latestId: 202,
          hasMore: false,
        });
      }
      if (level === "error") {
        return jsonResponse({
          projectId: "proj-1",
          entries: [
            makeLogEntry({ id: 201, level: "error", stream: "daemon", message: "Error 201" }),
            makeLogEntry({
              id: 202,
              level: "error",
              stream: "daemon",
              message: "Shared id 202 err",
            }),
          ],
          latestId: 202,
          hasMore: true,
        });
      }
      return jsonResponse({
        projectId: "proj-1",
        entries: [],
        latestId: 0,
        hasMore: false,
      });
    });

    const host = mountSolid(() => (
      <WorkerLogsPanel
        projectId="proj-1"
        workers={makeWorkers()}
        selectedClientId="wc-1"
        onSelectClientId={vi.fn()}
        onSelectWorkItem={vi.fn()}
      />
    ));

    await vi.waitFor(() => {
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    await selectDropdownOption(host, "Category", "Daemon Logs");
    await vi.waitFor(() => {
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    calls.length = 0;
    await selectDropdownOption(host, "Level", "Warnings & Errors");

    await vi.waitFor(() => {
      expect(host.querySelectorAll("ol li")).toHaveLength(3);
    });

    expect(calls).toHaveLength(2);
    const levels = calls.map((c) => c.url.searchParams.get("level")).sort();
    expect(levels).toEqual(["error", "warn"]);
    for (const c of calls) {
      expect(c.url.searchParams.get("clientId")).toBe("wc-1");
      expect(c.url.searchParams.get("kind")).toBe("log");
      expect(c.url.searchParams.get("stream")).toBe("daemon");
      expect(c.url.searchParams.get("limit")).toBe("100");
      expect(c.url.searchParams.get("beforeId")).toBeNull();
    }
    expect(calls[0]?.signal).toBeDefined();
    expect(calls[0]?.signal).toBe(calls[1]?.signal);

    const renderedMessages = Array.from(host.querySelectorAll("ol li")).map(
      (li) => li.textContent ?? ""
    );
    expect(renderedMessages[0]).toContain("Warn 200");
    expect(renderedMessages[1]).toContain("Error 201");
    expect(renderedMessages[2]).toContain("Shared id 202");

    const loadEarlierBtn = findButtonByText(host, "Load earlier");
    expect(loadEarlierBtn).toBeDefined();

    calls.length = 0;
    loadEarlierBtn?.click();

    await vi.waitFor(() => {
      expect(host.querySelectorAll("ol li")).toHaveLength(113);
    });

    expect(calls).toHaveLength(2);
    expect(calls.map((c) => c.url.searchParams.get("level")).sort()).toEqual(["error", "warn"]);
    for (const c of calls) {
      expect(c.url.searchParams.get("clientId")).toBe("wc-1");
      expect(c.url.searchParams.get("kind")).toBe("log");
      expect(c.url.searchParams.get("stream")).toBe("daemon");
      expect(c.url.searchParams.get("beforeId")).toBe("200");
      expect(c.url.searchParams.get("limit")).toBe("100");
    }
    expect(calls[0]?.signal).toBeDefined();
    expect(calls[0]?.signal).toBe(calls[1]?.signal);
    expect(findButtonByText(host, "Load earlier")).toBeUndefined();
  });

  it("truncates warn_error initial load to newest 100 entries and flags hasMore when truncated", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = new URL(String(input), "http://localhost");
      const level = url.searchParams.get("level");
      if (level === "warn") {
        return jsonResponse({
          projectId: "proj-1",
          entries: Array.from({ length: 60 }, (_, i) =>
            makeLogEntry({ id: i * 2 + 1, level: "warn", message: `Warn #${i * 2 + 1}` })
          ),
          latestId: 120,
          hasMore: false,
        });
      }
      if (level === "error") {
        return jsonResponse({
          projectId: "proj-1",
          entries: Array.from({ length: 60 }, (_, i) =>
            makeLogEntry({ id: i * 2 + 2, level: "error", message: `Error #${i * 2 + 2}` })
          ),
          latestId: 120,
          hasMore: false,
        });
      }
      return jsonResponse({
        projectId: "proj-1",
        entries: [],
        latestId: 0,
        hasMore: false,
      });
    });

    const host = mountSolid(() => (
      <WorkerLogsPanel
        projectId="proj-1"
        workers={makeWorkers()}
        selectedClientId={null}
        onSelectClientId={vi.fn()}
        onSelectWorkItem={vi.fn()}
      />
    ));

    await selectDropdownOption(host, "Level", "Warnings & Errors");

    await vi.waitFor(() => {
      expect(host.querySelectorAll("ol li")).toHaveLength(100);
    });

    const items = Array.from(host.querySelectorAll("ol li"));
    expect(items[0]?.textContent).toContain("Warn #21");
    expect(items[99]?.textContent).toContain("Error #120");
    expect(host.textContent).not.toContain("Error #20");
    expect(findButtonByText(host, "Load earlier")).toBeDefined();
  });

  it("hides Load earlier for warn_error when neither response hasMore and nothing was truncated", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = new URL(String(input), "http://localhost");
      const level = url.searchParams.get("level");
      if (level === "warn") {
        return jsonResponse({
          projectId: "proj-1",
          entries: [makeLogEntry({ id: 1, level: "warn", message: "Only warn" })],
          latestId: 2,
          hasMore: false,
        });
      }
      if (level === "error") {
        return jsonResponse({
          projectId: "proj-1",
          entries: [makeLogEntry({ id: 2, level: "error", message: "Only error" })],
          latestId: 2,
          hasMore: false,
        });
      }
      return jsonResponse({
        projectId: "proj-1",
        entries: [],
        latestId: 0,
        hasMore: false,
      });
    });

    const host = mountSolid(() => (
      <WorkerLogsPanel
        projectId="proj-1"
        workers={makeWorkers()}
        selectedClientId={null}
        onSelectClientId={vi.fn()}
        onSelectWorkItem={vi.fn()}
      />
    ));

    await selectDropdownOption(host, "Level", "Warnings & Errors");

    await vi.waitFor(() => {
      expect(host.querySelectorAll("ol li")).toHaveLength(2);
    });
    expect(findButtonByText(host, "Load earlier")).toBeUndefined();
  });

  it("scrolls to the committed scrollHeight after initial load flushes rows to the DOM", async () => {
    let resolveInitial!: (res: Response) => void;
    vi.spyOn(globalThis, "fetch").mockImplementation(
      () =>
        new Promise<Response>((resolve) => {
          resolveInitial = resolve;
        })
    );

    const host = mountSolid(() => (
      <WorkerLogsPanel
        projectId="proj-1"
        workers={makeWorkers()}
        selectedClientId={null}
        onSelectClientId={vi.fn()}
        onSelectWorkItem={vi.fn()}
      />
    ));

    const scrollEl = host.querySelector(
      '[aria-label="Worker logs and events output"]'
    ) as HTMLElement;
    expect(scrollEl).not.toBeNull();
    Object.defineProperty(scrollEl, "scrollHeight", {
      get: () => scrollEl.querySelectorAll("ol li").length * 40,
      configurable: true,
    });
    Object.defineProperty(scrollEl, "clientHeight", {
      get: () => 160,
      configurable: true,
    });

    resolveInitial(
      jsonResponse({
        projectId: "proj-1",
        entries: Array.from({ length: 10 }, (_, i) => makeLogEntry({ id: i + 1 })),
        latestId: 10,
        hasMore: false,
      })
    );

    await vi.waitFor(() => {
      expect(scrollEl.querySelectorAll("ol li")).toHaveLength(10);
    });
    await Promise.resolve();
    await Promise.resolve();

    expect(scrollEl.scrollHeight).toBe(400);
    expect(scrollEl.scrollTop).toBe(400);
  });

  it("pauses follow on scroll away, suppresses live yank, shows Jump to latest, and keeps following within 40px", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      jsonResponse({
        projectId: "proj-1",
        entries: Array.from({ length: 10 }, (_, i) => makeLogEntry({ id: i + 1 })),
        latestId: 10,
        hasMore: false,
      })
    );

    const [batch, setBatch] = createSignal<{
      seq: number;
      entries: readonly WorkerLogEntry[];
    } | null>(null);

    const host = mountSolid(() => (
      <WorkerLogsPanel
        projectId="proj-1"
        workers={makeWorkers()}
        selectedClientId={null}
        onSelectClientId={vi.fn()}
        latestWorkerLogBatch={batch()}
        socketConnected={true}
        onSelectWorkItem={vi.fn()}
      />
    ));

    await vi.waitFor(() => {
      expect(host.querySelectorAll("ol li")).toHaveLength(10);
    });

    const scrollEl = host.querySelector(
      '[aria-label="Worker logs and events output"]'
    ) as HTMLElement;
    let currentScrollHeight = 800;
    Object.defineProperty(scrollEl, "scrollHeight", {
      get: () => currentScrollHeight,
      configurable: true,
    });
    Object.defineProperty(scrollEl, "clientHeight", {
      get: () => 200,
      configurable: true,
    });

    scrollEl.scrollTop = 570;
    scrollEl.dispatchEvent(new Event("scroll"));
    flush();

    expect(findButtonByText(host, "Follow")?.getAttribute("aria-pressed")).toBe("true");
    expect(findButtonByText(host, "Jump to latest")).toBeUndefined();

    scrollEl.scrollTop = 100;
    scrollEl.dispatchEvent(new Event("scroll"));
    flush();

    expect(findButtonByText(host, "Paused")?.getAttribute("aria-pressed")).toBe("false");
    const jumpBtn = findButtonByText(host, "Jump to latest");
    expect(jumpBtn).toBeDefined();

    currentScrollHeight = 840;
    setBatch({
      seq: 1,
      entries: [makeLogEntry({ id: 11, message: "Paused live line" })],
    });
    flush();
    await Promise.resolve();
    await Promise.resolve();

    expect(host.textContent).toContain("Paused live line");
    expect(scrollEl.scrollTop).toBe(100);

    jumpBtn?.click();
    flush();

    expect(findButtonByText(host, "Follow")?.getAttribute("aria-pressed")).toBe("true");
    expect(findButtonByText(host, "Jump to latest")).toBeUndefined();
    expect(scrollEl.scrollTop).toBe(840);

    setBatch({
      seq: 2,
      entries: [makeLogEntry({ id: 12, message: "Resumed live line" })],
    });
    currentScrollHeight = 880;
    flush();
    await Promise.resolve();
    await Promise.resolve();

    expect(host.textContent).toContain("Resumed live line");
    expect(scrollEl.scrollTop).toBe(880);
  });

  it("aborts superseded requests on rapid filter changes without showing an alert or overwriting newer entries", async () => {
    let firstSignal: AbortSignal | undefined;
    let callCount = 0;

    vi.spyOn(globalThis, "fetch").mockImplementation((_input, init) => {
      callCount += 1;
      if (callCount === 1) {
        firstSignal = init?.signal ?? undefined;
        return new Promise<Response>((_resolve, reject) => {
          firstSignal?.addEventListener("abort", () => {
            reject(new DOMException("Aborted", "AbortError"));
          });
        });
      }
      return Promise.resolve(
        jsonResponse({
          projectId: "proj-1",
          entries: [makeLogEntry({ id: 50, level: "error", message: "Fresh error entry" })],
          latestId: 50,
          hasMore: false,
        })
      );
    });

    const host = mountSolid(() => (
      <WorkerLogsPanel
        projectId="proj-1"
        workers={makeWorkers()}
        selectedClientId={null}
        onSelectClientId={vi.fn()}
        onSelectWorkItem={vi.fn()}
      />
    ));

    await vi.waitFor(() => {
      expect(callCount).toBe(1);
    });

    await selectDropdownOption(host, "Level", "Errors only");

    await vi.waitFor(() => {
      expect(host.textContent).toContain("Fresh error entry");
    });
    await Promise.resolve();
    await Promise.resolve();

    expect(firstSignal?.aborted).toBe(true);
    expect(host.querySelector('[role="alert"]')).toBeNull();
    expect(host.textContent).toContain("Fresh error entry");
  });

  it("keeps the standalone card when embedded is omitted and drops it in embedded mode", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
      jsonResponse({
        projectId: "proj-1",
        entries: [],
        latestId: 0,
        hasMore: false,
      })
    );

    const standalone = mountSolid(() => (
      <WorkerLogsPanel
        projectId="proj-1"
        workers={makeWorkers()}
        selectedClientId={null}
        onSelectClientId={vi.fn()}
        onSelectWorkItem={vi.fn()}
      />
    ));
    expect(standalone.textContent).toContain("Worker Activity & Logs");
    expect(standalone.querySelector("h2")).not.toBeNull();
    const standaloneOutput = standalone.querySelector(
      '[aria-label="Worker logs and events output"]'
    );
    expect(standaloneOutput?.className).toContain("max-h-[420px]");
    expect(standalone.querySelector(".grid")?.className).toContain("lg:grid-cols-4");

    const embedded = mountSolid(() => (
      <WorkerLogsPanel
        embedded
        projectId="proj-1"
        workers={makeWorkers()}
        selectedClientId={null}
        onSelectClientId={vi.fn()}
        onSelectWorkItem={vi.fn()}
      />
    ));
    expect(embedded.querySelector("h2")).toBeNull();
    expect(embedded.textContent).not.toContain("Worker Activity & Logs");
    expect(embedded.querySelector('[aria-label="Worker Activity & Logs"]')).not.toBeNull();
    const embeddedOutput = embedded.querySelector('[aria-label="Worker logs and events output"]');
    expect(embeddedOutput?.className).toContain("min-h-[240px]");
    expect(embeddedOutput?.className).not.toContain("max-h-[420px]");
    expect(embedded.querySelector(".grid")?.className).toContain("sm:grid-cols-2");
    expect(embedded.querySelector(".grid")?.className).not.toContain("lg:grid-cols-4");
    expect(findButtonByText(embedded, "Refresh")).toBeDefined();
    expect(findButtonByText(embedded, "Follow")).toBeDefined();
  });
});

describe("ProjectSettingsView", () => {
  it("renders VCS config, secret controls, auto-merge toggles, and none-provider warning", () => {
    stubSettingsDeliveries();
    const project = makeProject();
    const providers = makeVcsProviders();
    const vcsSettings: ProjectVcsSettings = {
      projectId: project.id,
      provider: "github",
      enabled: true,
      config: {
        apiBaseUrl: "https://api.github.com",
        appId: "998877",
        defaultInstallationId: 12345,
      },
      secretsStatus: {
        hasPrivateKey: true,
        hasAccessToken: false,
        hasWebhookSecret: true,
      },
      webhookUrl: "https://control.example/webhooks/projects/proj-1/github",
      updatedAt: "2026-01-01T00:00:00.000Z",
    };

    const repos: ProjectRepositoryRecord[] = [
      {
        id: "repo-1",
        projectId: project.id,
        provider: "github",
        owner: "acme",
        repo: "projectz",
        defaultBranch: "main",
        installationId: 12345,
        autoMergeEnabled: true,
      },
      {
        id: "repo-2",
        projectId: project.id,
        provider: "github",
        owner: "acme",
        repo: "docs",
        defaultBranch: "main",
        installationId: 12345,
        autoMergeEnabled: false,
      },
    ];

    const host = mountSolid(() => (
      <ProjectSettingsView
        project={project}
        vcsSettings={vcsSettings}
        vcsProviders={providers}
        repositories={repos}
        onMutated={vi.fn()}
      />
    ));

    const text = host.textContent ?? "";
    expect(text).toContain("Copy Webhook URL");
    expect(text).toContain("Clear stored webhook secret");
    expect(text).toContain("Clear stored private key");
    expect(text).toContain("acme/projectz");
    expect(text).toContain("Save VCS Settings");
    expect(text).toContain("Add Repository");

    const webhookInput = host.querySelector('input[name="webhookUrl"]') as HTMLInputElement | null;
    expect(webhookInput?.value).toBe("https://control.example/webhooks/projects/proj-1/github");

    const copyStatusEl = host.querySelector('[role="status"]');
    expect(copyStatusEl).not.toBeNull();

    const showSecretBtn = host.querySelector('button[aria-label="Show webhook secret"]');
    expect(showSecretBtn).not.toBeNull();
    expect(showSecretBtn?.hasAttribute("aria-pressed")).toBe(false);

    const autoMergeEnabledBtn = host.querySelector(
      'button[aria-label="Auto-merge for acme/projectz"]'
    );
    expect(autoMergeEnabledBtn?.getAttribute("aria-pressed")).toBe("true");

    const autoMergeDisabledBtn = host.querySelector(
      'button[aria-label="Auto-merge for acme/docs"]'
    );
    expect(autoMergeDisabledBtn?.getAttribute("aria-pressed")).toBe("false");

    const noneHost = mountSolid(() => (
      <ProjectSettingsView
        project={project}
        vcsSettings={vcsSettings}
        vcsProviders={providers}
        repositories={[]}
        initialSelectedProvider="none"
        onMutated={vi.fn()}
      />
    ));
    expect(noneHost.textContent).toContain(
      "permanently clears stored configuration and encrypted secrets"
    );
    expect(noneHost.querySelector('[data-tone="warning"][role="status"]')).not.toBeNull();
  });
});

describe("MarkdownView", () => {
  it("downgrades headings, sanitizes dangerous URLs, and renders GFM blocks", () => {
    const sample = [
      "# Top Heading",
      "",
      "Paragraph with **bold**, *italic*, and `work_item_id`.",
      "",
      "Links: [ticket](/tickets/CORE-1), [ext](https://example.com), [mail](mailto:ops@example.com), [badjs](javascript:alert(1)), [baddata](data:text/html,<script>), [badproto](//evil.com).",
      "",
      "> Quoted **text**",
      "",
      "---",
      "",
      "- [x] Done item",
      "- [ ] Open item",
      "",
      "1. First ordered",
      "",
      "| Col A | Col B |",
      "| :--- | ---: |",
      "| left | right |",
      "",
      "```ts",
      "const x = '<script>alert(1)</script>';",
      "```",
    ].join("\n");

    const host = mountSolid(() => <MarkdownView markdown={sample} class="markdown-body" />);
    const html = host.innerHTML;

    expect(host.querySelector("h1")).toBeNull();
    expect(host.querySelector("h2")?.textContent).toBe("Top Heading");
    expect(html).toContain("<strong>bold</strong>");
    expect(html).toContain("<em>italic</em>");
    expect(html).toContain("<code>work_item_id</code>");

    const internalLink = host.querySelector('a[href="/tickets/CORE-1"]');
    expect(internalLink).not.toBeNull();
    const externalLink = host.querySelector('a[href="https://example.com"]');
    expect(externalLink?.getAttribute("target")).toBe("_blank");
    expect(externalLink?.getAttribute("rel")).toBe("noopener noreferrer");
    expect(host.querySelector('a[href="mailto:ops@example.com"]')).not.toBeNull();

    expect(html).not.toContain("javascript:");
    expect(html).not.toContain("data:text/html");
    expect(html).not.toContain("//evil.com");
    expect(host.textContent).toContain("badjs");
    expect(host.textContent).toContain("baddata");
    expect(host.textContent).toContain("badproto");

    expect(html).toContain("<blockquote><p>Quoted <strong>text</strong></p></blockquote>");
    expect(host.querySelector("hr")).not.toBeNull();

    const checkboxes = host.querySelectorAll('input[type="checkbox"]');
    expect(checkboxes.length).toBe(2);
    expect((checkboxes[0] as HTMLInputElement).checked).toBe(true);
    expect((checkboxes[1] as HTMLInputElement).checked).toBe(false);

    expect(host.querySelector("ol")).not.toBeNull();
    expect(host.querySelector("table")).not.toBeNull();

    const rightHeader = host.querySelectorAll("th")[1] as HTMLElement | undefined;
    expect(rightHeader?.style.textAlign).toBe("right");

    const codeBlock = host.querySelector("code.language-ts");
    expect(codeBlock).not.toBeNull();
    expect(codeBlock?.textContent).toContain("const x = '<script>");
  });
});

describe("BoardView", () => {
  it("renders draggable attributes according to transition eligibility and tasks:write permission", () => {
    const futureLeaseIso = new Date(Date.now() + 15 * 60_000).toISOString();
    const project = makeProject();
    const items: WorkItemRecord[] = [
      makeWorkItem({ id: "wi-1", itemKey: "CORE-1", status: "ready" }),
      makeWorkItem({
        id: "wi-2",
        itemKey: "CORE-2",
        status: "leased",
        leaseExpiresAt: futureLeaseIso,
      }),
      makeWorkItem({ id: "wi-3", itemKey: "CORE-3", status: "done" }),
    ];

    const board: ProjectBoard = {
      project,
      countsByStatus: makeCountsByStatus({ ready: 1, leased: 1, done: 1 }),
      items,
      verdictsByWorkItemId: {},
      usageByWorkItemId: {},
    };

    const writableHost = mountSolid(() => (
      <BoardView
        board={board}
        viewMode="board"
        onViewModeChange={vi.fn()}
        canWriteTasks={true}
        onSelectWorkItem={vi.fn()}
        onOpenNewItem={vi.fn()}
        onMutated={vi.fn()}
      />
    ));

    expect(
      writableHost.querySelector('[data-item-key="CORE-1"]')?.getAttribute("data-status")
    ).toBe("ready");
    expect(
      writableHost.querySelector('[data-item-key="CORE-1"]')?.getAttribute("data-draggable")
    ).toBe("true");
    expect(
      writableHost.querySelector('[data-item-key="CORE-2"]')?.getAttribute("data-status")
    ).toBe("leased");
    expect(
      writableHost.querySelector('[data-item-key="CORE-2"]')?.getAttribute("data-draggable")
    ).toBe("false");
    expect(
      writableHost.querySelector('[data-item-key="CORE-3"]')?.getAttribute("data-status")
    ).toBe("done");
    expect(
      writableHost.querySelector('[data-item-key="CORE-3"]')?.getAttribute("data-draggable")
    ).toBe("false");
    expect(findButtonByText(writableHost, "New Work Item")).toBeDefined();

    const readonlyHost = mountSolid(() => (
      <BoardView
        board={board}
        viewMode="board"
        onViewModeChange={vi.fn()}
        canWriteTasks={false}
        onSelectWorkItem={vi.fn()}
        onOpenNewItem={vi.fn()}
        onMutated={vi.fn()}
      />
    ));

    expect(
      readonlyHost.querySelector('[data-item-key="CORE-1"]')?.getAttribute("data-draggable")
    ).toBe("false");
    expect(
      readonlyHost.querySelector('[data-item-key="CORE-2"]')?.getAttribute("data-draggable")
    ).toBe("false");
    expect(
      readonlyHost.querySelector('[data-item-key="CORE-3"]')?.getAttribute("data-draggable")
    ).toBe("false");
    expect(findButtonByText(readonlyHost, "New Work Item")).toBeUndefined();
  });

  it("asks for an optional reason before a board status drop and PATCHes only after confirm", async () => {
    const project = makeProject();
    const item = makeWorkItem({ id: "wi-board", itemKey: "CORE-9", title: "Board move", status: "ready" });
    const board: ProjectBoard = {
      project,
      countsByStatus: makeCountsByStatus({ ready: 1 }),
      items: [item],
      verdictsByWorkItemId: {},
      usageByWorkItemId: {},
    };
    const patches: Array<Record<string, unknown>> = [];
    let failNext = false;
    const fetchMock = vi.fn().mockImplementation((input: RequestInfo | URL, init?: RequestInit) => {
      const method = (init?.method ?? "GET").toUpperCase();
      if (String(input).endsWith("/api/v1/work-items/wi-board") && method === "PATCH") {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        patches.push(body);
        if (failNext) {
          failNext = false;
          return Promise.resolve(
            jsonResponse({ error: { message: "conflict" } }, 409)
          );
        }
        return Promise.resolve(
          jsonResponse({
            workItem: { ...item, status: body.status },
            permalink: "http://localhost/tickets/CORE-9",
          })
        );
      }
      return Promise.resolve(jsonResponse({}));
    });
    vi.stubGlobal("fetch", fetchMock);
    const onMutated = vi.fn();
    const host = mountSolid(() => (
      <BoardView
        board={board}
        viewMode="board"
        onViewModeChange={vi.fn()}
        canWriteTasks={true}
        onSelectWorkItem={vi.fn()}
        onOpenNewItem={vi.fn()}
        onMutated={onMutated}
      />
    ));

    const originalElementFromPoint = document.elementFromPoint?.bind(document);
    const dropOn = (status: string) => {
      document.elementFromPoint = () =>
        document.querySelector(`[data-drop-target-status="${status}"]`);
      const card = host.querySelector('[data-item-key="CORE-9"]') as HTMLElement;
      card.dispatchEvent(
        new PointerEvent("pointerdown", {
          bubbles: true,
          cancelable: true,
          clientX: 0,
          clientY: 0,
          pointerId: 1,
          button: 0,
          pointerType: "mouse",
        })
      );
      window.dispatchEvent(
        new PointerEvent("pointermove", {
          bubbles: true,
          clientX: 40,
          clientY: 24,
          pointerId: 1,
          pointerType: "mouse",
        })
      );
      flush();
      window.dispatchEvent(
        new PointerEvent("pointerup", {
          bubbles: true,
          clientX: 40,
          clientY: 24,
          pointerId: 1,
          pointerType: "mouse",
        })
      );
      flush();
    };

    try {
      dropOn("blocked");
      expect(document.body.textContent).toContain("Move CORE-9 to Blocked?");
      expect(patches).toHaveLength(0);
      expect(host.querySelector('[data-item-key="CORE-9"]')?.getAttribute("data-status")).toBe(
        "ready"
      );

      findButtonByText(document.body, "Cancel")?.click();
      flush();
      expect(document.body.textContent).not.toContain("Move CORE-9 to Blocked?");
      expect(patches).toHaveLength(0);
      expect(host.querySelector('[data-item-key="CORE-9"]')?.getAttribute("data-status")).toBe(
        "ready"
      );

      dropOn("blocked");
      const blankReason = document.body.querySelector(
        'textarea[aria-label="Reason (optional)"]'
      ) as HTMLTextAreaElement;
      setInputValue(blankReason, "   ");
      flush();
      findButtonByText(document.body, "Move to Blocked")?.click();
      await vi.waitFor(() => {
        expect(patches).toHaveLength(1);
        expect(onMutated).toHaveBeenCalledWith("Moved CORE-9 to Blocked");
      });
      expect(patches[0]).toEqual({ status: "blocked", expectedStatus: "ready" });

      dropOn("backlog");
      const typedReason = document.body.querySelector(
        'textarea[aria-label="Reason (optional)"]'
      ) as HTMLTextAreaElement;
      setInputValue(typedReason, "  lane handoff  ");
      flush();
      findButtonByText(document.body, "Move to Backlog")?.click();
      await vi.waitFor(() => {
        expect(patches).toHaveLength(2);
        expect(onMutated).toHaveBeenCalledWith("Moved CORE-9 to Backlog");
      });
      expect(patches[1]).toEqual({
        status: "backlog",
        expectedStatus: "ready",
        reason: "lane handoff",
      });

      failNext = true;
      dropOn("canceled");
      const failedReason = document.body.querySelector(
        'textarea[aria-label="Reason (optional)"]'
      ) as HTMLTextAreaElement;
      setInputValue(failedReason, "keep me");
      flush();
      findButtonByText(document.body, "Cancel Work Item")?.click();
      await vi.waitFor(() => {
        expect(patches).toHaveLength(3);
        expect(findButtonByText(document.body, "Cancel Work Item")?.disabled).toBe(false);
      });
      expect(document.body.textContent).toContain("Move CORE-9 to Canceled?");
      expect(
        (
          document.body.querySelector(
            'textarea[aria-label="Reason (optional)"]'
          ) as HTMLTextAreaElement
        ).value
      ).toBe("keep me");
      expect(host.querySelector('[data-item-key="CORE-9"]')?.getAttribute("data-status")).toBe(
        "ready"
      );
    } finally {
      if (originalElementFromPoint) {
        document.elementFromPoint = originalElementFromPoint;
      }
    }
  });

  it("renders mobile column jump strip for all columns, ignores touch pointer drags, and renders responsive list table markers", () => {
    const project = makeProject();
    const items: WorkItemRecord[] = [
      makeWorkItem({ id: "wi-1", itemKey: "CORE-1", status: "ready", title: "Ready task" }),
      makeWorkItem({ id: "wi-2", itemKey: "CORE-2", status: "in_review", title: "Review task" }),
      makeWorkItem({ id: "wi-3", itemKey: "CORE-3", status: "done", title: "Done task" }),
    ];
    const board: ProjectBoard = {
      project,
      countsByStatus: makeCountsByStatus({ ready: 1, in_review: 1, done: 1 }),
      items,
      verdictsByWorkItemId: {},
      usageByWorkItemId: {},
    };

    const boardHost = mountSolid(() => (
      <BoardView
        board={board}
        viewMode="board"
        onViewModeChange={vi.fn()}
        canWriteTasks={true}
        onSelectWorkItem={vi.fn()}
        onOpenNewItem={vi.fn()}
        onMutated={vi.fn()}
      />
    ));

    const strip = boardHost.querySelector(
      'nav[data-mobile-column-strip="true"][aria-label="Board columns"]'
    );
    expect(strip).not.toBeNull();
    const stripButtons = Array.from(strip?.querySelectorAll("button") ?? []);
    expect(stripButtons).toHaveLength(KANBAN_COLUMNS.length);

    const expectedCounts = KANBAN_COLUMNS.map(
      (col) => items.filter((item) => col.statuses.includes(item.status)).length
    );
    stripButtons.forEach((btn, idx) => {
      const col = KANBAN_COLUMNS[idx];
      expect(btn.textContent).toContain(col?.title ?? "");
      expect(btn.textContent).toContain(String(expectedCounts[idx]));
    });

    const card = boardHost.querySelector(
      '[data-item-key="CORE-1"][data-draggable="true"]'
    ) as HTMLElement | null;
    expect(card).not.toBeNull();

    const makeTouchPointerEvent = (type: string, x: number, y: number): Event => {
      const ev = new Event(type, { bubbles: true, cancelable: true });
      Object.defineProperty(ev, "pointerType", { value: "touch" });
      Object.defineProperty(ev, "pointerId", { value: 1 });
      Object.defineProperty(ev, "button", { value: 0 });
      Object.defineProperty(ev, "clientX", { value: x });
      Object.defineProperty(ev, "clientY", { value: y });
      return ev;
    };

    card?.dispatchEvent(makeTouchPointerEvent("pointerdown", 10, 10));
    window.dispatchEvent(makeTouchPointerEvent("pointermove", 50, 10));
    flush();
    expect(card?.getAttribute("data-dragging")).toBe("false");

    const listHost = mountSolid(() => (
      <BoardView
        board={board}
        viewMode="list"
        onViewModeChange={vi.fn()}
        canWriteTasks={true}
        onSelectWorkItem={vi.fn()}
        onOpenNewItem={vi.fn()}
        onMutated={vi.fn()}
      />
    ));

    const mobileSortSelect = listHost.querySelector('[aria-label="Sort work items by"]');
    expect(mobileSortSelect).not.toBeNull();
    expect(mobileSortSelect?.closest(".sm\\:hidden")).not.toBeNull();

    const table = listHost.querySelector('table[data-responsive-table="true"]');
    expect(table).not.toBeNull();
    const bodyCells = Array.from(table?.querySelectorAll("tbody td") ?? []);
    expect(bodyCells.length).toBeGreaterThan(0);
    for (const cell of bodyCells) {
      expect(cell.getAttribute("data-label")).toBeTruthy();
    }
  });

  it("orders Awaiting Approval immediately after Backlog / Blocked in desktop columns and mobile strip", () => {
    const project = makeProject();
    const board: ProjectBoard = {
      project,
      countsByStatus: makeCountsByStatus(),
      items: [],
      verdictsByWorkItemId: {},
      usageByWorkItemId: {},
    };
    const host = mountSolid(() => (
      <BoardView
        board={board}
        viewMode="board"
        onViewModeChange={vi.fn()}
        canWriteTasks={true}
        onSelectWorkItem={vi.fn()}
        onOpenNewItem={vi.fn()}
        onMutated={vi.fn()}
      />
    ));

    const expectedTitles = [
      "Backlog / Blocked",
      "Awaiting Approval",
      "Specifying",
      "Ready",
      "Active / Waiting",
      "In Review",
      "Quarantined / Done",
    ];
    const desktopTitles = Array.from(host.querySelectorAll("[data-column-id] h2")).map((el) =>
      (el.textContent ?? "").trim()
    );
    expect(desktopTitles).toEqual(expectedTitles);

    const strip = host.querySelector('nav[data-mobile-column-strip="true"]');
    expect(strip).not.toBeNull();
    const mobileTitles = Array.from(strip?.querySelectorAll("button") ?? []).map((button) =>
      (button.querySelector("span")?.textContent ?? "").trim()
    );
    expect(mobileTitles).toEqual(expectedTitles);
  });

  it("renders compact mobile Kanban cards with single badges, hidden secondary fields, and full-card tap target", () => {
    const futureLeaseIso = new Date(Date.now() + 15 * 60_000).toISOString();
    const onSelectWorkItem = vi.fn();
    const project = makeProject();
    const items: WorkItemRecord[] = [
      makeWorkItem({
        id: "wi-compact",
        itemKey: "CORE-69",
        status: "ready",
        priority: 1,
        type: "feature",
        lane: "frontend",
        isBrief: true,
        title: "Make Kanban cards and List view rows compact and scannable on mobile screens",
        activeLeaseActorId: "builder-1",
        leaseExpiresAt: futureLeaseIso,
      }),
    ];
    const board: ProjectBoard = {
      project,
      countsByStatus: makeCountsByStatus({ ready: 1 }),
      items,
      verdictsByWorkItemId: {
        "wi-compact": [
          makeVerdictSummary({
            id: "rv-69",
            workItemId: "wi-compact",
            focus: "code",
            verdict: "pass",
          }),
        ],
      },
      usageByWorkItemId: {
        "wi-compact": {
          runCount: 1,
          turnsUsed: 2,
          inputTokens: 1200,
          outputTokens: 300,
          cachedTokens: 500,
          costUsdUsed: 0.01,
          unpricedRunCount: 0,
          costSources: { reported: 1, estimated: 0, unpriced: 0 },
        },
      },
    };

    const host = mountSolid(() => (
      <BoardView
        board={board}
        viewMode="board"
        onViewModeChange={vi.fn()}
        canWriteTasks={true}
        onSelectWorkItem={onSelectWorkItem}
        onOpenNewItem={vi.fn()}
        onMutated={vi.fn()}
      />
    ));

    const card = host.querySelector('li[data-item-key="CORE-69"]') as HTMLElement | null;
    expect(card).not.toBeNull();
    expect(card?.classList.contains("relative")).toBe(true);
    expect(card?.classList.contains("min-h-11")).toBe(true);

    // Exactly one StatusBadge and one PriorityBadge inside each card
    expect(card?.querySelectorAll("[data-status]")).toHaveLength(1);
    expect(card?.querySelectorAll("[data-priority]")).toHaveLength(1);

    // Title button uses stretched overlay anchored to card <li>, NOT clipped by line-clamp-2
    const titleButton = card?.querySelector(
      'button[data-compact-touch-target="true"]'
    ) as HTMLButtonElement | null;
    expect(titleButton).not.toBeNull();
    expect(titleButton?.classList.contains("relative")).toBe(false);
    expect(titleButton?.classList.contains("line-clamp-2")).toBe(true);
    expect(titleButton?.classList.contains("sm:line-clamp-none")).toBe(true);
    expect(titleButton?.classList.contains("max-sm:after:absolute")).toBe(true);
    expect(titleButton?.classList.contains("max-sm:after:inset-0")).toBe(true);

    // Secondary elements are hidden on mobile (< 640px)
    const gripSvg = card?.querySelector("svg[aria-hidden='true']");
    expect(gripSvg?.closest(".hidden.sm\\:inline-flex")).not.toBeNull();

    const lanePill = Array.from(card?.querySelectorAll("span") ?? []).find(
      (el) => el.textContent === "frontend"
    );
    expect(lanePill?.classList.contains("hidden")).toBe(true);
    expect(lanePill?.classList.contains("sm:inline-flex")).toBe(true);

    const briefPill = Array.from(card?.querySelectorAll("span") ?? []).find(
      (el) => el.textContent === "Brief"
    );
    expect(briefPill?.classList.contains("hidden")).toBe(true);
    expect(briefPill?.classList.contains("sm:inline-flex")).toBe(true);

    const typePill = Array.from(card?.querySelectorAll("span") ?? []).find(
      (el) => el.textContent === "feature"
    );
    expect(typePill?.classList.contains("hidden")).toBe(true);
    expect(typePill?.classList.contains("sm:inline-flex")).toBe(true);

    const verdictPill = card?.querySelector('[data-verdict="pass"]');
    expect(verdictPill?.closest(".hidden.sm\\:block")).not.toBeNull();

    const leaseEl = Array.from(card?.querySelectorAll("*") ?? []).find((el) =>
      el.textContent?.includes("builder-1")
    );
    expect(leaseEl?.closest(".hidden.sm\\:flex")).not.toBeNull();

    const tokenSummary = card?.querySelector('[data-token-summary="true"]');
    expect(tokenSummary?.closest(".hidden.sm\\:flex")).not.toBeNull();

    titleButton?.click();
    expect(onSelectWorkItem).toHaveBeenCalledWith("wi-compact");
  });

  it("renders compact mobile List view markers, touch targets, empty colspan, and scopes opt-in away from other tables", () => {
    const onSelectWorkItem = vi.fn();
    const project = makeProject();
    const item = makeWorkItem({
      id: "wi-list-1",
      itemKey: "CORE-70",
      status: "in_review",
      priority: 2,
      type: "bug",
      lane: "backend",
      isBrief: true,
      title: "Compact mobile list row verification",
    });
    const board: ProjectBoard = {
      project,
      countsByStatus: makeCountsByStatus({ in_review: 1 }),
      items: [item],
      verdictsByWorkItemId: {
        "wi-list-1": [makeVerdictSummary({ id: "rv-70", workItemId: "wi-list-1" })],
      },
      usageByWorkItemId: {},
    };

    const listHost = mountSolid(() => (
      <BoardView
        board={board}
        viewMode="list"
        onViewModeChange={vi.fn()}
        canWriteTasks={true}
        onSelectWorkItem={onSelectWorkItem}
        onOpenNewItem={vi.fn()}
        onMutated={vi.fn()}
      />
    ));

    const table = listHost.querySelector(
      'table[data-responsive-table="true"][data-mobile-compact-list="true"]'
    );
    expect(table).not.toBeNull();

    const row = table?.querySelector("tbody tr");
    expect(row?.querySelector('td[data-label="Title"]')?.getAttribute("data-mobile-slot")).toBe(
      "title"
    );
    expect(row?.querySelector('td[data-label="Status"]')?.getAttribute("data-mobile-slot")).toBe(
      "status"
    );
    expect(row?.querySelector('td[data-label="Priority"]')?.getAttribute("data-mobile-slot")).toBe(
      "priority"
    );

    for (const label of ["Lane", "Type", "Updated", "Verdicts", "Lease / Agent", "Budget"]) {
      expect(
        row?.querySelector(`td[data-label="${label}"]`)?.getAttribute("data-mobile-detail")
      ).toBe("true");
    }

    const briefPill = Array.from(row?.querySelectorAll("span") ?? []).find(
      (el) => el.textContent === "Brief"
    );
    expect(briefPill?.getAttribute("data-mobile-detail")).toBe("true");

    const keyButton = row?.querySelector(
      'th[scope="row"] button[data-compact-touch-target="true"]'
    ) as HTMLButtonElement | null;
    expect(keyButton).not.toBeNull();
    keyButton?.click();
    expect(onSelectWorkItem).toHaveBeenCalledWith("wi-list-1");

    const titleButton = row?.querySelector(
      'td[data-mobile-slot="title"] button[data-row-trigger="true"][data-compact-touch-target="true"]'
    ) as HTMLButtonElement | null;
    expect(titleButton).not.toBeNull();
    expect(titleButton?.classList.contains("relative")).toBe(false);
    titleButton?.click();
    expect(onSelectWorkItem).toHaveBeenCalledTimes(2);
    expect(onSelectWorkItem).toHaveBeenLastCalledWith("wi-list-1");

    cleanupAll();
    const emptyBoard: ProjectBoard = {
      project,
      countsByStatus: makeCountsByStatus(),
      items: [],
      verdictsByWorkItemId: {},
      usageByWorkItemId: {},
    };
    const emptyHost = mountSolid(() => (
      <BoardView
        board={emptyBoard}
        viewMode="list"
        onViewModeChange={vi.fn()}
        canWriteTasks={true}
        onSelectWorkItem={vi.fn()}
        onOpenNewItem={vi.fn()}
        onMutated={vi.fn()}
      />
    ));
    expect(emptyHost.querySelector('tbody td[colspan="10"]')).not.toBeNull();

    cleanupAll();
    const dag: ProjectDag = {
      projectId: project.id,
      nodes: [
        {
          id: item.id,
          itemKey: item.itemKey,
          title: item.title,
          status: item.status,
          priority: item.priority,
          type: item.type,
        },
      ],
      edges: [],
      metrics: {
        layers: { [item.id]: 0 },
        criticalPathIds: [item.id],
        unlockImpact: { [item.id]: 0 },
      },
    };
    const dagHost = mountSolid(() => (
      <DagView dag={dag} onSelectWorkItem={vi.fn()} onMutated={vi.fn()} />
    ));
    const dagTable = dagHost.querySelector('table[data-responsive-table="true"]');
    expect(dagTable).not.toBeNull();
    expect(dagTable?.getAttribute("data-mobile-compact-list")).toBeNull();
  });

  describe("suppressClick timer cleanup", () => {
    function mountSuppressBoard(onSelectWorkItem: (id: string) => void) {
      const project = makeProject();
      const item = makeWorkItem({
        id: "wi-suppress",
        itemKey: "CORE-110",
        title: "Suppress click",
        status: "ready",
      });
      const board: ProjectBoard = {
        project,
        countsByStatus: makeCountsByStatus({ ready: 1 }),
        items: [item],
        verdictsByWorkItemId: {},
        usageByWorkItemId: {},
      };
      const host = document.createElement("div");
      document.body.appendChild(host);
      const dispose = render(
        () => (
          <BoardView
            board={board}
            viewMode="board"
            onViewModeChange={vi.fn()}
            canWriteTasks={true}
            onSelectWorkItem={onSelectWorkItem}
            onOpenNewItem={vi.fn()}
            onMutated={vi.fn()}
          />
        ),
        host
      );
      let disposed = false;
      return {
        host,
        dispose: () => {
          if (disposed) {
            return;
          }
          disposed = true;
          dispose();
          host.remove();
        },
      };
    }

    function pointer(type: string, x: number, y: number): PointerEvent {
      return new PointerEvent(type, {
        bubbles: true,
        cancelable: true,
        clientX: x,
        clientY: y,
        pointerId: 1,
        button: 0,
        pointerType: "mouse",
      });
    }

    function card(host: ParentNode): HTMLElement {
      const el = host.querySelector('[data-item-key="CORE-110"]');
      if (!(el instanceof HTMLElement)) {
        throw new Error("missing draggable card");
      }
      return el;
    }

    function titleButton(host: ParentNode): HTMLButtonElement {
      const button = card(host).querySelector("button");
      if (!(button instanceof HTMLButtonElement)) {
        throw new Error("missing title button");
      }
      return button;
    }

    function activateDrag(host: ParentNode): void {
      card(host).dispatchEvent(pointer("pointerdown", 0, 0));
      window.dispatchEvent(pointer("pointermove", 40, 0));
      flush();
    }

    function stubElementFromPoint(): () => void {
      const original = document.elementFromPoint?.bind(document);
      document.elementFromPoint = () => null;
      return () => {
        if (original) {
          document.elementFromPoint = original;
        }
      };
    }

    function zeroDelayTimerId(setSpy: ReturnType<typeof vi.spyOn>): unknown {
      for (let index = setSpy.mock.calls.length - 1; index >= 0; index -= 1) {
        const delay = setSpy.mock.calls[index]?.[1];
        const result = setSpy.mock.results[index];
        if (delay === 0 && result?.type === "return") {
          return result.value;
        }
      }
      throw new Error("missing zero-delay suppressClick timer");
    }

    it("clears the cancelDrag timeout when BoardView unmounts before it fires", () => {
      vi.useFakeTimers();
      const restoreHitTest = stubElementFromPoint();
      const clearSpy = vi.spyOn(window, "clearTimeout");
      const setSpy = vi.spyOn(window, "setTimeout");
      const mounted = mountSuppressBoard(vi.fn());
      try {
        activateDrag(mounted.host);
        window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
        flush();
        const timerId = zeroDelayTimerId(setSpy);
        mounted.dispose();
        expect(clearSpy).toHaveBeenCalledWith(timerId);
        vi.advanceTimersByTime(0);
      } finally {
        mounted.dispose();
        clearSpy.mockRestore();
        setSpy.mockRestore();
        restoreHitTest();
        vi.useRealTimers();
      }
    });

    it("clears the pointerup timeout when BoardView unmounts before it fires", () => {
      vi.useFakeTimers();
      const restoreHitTest = stubElementFromPoint();
      const clearSpy = vi.spyOn(window, "clearTimeout");
      const setSpy = vi.spyOn(window, "setTimeout");
      const mounted = mountSuppressBoard(vi.fn());
      try {
        activateDrag(mounted.host);
        window.dispatchEvent(pointer("pointerup", 40, 0));
        flush();
        const timerId = zeroDelayTimerId(setSpy);
        mounted.dispose();
        expect(clearSpy).toHaveBeenCalledWith(timerId);
        vi.advanceTimersByTime(0);
      } finally {
        mounted.dispose();
        clearSpy.mockRestore();
        setSpy.mockRestore();
        restoreHitTest();
        vi.useRealTimers();
      }
    });

    it("replaces a pending reset and clears it on click or a new drag", () => {
      vi.useFakeTimers();
      const restoreHitTest = stubElementFromPoint();
      const clearSpy = vi.spyOn(window, "clearTimeout");
      const setSpy = vi.spyOn(window, "setTimeout");
      const onSelectWorkItem = vi.fn();
      const mounted = mountSuppressBoard(onSelectWorkItem);
      try {
        activateDrag(mounted.host);
        window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
        flush();
        const firstId = zeroDelayTimerId(setSpy);

        activateDrag(mounted.host);
        window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
        flush();
        expect(clearSpy).toHaveBeenCalledWith(firstId);
        const secondId = zeroDelayTimerId(setSpy);
        expect(secondId).not.toBe(firstId);

        titleButton(mounted.host).click();
        flush();
        expect(onSelectWorkItem).not.toHaveBeenCalled();
        expect(clearSpy).toHaveBeenCalledWith(secondId);
        vi.advanceTimersByTime(0);
        expect(onSelectWorkItem).not.toHaveBeenCalled();

        activateDrag(mounted.host);
        window.dispatchEvent(pointer("pointerup", 40, 0));
        flush();
        const thirdId = zeroDelayTimerId(setSpy);
        activateDrag(mounted.host);
        expect(clearSpy).toHaveBeenCalledWith(thirdId);
        vi.advanceTimersByTime(0);
        titleButton(mounted.host).click();
        expect(onSelectWorkItem).not.toHaveBeenCalled();

        window.dispatchEvent(pointer("pointerup", 80, 0));
        flush();
        vi.advanceTimersByTime(0);
        titleButton(mounted.host).click();
        expect(onSelectWorkItem).toHaveBeenCalledTimes(1);
        expect(onSelectWorkItem).toHaveBeenCalledWith("wi-suppress");
      } finally {
        mounted.dispose();
        clearSpy.mockRestore();
        setSpy.mockRestore();
        restoreHitTest();
        vi.useRealTimers();
      }
    });
  });
});

describe("AdminTokensView", () => {
  it("renders role cards, token states, read-only mode, and access-denied notice", () => {
    const actors: ActorRecord[] = [
      {
        id: "human-1",
        displayName: "Primary Human",
        role: "human",
        scopes: ["*"],
        isActive: true,
        hasToken: true,
        tokenPrefix: "apm_hum1",
        tokenRotatedAt: "2026-01-01T00:00:00.000Z",
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
      },
      {
        id: "builder-legacy",
        displayName: "Legacy Builder",
        role: "builder_agent",
        scopes: ["tasks:claim"],
        isActive: true,
        hasToken: true,
        tokenPrefix: null,
        tokenRotatedAt: null,
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
      },
      {
        id: "reviewer-none",
        displayName: "Unissued Reviewer",
        role: "reviewer_agent",
        scopes: ["reviews:write"],
        isActive: true,
        hasToken: false,
        tokenPrefix: null,
        tokenRotatedAt: null,
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
      },
    ];

    const writerHost = mountSolid(() => (
      <AdminTokensView
        currentActor={makeActorUser({ scopes: ["actors:read", "actors:write"] })}
        projectKey="CORE"
        backHref="/?project=CORE&tab=board"
        backLabel="Back to CORE Workspace"
        initialActors={actors}
      />
    ));

    const writerText = writerHost.textContent ?? "";
    expect(writerText).toContain("Admin — Role Token Management");
    expect(writerText).toContain("Global");
    expect(writerText).toContain("Back to CORE Workspace");
    expect(writerHost.querySelector('a[href="/?project=CORE&tab=board"]')).not.toBeNull();
    for (const meta of ACTOR_ROLE_METADATA) {
      expect(writerText).toContain(meta.label);
    }
    expect(writerText).toContain("apm_hum1…");
    expect(writerText).toContain("Configured (legacy)");
    expect(writerText).toContain("No token");
    expect(writerText).toContain("New Role Token");
    expect(writerText).toContain("Rotate Token");
    expect(writerText).toContain("Revoke Token");

    const readonlyHost = mountSolid(() => (
      <AdminTokensView
        currentActor={makeActorUser({ scopes: ["actors:read"] })}
        projectKey="CORE"
        initialActors={actors}
      />
    ));

    const readonlyText = readonlyHost.textContent ?? "";
    expect(readonlyText).toContain("Read-only mode");
    expect(readonlyText).not.toContain("New Role Token");
    expect(readonlyText).not.toContain("Rotate Token");
    expect(readonlyText).not.toContain("Revoke Token");

    const deniedHost = mountSolid(() => (
      <AdminTokensView
        currentActor={makeActorUser({ scopes: ["tasks:read"] })}
        projectKey="CORE"
        initialActors={[]}
      />
    ));
    expect(deniedHost.textContent).toContain("Access denied");
    expect(deniedHost.textContent).toContain("actors:read");
  });
});

describe("@xstate/solid v6 integration", () => {
  it("reactively updates rendered DOM when useActor transitions state", async () => {
    const toggleMachine = createMachine({
      id: "toggle",
      initial: "idle",
      states: {
        idle: { on: { NEXT: { target: "active" } } },
        active: { on: { RESET: { target: "idle" } } },
      },
    });

    let sendRef: ((ev: { type: "NEXT" } | { type: "RESET" }) => void) | undefined;

    function ToggleWidget() {
      const [snapshot, send] = useActor(toggleMachine);
      sendRef = send;
      return (
        <div data-state={snapshot.matches("active") ? "active" : "idle"}>
          {snapshot.matches("active") ? "Active State" : "Idle State"}
        </div>
      );
    }

    const host = mountSolid(() => <ToggleWidget />);
    await Promise.resolve();
    flush();
    expect(host.textContent).toContain("Idle State");
    expect(host.querySelector('[data-state="idle"]')).not.toBeNull();

    sendRef?.({ type: "NEXT" });
    flush();
    await Promise.resolve();
    flush();
    expect(host.textContent).toContain("Active State");
    expect(host.querySelector('[data-state="active"]')).not.toBeNull();
  });
});

describe("Shared reactive primitives", () => {
  it("createKeyedStore renders synchronously, retains local writes, and resets when key changes", () => {
    const api = createRoot((dispose) => {
      disposers.push(dispose);
      const [key, setKey] = createSignal("alpha");
      const [prefix, setPrefix] = createSignal("init");

      const [state, setState] = createKeyedStore(key, () => ({
        label: `${prefix()}-${key()}`,
        nested: { count: 0, flag: false },
        touched: {} as Record<string, boolean>,
        tags: ["one"],
      }));

      return { state, setState, setKey, setPrefix };
    });

    expect(api.state.label).toBe("init-alpha");
    expect(api.state.nested.count).toBe(0);
    expect(api.state.touched.name).toBeUndefined();
    expect(api.state.tags).toEqual(["one"]);

    api.setState((draft) => {
      draft.label = "edited";
      draft.nested.count = 42;
      draft.nested.flag = true;
      draft.touched.name = true;
      draft.tags.push("two");
    });
    flush();
    expect(api.state.label).toBe("edited");
    expect(api.state.nested.count).toBe(42);
    expect(api.state.nested.flag).toBe(true);
    expect(api.state.touched.name).toBe(true);
    expect(api.state.tags).toEqual(["one", "two"]);

    // Untracked reads inside createInitial must not reset local edits
    api.setPrefix("ignored");
    flush();
    expect(api.state.label).toBe("edited");
    expect(api.state.nested.count).toBe(42);
    expect(api.state.touched.name).toBe(true);

    // Changing key() synchronously resets all nested fields, records, and arrays
    api.setKey("beta");
    flush();
    expect(api.state.label).toBe("ignored-beta");
    expect(api.state.nested.count).toBe(0);
    expect(api.state.nested.flag).toBe(false);
    expect(api.state.touched.name).toBeUndefined();
    expect(api.state.tags).toEqual(["one"]);
  });

  it("createNowClock ticks only while active and cleans up its interval", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
    const clearIntervalSpy = vi.spyOn(window, "clearInterval");

    const clock = createRoot((dispose) => {
      disposers.push(dispose);
      const [active, setActive] = createSignal(false);
      const nowMs = createNowClock(active, 1000);
      return { nowMs, setActive };
    });
    flush();

    const initial = clock.nowMs();
    vi.advanceTimersByTime(3000);
    flush();
    expect(clock.nowMs()).toBe(initial);

    clock.setActive(true);
    flush();
    const activatedAt = clock.nowMs();
    expect(activatedAt).toBe(Date.parse("2026-01-01T00:00:03.000Z"));

    vi.advanceTimersByTime(2000);
    flush();
    expect(clock.nowMs()).toBe(activatedAt + 2000);

    clock.setActive(false);
    flush();
    expect(clearIntervalSpy).toHaveBeenCalled();
    const pausedAt = clock.nowMs();
    vi.advanceTimersByTime(3000);
    flush();
    expect(clock.nowMs()).toBe(pausedAt);
  });
});

describe("Dialog state management", () => {
  it("NewProjectDialog uppercases key, validates on blur/submit, and resets when closed", () => {
    const [open, setOpen] = createSignal(true);
    mountSolid(() => (
      <NewProjectDialog open={open()} onClose={() => setOpen(false)} onCreated={vi.fn()} />
    ));

    const keyInput = document.body.querySelector('input[placeholder="CORE"]') as HTMLInputElement;
    setInputValue(keyInput, "core_2");
    flush();
    expect(keyInput.value).toBe("CORE_2");

    setInputValue(keyInput, "x");
    keyInput.dispatchEvent(new Event("blur", { bubbles: true }));
    flush();
    expect(document.body.textContent).toContain("Project key must be 2–16 characters.");

    const form = document.body.querySelector("form") as HTMLFormElement;
    form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    flush();
    expect(document.body.querySelector('[role="alert"]')?.textContent).toContain(
      "Project key must be 2–16 characters."
    );

    const cancelBtn = findButtonByText(document.body, "Cancel");
    cancelBtn?.click();
    flush();
    expect(open()).toBe(false);

    setOpen(true);
    flush();
    const reopenedKeyInput = document.body.querySelector(
      'input[placeholder="CORE"]'
    ) as HTMLInputElement;
    expect(reopenedKeyInput.value).toBe("");
    expect(document.body.querySelector('[role="alert"]')).toBeNull();
  });

  it("NewWorkItemDialog toggles blockers, validates required fields, and resets on submit", async () => {
    const existing = [
      makeWorkItem({ id: "wi-10", itemKey: "CORE-10", title: "Prerequisite task" }),
    ];
    const createdItem = makeWorkItem({ id: "wi-11", itemKey: "CORE-11", title: "New task" });
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          command: "create_work_item",
          workItem: createdItem,
          permalink: "http://localhost/tickets/CORE-11",
        }),
        {
          status: 201,
          headers: { "Content-Type": "application/json" },
        }
      )
    );
    vi.stubGlobal("fetch", fetchMock);

    const onCreated = vi.fn();
    const onClose = vi.fn();
    mountSolid(() => (
      <NewWorkItemDialog
        open={true}
        projectId="proj-1"
        repositories={[]}
        existingItems={existing}
        onClose={onClose}
        onCreated={onCreated}
      />
    ));

    const form = document.body.querySelector("form") as HTMLFormElement;
    form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    flush();
    expect(document.body.textContent).toContain("Title and specification markdown are required.");

    const titleInput = document.body.querySelector("input[required]") as HTMLInputElement;
    const specTextarea = document.body.querySelector("textarea[required]") as HTMLTextAreaElement;
    setInputValue(titleInput, "Implement new dashboard");
    setInputValue(specTextarea, "Detailed markdown spec");

    const checkboxes = document.body.querySelectorAll('[role="checkbox"]');
    const blockerCheckbox = checkboxes[1] as HTMLElement;
    blockerCheckbox.click();
    flush();

    form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await vi.waitFor(() => {
      expect(onCreated).toHaveBeenCalledWith(createdItem);
    });
    expect(onClose).toHaveBeenCalled();

    expect(fetchMock).toHaveBeenCalledWith(
      "/api/v1/projects/proj-1/commands",
      expect.objectContaining({ method: "POST" })
    );
    const reqInit = fetchMock.mock.calls[0]?.[1] as RequestInit | undefined;
    expect(reqInit).toBeDefined();
    const bodyJson = JSON.parse(String(reqInit?.body ?? "{}")) as {
      type: string;
      itemType: string;
      title: string;
      blockerIds: string[];
    };
    expect(bodyJson.type).toBe("create_work_item");
    expect(bodyJson.itemType).toBe("feature");
    expect(bodyJson.title).toBe("Implement new dashboard");
    expect(bodyJson.blockerIds).toEqual(["wi-10"]);
    expect(titleInput.value).toBe("");
    expect(specTextarea.value).toBe("");
  });

  it("NewWorkItemDialog offers direct awaiting_spec_approval creation and validates missing acceptance criteria", async () => {
    const createdItem = makeWorkItem({
      id: "wi-12",
      itemKey: "CORE-12",
      title: "Direct spec approval task",
      status: "awaiting_spec_approval",
    });
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          command: "create_work_item",
          workItem: createdItem,
          permalink: "http://localhost/tickets/CORE-12",
        }),
        {
          status: 201,
          headers: { "Content-Type": "application/json" },
        }
      )
    );
    vi.stubGlobal("fetch", fetchMock);

    const onCreated = vi.fn();
    const onClose = vi.fn();
    mountSolid(() => (
      <NewWorkItemDialog
        open={true}
        projectId="proj-1"
        repositories={[]}
        existingItems={[]}
        onClose={onClose}
        onCreated={onCreated}
      />
    ));

    const titleInput = document.body.querySelector(
      'textarea[name="title"], input[name="title"]'
    ) as HTMLInputElement;
    const specTextarea = document.body.querySelector(
      'textarea[name="specMarkdown"]'
    ) as HTMLTextAreaElement;
    const criteriaTextarea = document.body.querySelector(
      'textarea[name="acceptanceCriteria"]'
    ) as HTMLTextAreaElement;
    setInputValue(titleInput, "Direct spec approval task");
    setInputValue(specTextarea, "Complete spec ready for human review");
    flush();

    const statusLabel = Array.from(document.body.querySelectorAll("label")).find(
      (el) => (el.textContent ?? "").trim() === "Initial Status"
    );
    const triggerId = statusLabel?.getAttribute("for");
    const trigger = triggerId ? document.getElementById(triggerId) : null;
    expect(trigger).not.toBeNull();
    (trigger as HTMLElement).click();
    flush();
    const option = await vi.waitFor(() => {
      const found = Array.from(document.body.querySelectorAll('[role="option"]')).find((el) =>
        (el.textContent ?? "").includes("Awaiting Spec Approval")
      );
      expect(found).toBeDefined();
      return found as HTMLElement;
    });
    option.click();
    flush();

    const form = document.body.querySelector("form") as HTMLFormElement;
    form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    flush();
    expect(document.body.querySelector('[role="alert"]')?.textContent).toContain(
      "Awaiting Spec Approval requires at least one acceptance criterion."
    );
    expect(fetchMock).not.toHaveBeenCalled();

    setInputValue(criteriaTextarea, "Human reviews the spec");
    flush();
    form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await vi.waitFor(() => {
      expect(onCreated).toHaveBeenCalledWith(createdItem);
    });

    expect(fetchMock).toHaveBeenCalledWith(
      "/api/v1/projects/proj-1/commands",
      expect.objectContaining({ method: "POST" })
    );
    const reqInit = fetchMock.mock.calls[0]?.[1] as RequestInit | undefined;
    const bodyJson = JSON.parse(String(reqInit?.body ?? "{}")) as {
      type?: string;
      status?: string;
      acceptanceCriteria?: string[];
    };
    expect(bodyJson.type).toBe("create_work_item");
    expect(bodyJson.status).toBe("awaiting_spec_approval");
    expect(bodyJson.acceptanceCriteria).toEqual(["Human reviews the spec"]);
  });

  it("ActorTokenDialog populates from props and resets when switching edited actor", () => {
    const actorA: ActorRecord = {
      id: "actor-a",
      displayName: "Builder Alpha",
      role: "builder_agent",
      scopes: ["tasks:claim", "tasks:read"],
      isActive: true,
      hasToken: true,
      tokenPrefix: "apm_a",
      tokenRotatedAt: null,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    };
    const actorB: ActorRecord = {
      id: "actor-b",
      displayName: "Reviewer Beta",
      role: "reviewer_agent",
      scopes: ["reviews:write"],
      isActive: false,
      hasToken: false,
      tokenPrefix: null,
      tokenRotatedAt: null,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    };

    const [editing, setEditing] = createSignal<ActorRecord>(actorA);
    mountSolid(() => (
      <ActorTokenDialog
        open={true}
        mode="edit"
        editingActor={editing()}
        onClose={vi.fn()}
        onCreated={vi.fn()}
        onUpdated={vi.fn()}
      />
    ));

    const displayNameInput = document.body.querySelector("input[required]") as HTMLInputElement;
    expect(displayNameInput.value).toBe("Builder Alpha");
    expect(document.body.textContent).toContain("Permission Scopes (2 selected)");

    setInputValue(displayNameInput, "Mutated Draft Name");
    flush();
    expect(displayNameInput.value).toBe("Mutated Draft Name");

    setEditing(actorB);
    flush();
    expect(displayNameInput.value).toBe("Reviewer Beta");
    expect(document.body.textContent).toContain("Permission Scopes (1 selected)");
  });

  it("TokenRevealDialog toggles visibility, tracks copy state, and resets on new token", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("navigator", { clipboard: { writeText } });

    const actor = {
      id: "builder-1",
      displayName: "Builder One",
      role: "builder_agent" as const,
      scopes: ["tasks:claim" as const],
      isActive: true,
      hasToken: true,
      tokenPrefix: "apm_1111",
      tokenRotatedAt: null,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    };

    const [revealed, setRevealed] = createSignal<RevealedActorToken>({
      actor,
      token: "apm_secret_first_token",
      mode: "created",
    });

    mountSolid(() => (
      <TokenRevealDialog open={true} revealed={revealed()} projectKey="CORE" onClose={vi.fn()} />
    ));

    const tokenInput = document.body.querySelector(
      'input[aria-label="Plaintext bearer token"]'
    ) as HTMLInputElement;
    expect(tokenInput.type).toBe("text");

    findButtonByText(document.body, "Hide")?.click();
    flush();
    expect(tokenInput.type).toBe("password");

    findButtonByText(document.body, "Copy Token")?.click();
    await vi.waitFor(() => {
      expect(document.body.querySelector('[data-state="copied"]')).not.toBeNull();
    });
    expect(writeText).toHaveBeenCalledWith("apm_secret_first_token");

    setRevealed({ actor, token: "apm_secret_second_token", mode: "rotated" });
    flush();
    expect(tokenInput.type).toBe("text");
    expect(tokenInput.value).toBe("apm_secret_second_token");
    expect(document.body.querySelector('[data-state="copied"]')).toBeNull();
  });
});

describe("View state management", () => {
  it("ProjectSettingsView resets VCS fields on provider switch, toggles secret visibility, validates Add Repo, and confirms removal", () => {
    stubSettingsDeliveries();
    const project = makeProject();
    const providers = makeVcsProviders();
    const vcsSettings: ProjectVcsSettings = {
      projectId: project.id,
      provider: "github",
      enabled: true,
      config: {
        apiBaseUrl: "https://api.github.com",
        appId: "998877",
        defaultInstallationId: 12345,
      },
      secretsStatus: {
        hasPrivateKey: true,
        hasAccessToken: false,
        hasWebhookSecret: true,
      },
      webhookUrl: "https://control.example/webhooks/projects/proj-1/github",
      updatedAt: "2026-01-01T00:00:00.000Z",
    };
    const repos: ProjectRepositoryRecord[] = [
      {
        id: "repo-1",
        projectId: project.id,
        provider: "github",
        owner: "acme",
        repo: "projectz",
        defaultBranch: "main",
        installationId: 12345,
        autoMergeEnabled: true,
      },
    ];

    const host = mountSolid(() => (
      <ProjectSettingsView
        project={project}
        vcsSettings={vcsSettings}
        vcsProviders={providers}
        repositories={repos}
        onMutated={vi.fn()}
      />
    ));

    const generateBtn = findButtonByText(host, "Generate");
    generateBtn?.click();
    flush();
    const webhookSecretInput = host.querySelector(
      'input[name="webhookSecret"]'
    ) as HTMLInputElement;
    expect(webhookSecretInput.type).toBe("text");
    expect(webhookSecretInput.value.length).toBe(64);

    // Switch provider to None and back to GitHub — transient secret input resets
    const noneRadio = host.querySelector('input[type="radio"][value="none"]') as HTMLInputElement;
    noneRadio.checked = true;
    noneRadio.dispatchEvent(new Event("change", { bubbles: true }));
    flush();
    expect(host.textContent).toContain("permanently clears stored configuration");

    const githubRadio = host.querySelector(
      'input[type="radio"][value="github"]'
    ) as HTMLInputElement;
    githubRadio.checked = true;
    githubRadio.dispatchEvent(new Event("change", { bubbles: true }));
    flush();
    const resetSecretInput = host.querySelector('input[name="webhookSecret"]') as HTMLInputElement;
    expect(resetSecretInput.value).toBe("");
    expect(resetSecretInput.type).toBe("password");

    // Add Repository validation + clearing error on input
    const addRepoForm = host.querySelectorAll("form")[1] as HTMLFormElement;
    addRepoForm.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    flush();
    expect(host.textContent).toContain("Repository owner is required.");

    const ownerInput = host.querySelector('input[placeholder="acme"]') as HTMLInputElement;
    setInputValue(ownerInput, "acme");
    flush();
    expect(host.textContent).not.toContain("Repository owner is required.");

    // Remove repository confirmation toggle
    findButtonByText(host, "Remove")?.click();
    flush();
    expect(host.textContent).toContain("Confirm Remove");
    findButtonByText(host, "Cancel")?.click();
    flush();
    expect(host.textContent).not.toContain("Confirm Remove");
  });

  it("AdminTokensView filters by role/search, clears filters, and keeps rotate/revoke confirmations mutually exclusive", () => {
    const actors: ActorRecord[] = [
      {
        id: "builder-1",
        displayName: "Primary Builder",
        role: "builder_agent",
        scopes: ["tasks:claim"],
        isActive: true,
        hasToken: true,
        tokenPrefix: "apm_bld",
        tokenRotatedAt: null,
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
      },
      {
        id: "reviewer-1",
        displayName: "Primary Reviewer",
        role: "reviewer_agent",
        scopes: ["reviews:write"],
        isActive: false,
        hasToken: true,
        tokenPrefix: "apm_rev",
        tokenRotatedAt: null,
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
      },
    ];

    const host = mountSolid(() => (
      <AdminTokensView
        currentActor={makeActorUser({ scopes: ["actors:read", "actors:write"] })}
        projectKey="CORE"
        initialActors={actors}
      />
    ));

    // Mutually exclusive rotate -> revoke confirmation
    findButtonByText(host, "Rotate Token")?.click();
    flush();
    expect(host.textContent).toContain("Confirm Rotate");
    findButtonByText(host, "Revoke Token")?.click();
    flush();
    expect(host.textContent).not.toContain("Confirm Rotate");
    expect(host.textContent).toContain("Confirm Revoke");

    // Search filter + Clear Filters
    const searchInput = host.querySelector(
      'input[aria-label="Filter actors and tokens"]'
    ) as HTMLInputElement;
    setInputValue(searchInput, "Primary Reviewer");
    flush();
    expect(host.textContent).toContain("reviewer-1");
    expect(host.textContent).not.toContain("builder-1");

    setInputValue(searchInput, "nonexistent-actor");
    flush();
    expect(host.textContent).toContain("No actors match the current filter.");
    findButtonByText(host, "Clear Filters")?.click();
    flush();
    expect(host.textContent).toContain("builder-1");
    expect(host.textContent).toContain("reviewer-1");
  });

  it("BoardView filters items by search query and toggles list column sort", () => {
    const project = makeProject();
    const board: ProjectBoard = {
      project,
      countsByStatus: makeCountsByStatus({ ready: 2 }),
      items: [
        makeWorkItem({ id: "wi-1", itemKey: "CORE-1", title: "Alpha auth flow", priority: 2 }),
        makeWorkItem({ id: "wi-2", itemKey: "CORE-2", title: "Beta metrics view", priority: 1 }),
      ],
      verdictsByWorkItemId: {},
      usageByWorkItemId: {},
    };

    const host = mountSolid(() => (
      <BoardView
        board={board}
        viewMode="list"
        onViewModeChange={vi.fn()}
        canWriteTasks={true}
        onSelectWorkItem={vi.fn()}
        onOpenNewItem={vi.fn()}
        onMutated={vi.fn()}
      />
    ));

    const sortKeyBtn = findButtonByText(host, "Key");
    expect(sortKeyBtn?.getAttribute("data-sorted")).toBe("false");
    sortKeyBtn?.click();
    flush();
    expect(sortKeyBtn?.getAttribute("data-sorted")).toBe("true");
    expect(sortKeyBtn?.closest("th")?.getAttribute("aria-sort")).toBe("ascending");

    sortKeyBtn?.click();
    flush();
    expect(sortKeyBtn?.closest("th")?.getAttribute("aria-sort")).toBe("descending");

    const searchInput = host.querySelector('input[type="search"]') as HTMLInputElement;
    setInputValue(searchInput, "Beta");
    flush();
    expect(host.textContent).toContain("CORE-2");
    expect(host.textContent).not.toContain("CORE-1");
  });

  it("DagView shows validation alert when submitting without selecting blocker and blocked items", () => {
    const dag: ProjectDag = {
      projectId: "proj-1",
      nodes: [
        {
          id: "wi-1",
          itemKey: "CORE-1",
          title: "First item",
          status: "ready",
          priority: 1,
          type: "feature",
        },
        {
          id: "wi-2",
          itemKey: "CORE-2",
          title: "Second item",
          status: "blocked",
          priority: 1,
          type: "feature",
        },
      ],
      edges: [],
      metrics: {
        layers: { "wi-1": 0, "wi-2": 1 },
        criticalPathIds: ["wi-1", "wi-2"],
        unlockImpact: { "wi-1": 1, "wi-2": 0 },
      },
    };

    const host = mountSolid(() => (
      <DagView dag={dag} onSelectWorkItem={vi.fn()} onMutated={vi.fn()} />
    ));

    const form = host.querySelector("form") as HTMLFormElement;
    form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    flush();
    expect(host.querySelector('[role="alert"]')?.textContent).toContain(
      "Select both a blocker item and a blocked item."
    );
  });

  function makeDagFixture(): ProjectDag {
    return {
      projectId: "proj-1",
      nodes: [
        {
          id: "wi-1",
          itemKey: "CORE-1",
          title: "First item",
          status: "ready",
          priority: 1,
          type: "feature",
        },
        {
          id: "wi-2",
          itemKey: "CORE-2",
          title: "Second item",
          status: "blocked",
          priority: 1,
          type: "feature",
        },
        {
          id: "wi-3",
          itemKey: "CORE-3",
          title: "Parallel item",
          status: "ready",
          priority: 2,
          type: "feature",
        },
      ],
      edges: [
        { blockerId: "wi-1", blockedId: "wi-2" },
        { blockerId: "wi-1", blockedId: "wi-3" },
      ],
      metrics: {
        layers: { "wi-1": 0, "wi-2": 1, "wi-3": 1 },
        criticalPathIds: ["wi-1", "wi-2"],
        unlockImpact: { "wi-1": 2, "wi-2": 0, "wi-3": 0 },
      },
    };
  }

  it("DagView exposes interactive SVG nodes using role=group with labelled title and description", () => {
    const dag = makeDagFixture();
    const host = mountSolid(() => (
      <DagView dag={dag} onSelectWorkItem={vi.fn()} onMutated={vi.fn()} />
    ));

    const svg = host.querySelector("svg");
    expect(svg).not.toBeNull();
    expect(svg?.getAttribute("role")).toBe("group");
    expect(svg?.getAttribute("role")).not.toBe("img");

    const titleId = svg?.getAttribute("aria-labelledby");
    const descId = svg?.getAttribute("aria-describedby");
    expect(titleId).toBeTruthy();
    expect(descId).toBeTruthy();

    const title = svg?.querySelector("title");
    const desc = svg?.querySelector("desc");
    expect(title?.getAttribute("id")).toBe(titleId);
    expect(title?.textContent).toBe("Project dependency graph");
    expect(desc?.getAttribute("id")).toBe(descId);
    expect(desc?.textContent).toContain("3 work items");
    expect(desc?.textContent).toContain("2 blocking edges");

    const nodeButtons = svg?.querySelectorAll('g[role="button"][tabindex="0"]') ?? [];
    expect(nodeButtons.length).toBe(3);
  });

  it("DagView scopes arrow marker IDs per instance without collisions", () => {
    const dag = makeDagFixture();
    const hostA = mountSolid(() => (
      <DagView dag={dag} onSelectWorkItem={vi.fn()} onMutated={vi.fn()} />
    ));
    const hostB = mountSolid(() => (
      <DagView dag={dag} onSelectWorkItem={vi.fn()} onMutated={vi.fn()} />
    ));

    const svgs = [hostA.querySelector("svg"), hostB.querySelector("svg")];
    const allMarkerIds: string[] = [];

    for (const svg of svgs) {
      expect(svg).not.toBeNull();
      const markers = Array.from(svg?.querySelectorAll("defs marker") ?? []);
      expect(markers.length).toBe(2);

      const markerIds = markers.map((marker) => marker.getAttribute("id") ?? "");
      for (const id of markerIds) {
        expect(id).toBeTruthy();
        allMarkerIds.push(id);
      }

      const edgePaths = Array.from(svg?.querySelectorAll("path[marker-end]") ?? []);
      expect(edgePaths.length).toBe(2);

      const referencedIds = new Set<string>();
      const criticalEdges = edgePaths.filter(
        (path) => path.getAttribute("stroke") === "var(--accent)"
      );
      const normalEdges = edgePaths.filter(
        (path) => path.getAttribute("stroke") === "var(--border-strong)"
      );
      expect(criticalEdges.length).toBe(1);
      expect(normalEdges.length).toBe(1);

      for (const path of edgePaths) {
        const markerEnd = path.getAttribute("marker-end") ?? "";
        const match = /^url\(#(.+)\)$/.exec(markerEnd);
        expect(match).not.toBeNull();
        const refId = match?.[1] ?? "";
        expect(markerIds).toContain(refId);
        referencedIds.add(refId);
      }
      expect(referencedIds.size).toBe(2);
    }

    expect(allMarkerIds.length).toBe(4);
    expect(new Set(allMarkerIds).size).toBe(4);
  });

  it("DagView renders distinct focus-visible ring and halo for normal and critical-path nodes", () => {
    const dag = makeDagFixture();
    const host = mountSolid(() => (
      <DagView dag={dag} onSelectWorkItem={vi.fn()} onMutated={vi.fn()} />
    ));

    const nodes = Array.from(host.querySelectorAll('svg g[role="button"]'));
    const criticalNode = nodes.find((g) => g.getAttribute("aria-label")?.startsWith("CORE-1:"));
    const normalNode = nodes.find((g) => g.getAttribute("aria-label")?.startsWith("CORE-3:"));
    expect(criticalNode).toBeDefined();
    expect(normalNode).toBeDefined();

    for (const [node, isCritical] of [
      [criticalNode, true],
      [normalNode, false],
    ] as const) {
      const cls = node?.getAttribute("class") ?? "";
      expect(cls).toContain("dag-node");
      expect(cls).toContain("focus:outline-none");
      expect(cls).toContain("[&:hover_.dag-node-box]:stroke-accent");
      expect(cls).toContain("[&:focus-visible_.dag-node-focus-halo]:opacity-100");
      expect(cls).toContain("[&:focus-visible_.dag-node-focus-ring]:opacity-100");
      expect(cls).not.toContain("rect:first-child");

      const halo = node?.querySelector(".dag-node-focus-halo");
      const ring = node?.querySelector(".dag-node-focus-ring");
      const box = node?.querySelector(".dag-node-box");
      expect(halo).not.toBeNull();
      expect(ring).not.toBeNull();
      expect(box).not.toBeNull();

      const haloCls = halo?.getAttribute("class") ?? "";
      expect(haloCls).toContain("opacity-0");
      expect(haloCls).toContain("pointer-events-none");
      expect(halo?.getAttribute("stroke")).toBe("var(--bg-surface)");
      expect(halo?.getAttribute("aria-hidden")).toBe("true");

      const ringCls = ring?.getAttribute("class") ?? "";
      expect(ringCls).toContain("opacity-0");
      expect(ringCls).toContain("pointer-events-none");
      expect(ringCls).toContain("forced-colors:stroke-[Highlight]");
      expect(ring?.getAttribute("stroke")).toBe("var(--text-primary)");
      expect(ring?.getAttribute("aria-hidden")).toBe("true");

      if (isCritical) {
        expect(box?.getAttribute("stroke")).toBe("var(--accent)");
        expect(ring?.getAttribute("stroke")).not.toBe(box?.getAttribute("stroke"));
      }
    }
  });

  it("DagView activates nodes on Enter and Space keys", () => {
    const dag = makeDagFixture();
    const onSelectWorkItem = vi.fn();
    const host = mountSolid(() => (
      <DagView dag={dag} onSelectWorkItem={onSelectWorkItem} onMutated={vi.fn()} />
    ));

    const node = Array.from(host.querySelectorAll('svg g[role="button"]')).find((g) =>
      g.getAttribute("aria-label")?.startsWith("CORE-1:")
    );
    expect(node).toBeDefined();

    const enterEvent = new KeyboardEvent("keydown", {
      key: "Enter",
      bubbles: true,
      cancelable: true,
    });
    node?.dispatchEvent(enterEvent);
    expect(enterEvent.defaultPrevented).toBe(true);
    expect(onSelectWorkItem).toHaveBeenCalledTimes(1);
    expect(onSelectWorkItem).toHaveBeenLastCalledWith("wi-1");

    const spaceDown = new KeyboardEvent("keydown", {
      key: " ",
      bubbles: true,
      cancelable: true,
    });
    node?.dispatchEvent(spaceDown);
    expect(spaceDown.defaultPrevented).toBe(true);
    expect(onSelectWorkItem).toHaveBeenCalledTimes(1);

    const spaceUp = new KeyboardEvent("keyup", {
      key: " ",
      bubbles: true,
      cancelable: true,
    });
    node?.dispatchEvent(spaceUp);
    expect(spaceUp.defaultPrevented).toBe(true);
    expect(onSelectWorkItem).toHaveBeenCalledTimes(2);
    expect(onSelectWorkItem).toHaveBeenLastCalledWith("wi-1");
  });

  it("InboxView uses an email-style list on the left and mounts only the selected item", () => {
    const specItem = makeWorkItem({
      id: "wi-spec",
      itemKey: "CORE-S",
      title: "Spec waiting",
      status: "awaiting_spec_approval",
      specMarkdown: "Ship the inbox split.\nSecond line stays out of the snippet.",
      acceptanceCriteria: ["List is on the left"],
    });
    const inbox: ProjectInbox = {
      projectId: "proj-1",
      trustBoundaryGlobs: [],
      pendingGates: [
        {
          id: "gate-1",
          workItemId: "wi-1",
          itemKey: "CORE-1",
          workItemTitle: "First gated item",
          gateType: "trust_boundary",
          status: "pending",
          reason: "Touched auth",
          requestedBy: "builder-1",
          decidedBy: null,
          decisionNote: null,
          decidedAt: null,
          createdAt: "2026-01-01T00:00:00.000Z",
        },
        {
          id: "gate-1b",
          workItemId: "wi-1",
          itemKey: "CORE-1",
          workItemTitle: "First gated item",
          gateType: "budget_override",
          status: "pending",
          reason: "Second gate reason stays off the row",
          requestedBy: "builder-1",
          decidedBy: null,
          decisionNote: null,
          decidedAt: null,
          createdAt: "2026-01-01T00:00:01.000Z",
        },
        {
          id: "gate-2",
          workItemId: "wi-2",
          itemKey: "CORE-2",
          workItemTitle: "Second gated item",
          gateType: "trust_boundary",
          status: "pending",
          reason: "Touched migrations",
          requestedBy: "builder-2",
          decidedBy: null,
          decisionNote: null,
          decidedAt: null,
          createdAt: "2026-01-01T00:00:02.000Z",
        },
      ],
      awaitingSpecApprovalItems: [specItem],
      quarantinedItems: [
        makeWorkItem({
          id: "wi-3",
          itemKey: "CORE-3",
          title: "Quarantined item",
          status: "quarantined",
        }),
      ],
      verdictsByWorkItemId: {},
    };

    const onSelectWorkItem = vi.fn();
    const host = mountSolid(() => (
      <InboxView
        inbox={inbox}
        refreshNonce={-1}
        onSelectWorkItem={onSelectWorkItem}
        onMutated={vi.fn()}
      />
    ));

    const panes = host.querySelectorAll("[data-inbox-pane]");
    expect(Array.from(panes).map((pane) => pane.getAttribute("data-inbox-pane"))).toEqual([
      "list",
      "reading",
    ]);
    expect(panes[0]?.parentElement?.className).toContain(
      "lg:grid-cols-[minmax(16rem,22rem)_minmax(0,1fr)]"
    );
    expect(panes[0]?.className).toContain("lg:max-h-[calc(100dvh-8rem)]");
    expect(panes[1]?.className).toContain("max-lg:hidden");
    expect(host.querySelector('[role="listbox"]')?.getAttribute("aria-label")).toBe(
      "Approval inbox"
    );

    const options = () => inboxOptions(host);
    expect(options().map((option) => option.textContent)).toEqual([
      expect.stringContaining("CORE-1"),
      expect.stringContaining("CORE-2"),
      expect.stringContaining("CORE-S"),
      expect.stringContaining("CORE-3"),
    ]);
    expect(options()[0]?.textContent).toContain("trust_boundary");
    expect(options()[0]?.textContent).toContain("budget_override");
    expect(options()[0]?.textContent).toContain("Touched auth");
    expect(options()[0]?.textContent).not.toContain("Second gate reason");
    expect(options()[2]?.textContent).toContain("Spec");
    expect(options()[2]?.textContent).toContain("Ship the inbox split.");
    expect(options()[3]?.textContent).toContain("Quarantine");
    expect(options()[3]?.textContent).toContain("Quarantined");

    expect(options()[0]?.getAttribute("aria-selected")).toBe("true");
    expect(options()[0]?.tabIndex).toBe(0);
    expect(
      options()
        .slice(1)
        .every((option) => option.getAttribute("aria-selected") === "false")
    ).toBe(true);
    expect(
      options()
        .slice(1)
        .every((option) => option.tabIndex === -1)
    ).toBe(true);
    expect(host.querySelectorAll('article[data-kind="approval"]')).toHaveLength(2);
    expect(host.querySelector('[data-kind="spec-approval"]')).toBeNull();
    expect(findButtonByText(host, "Open ticket")).toBeDefined();
    expect(
      Array.from(host.querySelectorAll("button")).filter((button) =>
        (button.textContent ?? "").includes("Open ticket")
      )
    ).toHaveLength(1);

    const pressArrow = (key: "ArrowDown" | "ArrowUp") => {
      const selected = options().find((option) => option.getAttribute("aria-selected") === "true");
      selected?.focus();
      selected?.dispatchEvent(
        new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true })
      );
      flush();
    };

    pressArrow("ArrowDown");
    expect(options()[1]?.getAttribute("aria-selected")).toBe("true");
    expect(options()[0]?.getAttribute("aria-selected")).toBe("false");
    expect(options()[1]?.tabIndex).toBe(0);
    expect(host.querySelectorAll('article[data-kind="approval"]')).toHaveLength(1);
    expect(host.textContent).toContain("Touched migrations");

    pressArrow("ArrowDown");
    pressArrow("ArrowDown");
    expect(options()[3]?.getAttribute("aria-selected")).toBe("true");
    pressArrow("ArrowDown");
    expect(options()[3]?.getAttribute("aria-selected")).toBe("true");
    pressArrow("ArrowUp");
    expect(options()[2]?.getAttribute("aria-selected")).toBe("true");

    selectInboxOption(host, "CORE-S");
    expect(host.querySelector('[data-kind="spec-approval"]')).not.toBeNull();
    expect(host.querySelector('[data-action="inbox-back"]')).not.toBeNull();
    expect(panes[0]?.className).toContain("max-lg:hidden");

    findButtonByText(host, "Back to inbox")?.click();
    flush();
    expect(panes[0]?.className).not.toContain("max-lg:hidden");
    expect(document.activeElement).toBe(options()[2]);
    expect(options()[2]?.getAttribute("aria-selected")).toBe("true");

    findButtonByText(host, "Open ticket")?.click();
    expect(onSelectWorkItem).toHaveBeenCalledWith("wi-spec");

    const emptyHost = mountSolid(() => (
      <InboxView
        inbox={{
          projectId: "proj-1",
          trustBoundaryGlobs: [],
          pendingGates: [],
          quarantinedItems: [],
          awaitingSpecApprovalItems: [],
          verdictsByWorkItemId: {},
        }}
        refreshNonce={-1}
        onSelectWorkItem={vi.fn()}
        onMutated={vi.fn()}
      />
    ));
    expect(emptyHost.textContent).toContain("Inbox Clear");
    expect(emptyHost.querySelector("[data-inbox-pane]")).toBeNull();
  });

  it("InboxView renders spec markdown and acceptance criteria markdown in detail panes", async () => {
    const gateItem = makeWorkItem({
      id: "wi-gate-md",
      itemKey: "CORE-10",
      status: "awaiting_human_approval",
      title: "Gate item with markdown criteria",
      acceptanceCriteria: [
        "Verify `npm run check` passes and **all** [docs](https://example.com) match",
      ],
    });
    const specItem = makeWorkItem({
      id: "wi-spec-md",
      itemKey: "CORE-11",
      status: "awaiting_spec_approval",
      title: "Spec item with markdown",
      specMarkdown: [
        "# Overview",
        "",
        "Implement **markdown** rendering with `MarkdownView`.",
        "",
        "- First bullet",
      ].join("\n"),
      acceptanceCriteria: [
        "Render `specMarkdown` as **formatted** HTML",
        "Render [links](https://example.com/spec) safely",
      ],
    });

    const project = makeProject();
    const gateDetail = makeWorkItemDetail(gateItem, project);
    const specDetail = makeWorkItemDetail(specItem, project);

    vi.stubGlobal(
      "fetch",
      vi.fn().mockImplementation((input: string | URL) => {
        const url = String(input);
        if (url.endsWith("/api/v1/work-items/wi-gate-md")) {
          return Promise.resolve(
            new Response(JSON.stringify(gateDetail), {
              status: 200,
              headers: { "Content-Type": "application/json" },
            })
          );
        }
        if (url.endsWith("/api/v1/work-items/wi-spec-md")) {
          return Promise.resolve(
            new Response(JSON.stringify(specDetail), {
              status: 200,
              headers: { "Content-Type": "application/json" },
            })
          );
        }
        return Promise.reject(new Error(`Unexpected fetch URL: ${url}`));
      })
    );

    const inbox: ProjectInbox = {
      projectId: "proj-1",
      trustBoundaryGlobs: [],
      pendingGates: [
        {
          id: "gate-md",
          workItemId: "wi-gate-md",
          itemKey: "CORE-10",
          workItemTitle: "Gate item with markdown criteria",
          gateType: "trust_boundary",
          status: "pending",
          reason: "Touched auth",
          requestedBy: "builder-1",
          createdAt: "2026-04-01T00:00:00.000Z",
          decidedAt: null,
          decidedBy: null,
          decisionNote: null,
        },
      ],
      quarantinedItems: [],
      awaitingSpecApprovalItems: [specItem],
      verdictsByWorkItemId: {},
    };

    const host = mountSolid(() => (
      <InboxView inbox={inbox} refreshNonce={0} onSelectWorkItem={vi.fn()} onMutated={vi.fn()} />
    ));

    await vi.waitFor(() => {
      expect(
        host.querySelector('article[data-kind="approval"] tbody th[scope="row"]')
      ).not.toBeNull();
    });

    const gateCriterionCell = host.querySelector(
      'article[data-kind="approval"] tbody th[scope="row"]'
    );
    expect(gateCriterionCell?.querySelector("code")?.textContent).toBe("npm run check");
    expect(gateCriterionCell?.querySelector("strong")?.textContent).toBe("all");
    expect(gateCriterionCell?.querySelector('a[href="https://example.com"]')?.textContent).toBe(
      "docs"
    );

    selectInboxOption(host, "CORE-11");
    await vi.waitFor(() => {
      expect(host.querySelector('article[data-kind="spec-approval"]')).not.toBeNull();
    });

    const specArticle = host.querySelector('article[data-kind="spec-approval"]');
    expect(specArticle).not.toBeNull();
    expect(
      Array.from(specArticle?.querySelectorAll("h2") ?? []).map((el) => el.textContent)
    ).toContain("Overview");
    expect(specArticle?.innerHTML).toContain("<strong>markdown</strong>");
    expect(specArticle?.innerHTML).toContain("<code>MarkdownView</code>");
    expect(specArticle?.innerHTML).not.toContain("# Overview");

    const criteriaItems = specArticle?.querySelectorAll("ul > li") ?? [];
    const criteriaHtml = Array.from(criteriaItems)
      .map((el) => el.innerHTML)
      .join("\n");
    expect(criteriaHtml).toContain("<code>specMarkdown</code>");
    expect(criteriaHtml).toContain("<strong>formatted</strong>");
    expect(criteriaHtml).toContain('href="https://example.com/spec"');
  });

  it("InboxView maintains independent per-gate notes and per-item quarantine budget drafts", () => {
    const inbox: ProjectInbox = {
      projectId: "proj-1",
      trustBoundaryGlobs: [],
      pendingGates: [
        {
          id: "gate-1",
          workItemId: "wi-1",
          itemKey: "CORE-1",
          workItemTitle: "First gated item",
          gateType: "trust_boundary",
          status: "pending",
          reason: "Touched auth",
          requestedBy: "builder-1",
          decidedBy: null,
          decisionNote: null,
          decidedAt: null,
          createdAt: "2026-01-01T00:00:00.000Z",
        },
        {
          id: "gate-2",
          workItemId: "wi-2",
          itemKey: "CORE-2",
          workItemTitle: "Second gated item",
          gateType: "trust_boundary",
          status: "pending",
          reason: "Touched migrations",
          requestedBy: "builder-2",
          decidedBy: null,
          decisionNote: null,
          decidedAt: null,
          createdAt: "2026-01-01T00:00:00.000Z",
        },
      ],
      quarantinedItems: [
        makeWorkItem({
          id: "wi-3",
          itemKey: "CORE-3",
          title: "Quarantined item",
          status: "quarantined",
          turnsUsed: 20,
          costUsdUsed: 4.0,
        }),
      ],
      awaitingSpecApprovalItems: [],
      verdictsByWorkItemId: {},
    };

    const host = mountSolid(() => (
      <InboxView inbox={inbox} refreshNonce={-1} onSelectWorkItem={vi.fn()} onMutated={vi.fn()} />
    ));

    const noteInput = () =>
      host.querySelector(
        'input[placeholder="Optional approval or change-request rationale"]'
      ) as HTMLInputElement;
    expect(noteInput()).toBeTruthy();
    setInputValue(noteInput(), "Note for gate 1");
    flush();
    expect(noteInput().value).toBe("Note for gate 1");

    selectInboxOption(host, "CORE-2");
    expect(noteInput()).toBeTruthy();
    setInputValue(noteInput(), "Note for gate 2");
    flush();
    expect(noteInput().value).toBe("Note for gate 2");

    selectInboxOption(host, "CORE-1");
    expect(noteInput().value).toBe("Note for gate 1");

    selectInboxOption(host, "CORE-3");
    const numberInputs = host.querySelectorAll('input[type="number"]');
    expect(numberInputs.length).toBe(4);
    setInputValue(numberInputs[0] as HTMLInputElement, "6");
    setInputValue(numberInputs[1] as HTMLInputElement, "5");
    setInputValue(numberInputs[2] as HTMLInputElement, "120");
    setInputValue(numberInputs[3] as HTMLInputElement, "15.50");
    flush();
    expect((numberInputs[0] as HTMLInputElement).value).toBe("6");
    expect((numberInputs[1] as HTMLInputElement).value).toBe("5");
    expect((numberInputs[2] as HTMLInputElement).value).toBe("120");
    expect((numberInputs[3] as HTMLInputElement).value).toBe("15.50");
  });

  it("InboxView isolates per-item detail fetch failures without blocking healthy cards or showing a top-level alert", async () => {
    const project = makeProject();
    const healthyItem = makeWorkItem({
      id: "wi-2",
      itemKey: "CORE-2",
      title: "Healthy gated item",
      status: "awaiting_human_approval",
    });
    const healthyDetail = makeWorkItemDetail(healthyItem, project);
    healthyDetail.pullRequests = [
      {
        id: "pr-2",
        workItemId: "wi-2",
        repoId: "repo-1",
        prNumber: 22,
        prUrl: "https://example.com/org/repo/pull/22",
        branchName: "feat/healthy-pr",
        headSha: "1234567890abcdef",
        prState: "open",
        ciStatus: "success",
        verificationR2Key: null,
        lastSyncedAt: "2026-01-01T00:00:00.000Z",
      },
    ];

    const inbox: ProjectInbox = {
      projectId: project.id,
      trustBoundaryGlobs: [],
      pendingGates: [
        {
          id: "gate-1",
          workItemId: "wi-1",
          itemKey: "CORE-1",
          workItemTitle: "Failing gated item",
          gateType: "trust_boundary",
          status: "pending",
          reason: "Touched auth",
          requestedBy: "builder-1",
          decidedBy: null,
          decisionNote: null,
          decidedAt: null,
          createdAt: "2026-01-01T00:00:00.000Z",
        },
        {
          id: "gate-2",
          workItemId: "wi-2",
          itemKey: "CORE-2",
          workItemTitle: "Healthy gated item",
          gateType: "trust_boundary",
          status: "pending",
          reason: "Touched schema",
          requestedBy: "builder-2",
          decidedBy: null,
          decisionNote: null,
          decidedAt: null,
          createdAt: "2026-01-01T00:00:00.000Z",
        },
      ],
      quarantinedItems: [
        makeWorkItem({
          id: "wi-3",
          itemKey: "CORE-3",
          title: "Failing quarantined item",
          status: "quarantined",
          turnsUsed: 20,
          costUsdUsed: 4.0,
        }),
      ],
      awaitingSpecApprovalItems: [],
      verdictsByWorkItemId: {},
    };

    vi.stubGlobal(
      "fetch",
      vi.fn().mockImplementation((input: string | URL) => {
        const url = String(input);
        if (url.endsWith("/api/v1/work-items/wi-1")) {
          return Promise.resolve(
            new Response(
              JSON.stringify({ error: { code: "INTERNAL", message: "Upstream DB timeout" } }),
              { status: 500, headers: { "Content-Type": "application/json" } }
            )
          );
        }
        if (url.endsWith("/api/v1/work-items/wi-2")) {
          return Promise.resolve(
            new Response(JSON.stringify(healthyDetail), {
              status: 200,
              headers: { "Content-Type": "application/json" },
            })
          );
        }
        if (url.endsWith("/api/v1/work-items/wi-3")) {
          return Promise.resolve(
            new Response(
              JSON.stringify({
                error: { code: "INTERNAL", message: "Quarantine detail unavailable" },
              }),
              { status: 500, headers: { "Content-Type": "application/json" } }
            )
          );
        }
        return Promise.reject(new Error(`Unexpected fetch URL: ${url}`));
      })
    );

    const host = mountSolid(() => (
      <InboxView inbox={inbox} refreshNonce={0} onSelectWorkItem={vi.fn()} onMutated={vi.fn()} />
    ));

    const readingPane = () => host.querySelector('[data-inbox-pane="reading"]') as HTMLElement;

    await vi.waitFor(() => {
      expect(readingPane().textContent).toContain("Upstream DB timeout");
    });

    const failingGateCard = host.querySelector(
      'article[aria-labelledby="gate-title-gate-1"]'
    ) as HTMLElement;
    expect(failingGateCard).not.toBeNull();
    expect(host.querySelector('article[aria-labelledby="gate-title-gate-2"]')).toBeNull();

    const failingAlerts = Array.from(readingPane().querySelectorAll('[role="alert"]'));
    expect(failingAlerts).toHaveLength(1);
    expect(failingAlerts[0]?.getAttribute("data-tone")).toBe("error");
    expect(failingAlerts[0]?.textContent).toContain(
      "Failed to load ticket details: Upstream DB timeout"
    );
    expect(failingGateCard.textContent).not.toContain(
      "No R2 verification packet attached to this gate."
    );
    expect(failingAlerts[0]?.closest("article")).toBeNull();

    selectInboxOption(host, "CORE-2");
    await vi.waitFor(() => {
      expect(readingPane().textContent).toContain("feat/healthy-pr");
    });
    const healthyGateCard = host.querySelector(
      'article[aria-labelledby="gate-title-gate-2"]'
    ) as HTMLElement;
    expect(healthyGateCard.textContent).toContain("feat/healthy-pr");
    expect(readingPane().querySelector('[role="alert"]')).toBeNull();
    expect(host.textContent).not.toContain("Upstream DB timeout");

    selectInboxOption(host, "CORE-3");
    await vi.waitFor(() => {
      expect(readingPane().textContent).toContain("Quarantine detail unavailable");
    });
    const quarantineAlerts = Array.from(readingPane().querySelectorAll('[role="alert"]'));
    expect(quarantineAlerts).toHaveLength(1);
    expect(quarantineAlerts[0]?.getAttribute("data-tone")).toBe("error");
    expect(quarantineAlerts[0]?.textContent).toContain(
      "Failed to load ticket details: Quarantine detail unavailable"
    );
    expect(quarantineAlerts[0]?.closest('[data-inbox-pane="reading"]')).toBe(readingPane());
  });

  it("InboxView shows spec-approval detail load errors inline and gates spec actions on canDecideSpecs", async () => {
    const project = makeProject();
    const failingSpec = makeWorkItem({
      id: "wi-spec-fail",
      itemKey: "CORE-31",
      title: "Failing spec approval",
      status: "awaiting_spec_approval",
      specMarkdown: "## Plan\nShip with inline error handling.",
      acceptanceCriteria: ["Fail closed on detail errors"],
    });
    const healthySpec = makeWorkItem({
      id: "wi-spec-ok",
      itemKey: "CORE-32",
      title: "Healthy spec approval",
      status: "awaiting_spec_approval",
      specMarkdown: "## Plan\nShip cleanly.",
      acceptanceCriteria: ["Approve when complete"],
    });
    const healthyDetail = makeWorkItemDetail(healthySpec, project);
    const inbox: ProjectInbox = {
      projectId: project.id,
      trustBoundaryGlobs: [],
      pendingGates: [],
      quarantinedItems: [],
      awaitingSpecApprovalItems: [failingSpec, healthySpec],
      verdictsByWorkItemId: {},
    };

    vi.stubGlobal(
      "fetch",
      vi.fn().mockImplementation((input: string | URL) => {
        const url = String(input);
        if (url.endsWith("/api/v1/work-items/wi-spec-fail")) {
          return Promise.resolve(
            new Response(
              JSON.stringify({ error: { code: "INTERNAL", message: "Spec detail unavailable" } }),
              { status: 500, headers: { "Content-Type": "application/json" } }
            )
          );
        }
        if (url.endsWith("/api/v1/work-items/wi-spec-ok")) {
          return Promise.resolve(
            new Response(JSON.stringify(healthyDetail), {
              status: 200,
              headers: { "Content-Type": "application/json" },
            })
          );
        }
        return Promise.reject(new Error(`Unexpected fetch URL: ${url}`));
      })
    );

    const host = mountSolid(() => (
      <InboxView
        inbox={inbox}
        refreshNonce={0}
        canDecideSpecs={true}
        onSelectWorkItem={vi.fn()}
        onMutated={vi.fn()}
      />
    ));

    const readingPane = () => host.querySelector('[data-inbox-pane="reading"]') as HTMLElement;
    await vi.waitFor(() => {
      expect(readingPane().textContent).toContain("Spec detail unavailable");
    });

    const failingArticle = host.querySelector('article[data-kind="spec-approval"]') as HTMLElement;
    expect(failingArticle).not.toBeNull();
    expect(failingArticle.textContent).toContain("Failing spec approval");
    const failingAlerts = Array.from(readingPane().querySelectorAll('[role="alert"]'));
    expect(failingAlerts).toHaveLength(1);
    expect(failingAlerts[0]?.getAttribute("data-tone")).toBe("error");
    expect(failingAlerts[0]?.textContent).toContain(
      "Failed to load ticket details: Spec detail unavailable"
    );
    expect(failingAlerts[0]?.closest('article[data-kind="spec-approval"]')).toBe(failingArticle);
    expect(findButtonByText(failingArticle, "Approve spec")).toBeUndefined();
    expect(findButtonByText(failingArticle, "Request changes")).toBeDefined();

    selectInboxOption(host, "CORE-32");
    const healthyArticle = await vi.waitFor(() => {
      const article = host.querySelector('article[data-kind="spec-approval"]') as HTMLElement | null;
      if (!article) {
        throw new Error("Expected spec-approval article");
      }
      expect(findButtonByText(article, "Approve spec")).toBeDefined();
      return article;
    });
    expect(healthyArticle.textContent).toContain("Approve when complete");
    expect(healthyArticle.textContent).toContain("Healthy spec approval");
    expect(healthyArticle.querySelector('[role="alert"]')).toBeNull();
    expect(findButtonByText(healthyArticle, "Approve spec")).toBeDefined();
    expect(findButtonByText(healthyArticle, "Request changes")).toBeDefined();
    expect(host.textContent).not.toContain("Spec detail unavailable");

    cleanupAll();
    const readOnlyHost = mountSolid(() => (
      <InboxView
        inbox={{ ...inbox, awaitingSpecApprovalItems: [healthySpec] }}
        refreshNonce={-1}
        canDecideSpecs={false}
        onSelectWorkItem={vi.fn()}
        onMutated={vi.fn()}
      />
    ));
    expect(findButtonByText(readOnlyHost, "Approve spec")).toBeUndefined();
    expect(findButtonByText(readOnlyHost, "Request changes")).toBeUndefined();
    expect(readOnlyHost.querySelector('[data-spec-approval="actions"]')).toBeNull();

    cleanupAll();
    const defaultHost = mountSolid(() => (
      <InboxView
        inbox={{ ...inbox, awaitingSpecApprovalItems: [healthySpec] }}
        refreshNonce={-1}
        onSelectWorkItem={vi.fn()}
        onMutated={vi.fn()}
      />
    ));
    expect(findButtonByText(defaultHost, "Approve spec")).toBeUndefined();
    expect(findButtonByText(defaultHost, "Request changes")).toBeUndefined();
    expect(defaultHost.querySelector('[data-spec-approval="actions"]')).toBeNull();
  });

  it("InboxView aborts in-flight detail and packet requests on refreshNonce change and unmount without showing abort alerts", async () => {
    const project = makeProject();
    const item = makeWorkItem({
      id: "wi-1",
      itemKey: "CORE-1",
      title: "Abortable gated item",
      status: "awaiting_human_approval",
    });
    const freshDetail = makeWorkItemDetail(item, project);
    freshDetail.pullRequests = [
      {
        id: "pr-1",
        workItemId: "wi-1",
        repoId: "repo-1",
        prNumber: 7,
        prUrl: "https://example.com/org/repo/pull/7",
        branchName: "feat/fresh-after-refresh",
        headSha: "abcdef1234567890",
        prState: "open",
        ciStatus: "success",
        verificationR2Key: null,
        lastSyncedAt: "2026-01-01T00:00:00.000Z",
      },
    ];
    const inbox: ProjectInbox = {
      projectId: project.id,
      trustBoundaryGlobs: [],
      pendingGates: [
        {
          id: "gate-1",
          workItemId: "wi-1",
          itemKey: "CORE-1",
          workItemTitle: "Abortable gated item",
          gateType: "trust_boundary",
          status: "pending",
          reason: "Touched auth",
          requestedBy: "builder-1",
          decidedBy: null,
          decisionNote: null,
          decidedAt: null,
          createdAt: "2026-01-01T00:00:00.000Z",
        },
      ],
      quarantinedItems: [],
      awaitingSpecApprovalItems: [],
      verdictsByWorkItemId: {},
    };

    let firstDetailSignal: AbortSignal | undefined;
    let detailCallCount = 0;

    vi.stubGlobal(
      "fetch",
      vi.fn().mockImplementation((_input: string | URL, init?: RequestInit) => {
        detailCallCount += 1;
        if (detailCallCount === 1) {
          firstDetailSignal = init?.signal ?? undefined;
          return new Promise<Response>((_resolve, reject) => {
            firstDetailSignal?.addEventListener("abort", () => {
              reject(new DOMException("Aborted", "AbortError"));
            });
          });
        }
        return Promise.resolve(
          new Response(JSON.stringify(freshDetail), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          })
        );
      })
    );

    const [nonce, setNonce] = createSignal(0);
    const host = mountSolid(() => (
      <InboxView
        inbox={inbox}
        refreshNonce={nonce()}
        onSelectWorkItem={vi.fn()}
        onMutated={vi.fn()}
      />
    ));

    await vi.waitFor(() => {
      expect(detailCallCount).toBe(1);
    });

    setNonce(1);
    flush();

    await vi.waitFor(() => {
      expect(host.textContent).toContain("feat/fresh-after-refresh");
    });
    await Promise.resolve();
    await Promise.resolve();

    expect(firstDetailSignal?.aborted).toBe(true);
    expect(host.querySelector('[role="alert"]')).toBeNull();
    expect(host.textContent).toContain("feat/fresh-after-refresh");

    let unmountDetailSignal: AbortSignal | undefined;
    vi.stubGlobal(
      "fetch",
      vi.fn().mockImplementation((_input: string | URL, init?: RequestInit) => {
        unmountDetailSignal = init?.signal ?? undefined;
        return new Promise<Response>((_resolve, reject) => {
          unmountDetailSignal?.addEventListener("abort", () => {
            reject(new DOMException("Aborted", "AbortError"));
          });
        });
      })
    );

    const unmountHost = document.createElement("div");
    document.body.appendChild(unmountHost);
    const disposeUnmount = render(
      () => (
        <InboxView inbox={inbox} refreshNonce={0} onSelectWorkItem={vi.fn()} onMutated={vi.fn()} />
      ),
      unmountHost
    );

    await vi.waitFor(() => {
      expect(unmountDetailSignal).toBeDefined();
    });
    expect(unmountDetailSignal?.aborted).toBe(false);

    disposeUnmount();
    unmountHost.remove();
    await Promise.resolve();

    expect(unmountDetailSignal?.aborted).toBe(true);

    const packetDetail = makeWorkItemDetail(item, project);
    packetDetail.pullRequests = [
      {
        id: "pr-2",
        workItemId: "wi-1",
        repoId: "repo-1",
        prNumber: 8,
        prUrl: "https://example.com/org/repo/pull/8",
        branchName: "feat/packet-abort",
        headSha: "abcdef1234567890",
        prState: "open",
        ciStatus: "success",
        verificationR2Key: "verification-1",
        lastSyncedAt: "2026-01-01T00:00:00.000Z",
      },
    ];
    let unmountPacketSignal: AbortSignal | undefined;
    vi.stubGlobal(
      "fetch",
      vi.fn().mockImplementation((input: string | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.endsWith("/api/v1/work-items/wi-1")) {
          return Promise.resolve(
            new Response(JSON.stringify(packetDetail), {
              status: 200,
              headers: { "Content-Type": "application/json" },
            })
          );
        }
        if (url.includes("/api/v1/artifacts/verification-1")) {
          unmountPacketSignal = init?.signal ?? undefined;
          return new Promise<Response>((_resolve, reject) => {
            unmountPacketSignal?.addEventListener("abort", () => {
              reject(new DOMException("Aborted", "AbortError"));
            });
          });
        }
        return Promise.reject(new Error(`Unexpected fetch URL: ${url}`));
      })
    );

    const packetHost = document.createElement("div");
    document.body.appendChild(packetHost);
    const disposePacket = render(
      () => (
        <InboxView inbox={inbox} refreshNonce={0} onSelectWorkItem={vi.fn()} onMutated={vi.fn()} />
      ),
      packetHost
    );

    await vi.waitFor(() => {
      expect(unmountPacketSignal).toBeDefined();
    });
    expect(unmountPacketSignal?.aborted).toBe(false);

    disposePacket();
    packetHost.remove();
    await Promise.resolve();

    expect(unmountPacketSignal?.aborted).toBe(true);
  });

  it("InboxView clears the submitted gate decision note without affecting other gates", async () => {
    const inbox: ProjectInbox = {
      projectId: "proj-1",
      trustBoundaryGlobs: [],
      pendingGates: [
        {
          id: "gate-1",
          workItemId: "wi-1",
          itemKey: "CORE-1",
          workItemTitle: "First gated item",
          gateType: "trust_boundary",
          status: "pending",
          reason: "Touched auth",
          requestedBy: "builder-1",
          decidedBy: null,
          decisionNote: null,
          decidedAt: null,
          createdAt: "2026-01-01T00:00:00.000Z",
        },
        {
          id: "gate-2",
          workItemId: "wi-2",
          itemKey: "CORE-2",
          workItemTitle: "Second gated item",
          gateType: "trust_boundary",
          status: "pending",
          reason: "Touched migrations",
          requestedBy: "builder-2",
          decidedBy: null,
          decisionNote: null,
          decidedAt: null,
          createdAt: "2026-01-01T00:00:00.000Z",
        },
      ],
      quarantinedItems: [],
      awaitingSpecApprovalItems: [],
      verdictsByWorkItemId: {},
    };

    const fetchMock = vi.fn().mockImplementation((input: string | URL) => {
      const url = String(input);
      if (url.endsWith("/api/v1/work-items/wi-1/commands")) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              command: "decide_approval_gate",
              workItemId: "wi-1",
              gate: {
                ...inbox.pendingGates[0],
                status: "approved",
                decidedBy: "human-1",
                decisionNote: "Looks good",
                decidedAt: "2026-01-01T00:01:00.000Z",
              },
              status: "done",
            }),
            { status: 200, headers: { "Content-Type": "application/json" } }
          )
        );
      }
      return Promise.reject(new Error(`Unexpected fetch URL: ${url}`));
    });
    vi.stubGlobal("fetch", fetchMock);

    const onMutated = vi.fn();
    const host = mountSolid(() => (
      <InboxView inbox={inbox} refreshNonce={-1} onSelectWorkItem={vi.fn()} onMutated={onMutated} />
    ));

    const noteInput = () =>
      host.querySelector(
        'input[placeholder="Optional approval or change-request rationale"]'
      ) as HTMLInputElement;
    expect(noteInput()).toBeTruthy();
    setInputValue(noteInput(), "Looks good");
    flush();
    selectInboxOption(host, "CORE-2");
    setInputValue(noteInput(), "Needs follow-up");
    flush();
    selectInboxOption(host, "CORE-1");
    expect(noteInput().value).toBe("Looks good");

    const firstGateCard = host.querySelector(
      'article[aria-labelledby="gate-title-gate-1"]'
    ) as HTMLElement;
    const approveBtn = findButtonByText(firstGateCard, "Approve Gate");
    expect(approveBtn).toBeDefined();
    approveBtn?.click();

    await vi.waitFor(() => {
      expect(onMutated).toHaveBeenCalledWith("Approved gate for CORE-1");
    });
    flush();

    expect(fetchMock).toHaveBeenCalledWith(
      "/api/v1/work-items/wi-1/commands",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({
          type: "decide_approval_gate",
          gateId: "gate-1",
          decision: "approved",
          decisionNote: "Looks good",
        }),
      })
    );
    expect(noteInput().value).toBe("");
    selectInboxOption(host, "CORE-2");
    expect(noteInput().value).toBe("Needs follow-up");
  });

  it("TicketDetailView toggles rendered/raw spec mode and enters/cancels content edit mode", async () => {
    const project = makeProject();
    const item = makeWorkItem({
      id: "wi-1",
      itemKey: "CORE-1",
      title: "Ticket title",
      specMarkdown: "**Bold spec text**",
      acceptanceCriteria: ["Criterion 1"],
    });
    const detail: WorkItemDetail = {
      workItem: item,
      project,
      parent: null,
      children: [],
      targetRepo: null,
      blockers: [],
      blockedItems: [],
      checkpoints: [],
      pullRequests: [],
      reviewVerdicts: [],
      reviewFindings: [],
      approvalGates: [],
      allowedActions: [],
      media: [],
      artifactUris: [],
      events: [],
      roleMessages: [],
      usageEvents: [],
      lastReviewedSha: null,
      openBlockers: [],
      permalink: "http://localhost/tickets/CORE-1",
    };

    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(JSON.stringify(detail), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        })
      )
    );

    const host = mountSolid(() => (
      <TicketDetailView
        idOrKey="CORE-1"
        refreshNonce={0}
        backLabel="Back to Board"
        backHref="/?project=CORE&tab=board"
        onNavigateWorkspace={vi.fn()}
        onNavigateTicket={vi.fn()}
        onTicketLoaded={vi.fn()}
        onMutated={vi.fn()}
      />
    ));

    await vi.waitFor(() => {
      expect(host.textContent).toContain("Ticket title");
    });

    expect(host.querySelector("strong")?.textContent).toBe("Bold spec text");
    const rawTab = Array.from(host.querySelectorAll('[role="radio"]')).find((el) =>
      (el.textContent ?? "").includes("Raw")
    ) as HTMLElement | undefined;
    rawTab?.click();
    flush();
    expect(host.querySelector("pre")?.textContent).toContain("**Bold spec text**");

    findButtonByText(host, "Edit Content")?.click();
    flush();
    expect(host.textContent).toContain("Cancel Edit");
    const titleInput = host.querySelector("input[required]") as HTMLInputElement;
    expect(titleInput.value).toBe("Ticket title");
    setInputValue(titleInput, "Edited title draft");
    flush();
    expect(titleInput.value).toBe("Edited title draft");

    findButtonByText(host, "Cancel Edit")?.click();
    flush();
    expect(host.textContent).toContain("Edit Content");
    expect(host.querySelector("h1")?.textContent).toBe("Ticket title");
  });

  it("WorkItemDialog renders specMarkdown as Markdown by default and toggles between Rendered and Raw", async () => {
    const specMarkdown = [
      "## Goal",
      "",
      "Add a portable `projectz-onboard` skill.",
      "",
      "## Scope and decisions",
      "",
      "- **Skill name and trigger:** `projectz-onboard`",
      "",
      "```sh",
      "npm run check",
      "```",
    ].join("\n");

    const detail = makeWorkItemDetail(
      makeWorkItem({
        id: "wi-1",
        itemKey: "PROJZ-1",
        title: "Add portable projectz-onboard skill",
        specMarkdown,
      })
    );

    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(JSON.stringify(detail), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        })
      )
    );

    mountSolid(() => (
      <WorkItemDialog
        workItemId="wi-1"
        refreshNonce={0}
        onClose={vi.fn()}
        onSelectWorkItem={vi.fn()}
        onMutated={vi.fn()}
      />
    ));

    await vi.waitFor(() => {
      expect(document.body.textContent).toContain("Add portable projectz-onboard skill");
    });

    const specHeading = Array.from(document.body.querySelectorAll("h3")).find((el) =>
      (el.textContent ?? "").includes("Goal")
    );
    expect(specHeading).toBeDefined();
    expect(document.body.querySelector("strong")?.textContent).toBe("Skill name and trigger:");
    const inlineCodes = Array.from(document.body.querySelectorAll("code")).map(
      (el) => el.textContent
    );
    expect(inlineCodes).toContain("projectz-onboard");
    expect(document.body.querySelector("ul li")).not.toBeNull();
    expect(document.body.querySelector("pre code.language-sh")?.textContent).toContain(
      "npm run check"
    );
    const rawPreBefore = Array.from(document.body.querySelectorAll("pre")).find((el) =>
      (el.textContent ?? "").includes("## Goal")
    );
    expect(rawPreBefore).toBeUndefined();

    const rawRadio = Array.from(document.body.querySelectorAll('[role="radio"]')).find((el) =>
      (el.textContent ?? "").includes("Raw")
    ) as HTMLElement | undefined;
    expect(rawRadio).toBeDefined();
    rawRadio?.click();
    flush();

    const rawPreAfter = Array.from(document.body.querySelectorAll("pre")).find((el) =>
      (el.textContent ?? "").includes("## Goal")
    );
    expect(rawPreAfter?.textContent).toContain("**Skill name and trigger:**");

    const renderedRadio = Array.from(document.body.querySelectorAll('[role="radio"]')).find((el) =>
      (el.textContent ?? "").includes("Rendered")
    ) as HTMLElement | undefined;
    expect(renderedRadio).toBeDefined();
    renderedRadio?.click();
    flush();

    expect(
      Array.from(document.body.querySelectorAll("h3")).some((el) =>
        (el.textContent ?? "").includes("Goal")
      )
    ).toBe(true);
    expect(
      Array.from(document.body.querySelectorAll("pre")).some((el) =>
        (el.textContent ?? "").includes("## Goal")
      )
    ).toBe(false);
  });

  it("WorkItemDialog resets spec mode back to Rendered when switching work items", async () => {
    const detailOne = makeWorkItemDetail(
      makeWorkItem({
        id: "wi-1",
        itemKey: "CORE-1",
        title: "First item",
        specMarkdown: "## First heading\n\n**First bold**",
      })
    );
    const detailTwo = makeWorkItemDetail(
      makeWorkItem({
        id: "wi-2",
        itemKey: "CORE-2",
        title: "Second item",
        specMarkdown: "## Second heading\n\n**Second bold**",
      })
    );

    vi.stubGlobal(
      "fetch",
      vi.fn().mockImplementation((input: RequestInfo | URL) => {
        const url = String(input);
        const payload = url.includes("wi-2") ? detailTwo : detailOne;
        return Promise.resolve(
          new Response(JSON.stringify(payload), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          })
        );
      })
    );

    const [selectedId, setSelectedId] = createSignal<string | null>("wi-1");
    mountSolid(() => (
      <WorkItemDialog
        workItemId={selectedId()}
        refreshNonce={0}
        onClose={vi.fn()}
        onSelectWorkItem={vi.fn()}
        onMutated={vi.fn()}
      />
    ));

    await vi.waitFor(() => {
      expect(document.body.textContent).toContain("First item");
    });

    const rawRadio = Array.from(document.body.querySelectorAll('[role="radio"]')).find((el) =>
      (el.textContent ?? "").includes("Raw")
    ) as HTMLElement | undefined;
    rawRadio?.click();
    flush();
    expect(
      Array.from(document.body.querySelectorAll("pre")).some((el) =>
        (el.textContent ?? "").includes("## First heading")
      )
    ).toBe(true);

    setSelectedId("wi-2");
    await vi.waitFor(() => {
      expect(document.body.textContent).toContain("Second item");
    });

    expect(
      Array.from(document.body.querySelectorAll("h3")).some((el) =>
        (el.textContent ?? "").includes("Second heading")
      )
    ).toBe(true);
    expect(document.body.querySelector("strong")?.textContent).toBe("Second bold");
    expect(
      Array.from(document.body.querySelectorAll("pre")).some((el) =>
        (el.textContent ?? "").includes("## Second heading")
      )
    ).toBe(false);
  });

  it("WorkItemDialog shows fallback and hides view mode toggle when specMarkdown is blank", async () => {
    const emptyDetail = makeWorkItemDetail(
      makeWorkItem({
        id: "wi-empty",
        itemKey: "CORE-9",
        title: "Blank spec item",
        specMarkdown: "   \n  ",
      })
    );

    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(JSON.stringify(emptyDetail), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        })
      )
    );

    mountSolid(() => (
      <WorkItemDialog
        workItemId="wi-empty"
        refreshNonce={0}
        onClose={vi.fn()}
        onSelectWorkItem={vi.fn()}
        onMutated={vi.fn()}
      />
    ));

    await vi.waitFor(() => {
      expect(document.body.textContent).toContain("Blank spec item");
    });

    expect(document.body.textContent).toContain("No specification markdown provided.");
    expect(document.body.querySelector('[aria-label="Specification view mode"]')).toBeNull();
  });

  it("WorkItemDialog exposes state-machine status selector, confirms terminal transitions before PATCH, and hides when read-only", async () => {
    const readyItem = makeWorkItem({
      id: "wi-1",
      itemKey: "CORE-1",
      title: "Ready item",
      status: "ready",
    });
    const canceledItem = { ...readyItem, status: "canceled" as const };
    let currentDetail = withServerAllowedActions(makeWorkItemDetail(readyItem));

    const fetchMock = vi.fn().mockImplementation((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method ?? "GET").toUpperCase();
      if (url.endsWith("/api/v1/work-items/wi-1") && method === "PATCH") {
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          status?: WorkItemStatus;
        };
        if (body.status === "canceled") {
          currentDetail = withServerAllowedActions(makeWorkItemDetail(canceledItem));
        } else if (body.status === "blocked") {
          currentDetail = withServerAllowedActions(
            makeWorkItemDetail({ ...readyItem, status: "blocked" })
          );
        }
        return Promise.resolve(
          jsonResponse({
            workItem: currentDetail.workItem,
            permalink: "http://localhost/tickets/CORE-1",
          })
        );
      }
      return Promise.resolve(
        new Response(JSON.stringify(currentDetail), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        })
      );
    });
    vi.stubGlobal("fetch", fetchMock);

    const onMutated = vi.fn();
    mountSolid(() => (
      <WorkItemDialog
        workItemId="wi-1"
        refreshNonce={0}
        canWriteTasks={true}
        onClose={vi.fn()}
        onSelectWorkItem={vi.fn()}
        onMutated={onMutated}
      />
    ));

    await vi.waitFor(() => {
      expect(document.body.querySelector('[aria-label="Change work item status"]')).not.toBeNull();
    });

    const moveSection = document.body.querySelector('section[aria-label="Move status"]');
    expect(moveSection?.textContent).toContain("Move Status");

    const trigger = document.body.querySelector(
      '[aria-label="Change work item status"]'
    ) as HTMLButtonElement;
    trigger.click();
    flush();

    const canceledOption = await vi.waitFor(() => {
      const option = Array.from(document.body.querySelectorAll('[role="option"]')).find((el) =>
        (el.textContent ?? "").includes("Canceled")
      ) as HTMLElement | undefined;
      expect(option).toBeDefined();
      return option;
    });

    canceledOption?.click();
    flush();

    await vi.waitFor(() => {
      expect(document.body.textContent).toContain("Move CORE-1 to Canceled?");
      expect(document.body.textContent).toContain(
        "Terminal states cannot be reverted from the board or detail view."
      );
    });

    const patchCalls = () =>
      fetchMock.mock.calls.filter(
        ([input, init]) =>
          String(input).endsWith("/api/v1/work-items/wi-1") &&
          ((init as RequestInit | undefined)?.method ?? "GET").toUpperCase() === "PATCH"
      );
    expect(patchCalls()).toHaveLength(0);
    expect(trigger.textContent).toContain("Ready");

    findButtonByText(document.body, "Cancel")?.click();
    flush();
    expect(document.body.textContent).not.toContain("Move CORE-1 to Canceled?");
    expect(patchCalls()).toHaveLength(0);
    expect(
      (document.body.querySelector('[aria-label="Change work item status"]') as HTMLElement)
        .textContent
    ).toContain("Ready");

    trigger.click();
    flush();
    const blockedOption = await vi.waitFor(() => {
      const option = Array.from(document.body.querySelectorAll('[role="option"]')).find((el) =>
        (el.textContent ?? "").includes("Blocked")
      ) as HTMLElement | undefined;
      expect(option).toBeDefined();
      return option;
    });
    blockedOption?.click();
    flush();
    await vi.waitFor(() => {
      expect(document.body.textContent).toContain("Move to Blocked");
    });
    findButtonByText(document.body, "Move to Blocked")?.click();

    await vi.waitFor(() => {
      expect(patchCalls()).toHaveLength(1);
    });
    expect(JSON.parse(String((patchCalls()[0]?.[1] as RequestInit | undefined)?.body ?? "{}"))).toEqual(
      { status: "blocked", expectedStatus: "ready" }
    );

    await vi.waitFor(() => {
      expect(onMutated).toHaveBeenCalledWith("Moved CORE-1 to Blocked");
      expect(
        document.body.querySelector('[aria-label="Change work item status"]')?.textContent
      ).toContain("Blocked");
    });

    const recoveredTrigger = document.body.querySelector(
      '[aria-label="Change work item status"]'
    ) as HTMLButtonElement;
    recoveredTrigger.click();
    flush();
    const canceledAgain = await vi.waitFor(() => {
      const option = Array.from(document.body.querySelectorAll('[role="option"]')).find((el) =>
        (el.textContent ?? "").includes("Canceled")
      ) as HTMLElement | undefined;
      expect(option).toBeDefined();
      return option;
    });
    canceledAgain?.click();
    flush();
    const reasonField = (await vi.waitFor(() => {
      const field = document.body.querySelector(
        'textarea[aria-label="Reason (optional)"]'
      ) as HTMLTextAreaElement | null;
      expect(field).not.toBeNull();
      return field;
    })) as HTMLTextAreaElement;
    setInputValue(reasonField, "  operator note  ");
    flush();
    findButtonByText(document.body, "Cancel Work Item")?.click();

    await vi.waitFor(() => {
      expect(patchCalls()).toHaveLength(2);
    });
    expect(JSON.parse(String((patchCalls()[1]?.[1] as RequestInit | undefined)?.body ?? "{}"))).toEqual(
      {
        status: "canceled",
        expectedStatus: "blocked",
        reason: "operator note",
      }
    );

    await vi.waitFor(() => {
      expect(onMutated).toHaveBeenCalledWith("Moved CORE-1 to Canceled");
    });

    cleanupAll();
    currentDetail = withServerAllowedActions(makeWorkItemDetail(readyItem));
    mountSolid(() => (
      <WorkItemDialog
        workItemId="wi-1"
        refreshNonce={0}
        canWriteTasks={false}
        onClose={vi.fn()}
        onSelectWorkItem={vi.fn()}
        onMutated={vi.fn()}
      />
    ));

    await vi.waitFor(() => {
      expect(document.body.textContent).toContain("Ready item");
    });
    expect(document.body.querySelector('section[aria-label="Move status"]')).toBeNull();
    expect(document.body.querySelector('[aria-label="Change work item status"]')).toBeNull();
  });
});

interface MockMediaQueryController {
  setMatches: (matches: boolean) => void;
}

function createMemoryStorage(): Storage {
  const store = new Map<string, string>();
  return {
    get length() {
      return store.size;
    },
    clear() {
      store.clear();
    },
    getItem(key: string) {
      return store.get(key) ?? null;
    },
    key(index: number) {
      return Array.from(store.keys())[index] ?? null;
    },
    removeItem(key: string) {
      store.delete(key);
    },
    setItem(key: string, value: string) {
      store.set(key, String(value));
    },
  };
}

function stubMemoryLocalStorage(): Storage {
  const storage = createMemoryStorage();
  vi.stubGlobal("localStorage", storage);
  return storage;
}

function stubMatchMedia(initialMatches: boolean): MockMediaQueryController {
  let currentMatches = initialMatches;
  const listeners = new Set<(event: MediaQueryListEvent) => void>();

  const mediaQueryList = {
    media: "(min-width: 1024px)",
    get matches() {
      return currentMatches;
    },
    onchange: null,
    addEventListener: (_type: string, listener: EventListenerOrEventListenerObject) => {
      if (typeof listener === "function") {
        listeners.add(listener as (event: MediaQueryListEvent) => void);
      }
    },
    removeEventListener: (_type: string, listener: EventListenerOrEventListenerObject) => {
      if (typeof listener === "function") {
        listeners.delete(listener as (event: MediaQueryListEvent) => void);
      }
    },
    addListener: () => {},
    removeListener: () => {},
    dispatchEvent: () => true,
  } as unknown as MediaQueryList;

  vi.stubGlobal(
    "matchMedia",
    vi.fn().mockImplementation(() => mediaQueryList)
  );

  return {
    setMatches(next: boolean) {
      currentMatches = next;
      const event = {
        matches: next,
        media: mediaQueryList.media,
      } as MediaQueryListEvent;
      for (const listener of listeners) {
        listener(event);
      }
    },
  };
}

class StubWebSocket extends EventTarget {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;

  readyState = StubWebSocket.OPEN;

  constructor(_url: string | URL) {
    super();
    queueMicrotask(() => {
      this.dispatchEvent(new Event("open"));
    });
  }

  send(): void {}

  close(): void {
    this.readyState = StubWebSocket.CLOSED;
  }
}

function stubWorkspaceApi(options?: {
  pendingGateCount?: number;
  quarantinedCount?: number;
  devMode?: boolean;
  actor?: AuthenticatedActor;
  workers?: Partial<WorkerClientsResponse>;
  extraProjects?: ProjectRecord[];
}) {
  const project = makeProject();
  const allProjects = [project, ...(options?.extraProjects ?? [])];
  const item = makeWorkItem();
  const quarantinedItem = makeWorkItem({
    id: "wi-q1",
    itemKey: "CORE-2",
    title: "Quarantined item",
    status: "quarantined",
  });
  const pendingGateCount = options?.pendingGateCount ?? 2;
  const quarantinedCount = options?.quarantinedCount ?? 1;
  const devMode = options?.devMode ?? true;
  const actor = options?.actor ?? makeActorUser();

  const board: ProjectBoard = {
    project,
    items: [item],
    countsByStatus: makeCountsByStatus({ ready: 1 }),
    verdictsByWorkItemId: {},
    usageByWorkItemId: {},
  };

  const dag: ProjectDag = {
    projectId: project.id,
    nodes: [
      {
        id: item.id,
        itemKey: item.itemKey,
        title: item.title,
        status: item.status,
        priority: item.priority,
        type: item.type,
      },
    ],
    edges: [],
    metrics: {
      layers: { [item.id]: 0 },
      criticalPathIds: [item.id],
      unlockImpact: { [item.id]: 0 },
    },
  };

  const inbox: ProjectInbox = {
    projectId: project.id,
    pendingGates: Array.from({ length: pendingGateCount }, (_, index) => ({
      id: `gate-${index + 1}`,
      projectId: project.id,
      workItemId: item.id,
      itemKey: item.itemKey,
      workItemTitle: item.title,
      gateType: "trust_boundary" as const,
      status: "pending" as const,
      reason: `Pending gate ${index + 1}`,
      requestedBy: "builder-1",
      decidedBy: null,
      decisionNote: null,
      verificationR2Key: null,
      createdAt: "2026-01-01T00:00:00.000Z",
      decidedAt: null,
    })),
    quarantinedItems: Array.from({ length: quarantinedCount }, (_, index) => ({
      ...quarantinedItem,
      id: `wi-q-${index + 1}`,
      itemKey: `CORE-Q${index + 1}`,
    })),
    awaitingSpecApprovalItems: [],
    verdictsByWorkItemId: {},
  };

  const telemetry: ProjectTelemetry = {
    projectId: project.id,
    totalWorkItems: 1,
    countsByStatus: makeCountsByStatus({ ready: 1 }),
    totals: {
      attemptsUsed: 0,
      fixRoundsUsed: 0,
      turnsUsed: 5,
      costUsdUsed: 1.0,
      runCount: 0,
      inputTokens: 0,
      outputTokens: 0,
      cachedTokens: 0,
      unpricedRunCount: 0,
      costSources: { reported: 0, estimated: 0, unpriced: 0 },
    },
    activeLeases: 0,
    pendingApprovals: pendingGateCount,
    openPullRequests: 0,
    actorRoleBreakdown: [],
    modelUsageBreakdown: [],
    modelsByWorkItemId: {},
    usageByWorkItemId: {},
    items: [item],
  };

  const vcsSettings: ProjectVcsSettings = {
    projectId: project.id,
    provider: "github",
    enabled: true,
    webhookUrl: "https://projectz.example/webhooks/projects/proj-1/github",
    config: { apiBaseUrl: "https://api.github.com", appId: null, defaultInstallationId: null },
    secretsStatus: { hasWebhookSecret: true, hasPrivateKey: false, hasAccessToken: true },
    updatedAt: "2026-01-01T00:00:00.000Z",
  };

  const workers: WorkerClientsResponse = {
    projectId: project.id,
    connectedCount: 0,
    idleCount: 0,
    busyCount: 0,
    drainingCount: 0,
    dispatchPaused: false,
    dispatchPausedAt: null,
    dispatchPausedBy: null,
    dispatchPausedReason: null,
    workers: [],
    ...options?.workers,
  };

  const detail = makeWorkItemDetail(item, project);

  const jsonResponse = (body: unknown) =>
    new Response(JSON.stringify(body), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });

  const fetchMock = vi.fn().mockImplementation((input: RequestInfo | URL) => {
    const url = String(input);
    if (url.endsWith("/api/v1/config")) {
      return Promise.resolve(jsonResponse({ devMode, appBaseUrl: "http://localhost" }));
    }
    if (url.endsWith("/api/v1/me")) {
      return Promise.resolve(jsonResponse({ actor, devBypassAuth: devMode }));
    }
    if (url.endsWith("/api/v1/dev/seed")) {
      return Promise.resolve(jsonResponse({ ok: true, seeded: true, projectId: project.id }));
    }
    if (url.endsWith("/api/v1/projects")) {
      return Promise.resolve(jsonResponse({ projects: allProjects }));
    }
    if (url.includes("/repositories")) {
      return Promise.resolve(jsonResponse({ repositories: [] }));
    }
    const matchedProject = allProjects.find((p) => url.includes(`/api/v1/projects/${p.id}/`));
    if (matchedProject && url.endsWith(`/api/v1/projects/${matchedProject.id}/vcs`)) {
      return Promise.resolve(
        jsonResponse({
          vcs: { ...vcsSettings, projectId: matchedProject.id },
          providers: makeVcsProviders(),
        })
      );
    }
    if (matchedProject && url.endsWith(`/api/v1/projects/${matchedProject.id}/board`)) {
      return Promise.resolve(
        jsonResponse({
          ...board,
          project: matchedProject,
          items: matchedProject.id === project.id ? board.items : [],
        })
      );
    }
    if (matchedProject && url.endsWith(`/api/v1/projects/${matchedProject.id}/dag`)) {
      return Promise.resolve(
        jsonResponse({
          ...dag,
          projectId: matchedProject.id,
          nodes: matchedProject.id === project.id ? dag.nodes : [],
        })
      );
    }
    if (matchedProject && url.endsWith(`/api/v1/projects/${matchedProject.id}/inbox`)) {
      return Promise.resolve(
        jsonResponse({
          ...inbox,
          projectId: matchedProject.id,
          pendingGates: matchedProject.id === project.id ? inbox.pendingGates : [],
          quarantinedItems: matchedProject.id === project.id ? inbox.quarantinedItems : [],
        })
      );
    }
    if (matchedProject && url.endsWith(`/api/v1/projects/${matchedProject.id}/telemetry`)) {
      return Promise.resolve(
        jsonResponse({
          ...telemetry,
          projectId: matchedProject.id,
          items: matchedProject.id === project.id ? telemetry.items : [],
        })
      );
    }
    if (matchedProject && url.includes(`/api/v1/projects/${matchedProject.id}/workers`)) {
      return Promise.resolve(jsonResponse({ ...workers, projectId: matchedProject.id }));
    }
    if (url.includes("/api/v1/work-items/")) {
      return Promise.resolve(jsonResponse(detail));
    }
    if (url.includes("/api/v1/actors")) {
      return Promise.resolve(jsonResponse({ actors: [] }));
    }
    return Promise.resolve(jsonResponse({}));
  });

  vi.stubGlobal("WebSocket", StubWebSocket);
  vi.stubGlobal("scrollTo", vi.fn());
  vi.stubGlobal("fetch", fetchMock);

  return { fetchMock, project };
}

describe("App collapsible project sidebar", () => {
  afterEach(() => {
    window.history.replaceState(null, "", "/");
    delete document.documentElement.dataset.theme;
  });

  it("renders single-row header, vertical sidebar nav with Inbox badge, and desktop hide/show with localStorage persistence", async () => {
    const storage = stubMemoryLocalStorage();
    stubMatchMedia(true);
    stubWorkspaceApi({ pendingGateCount: 2, quarantinedCount: 1 });
    window.history.replaceState(null, "", "/?project=CORE&tab=board");

    const host = mountSolid(() => <App />);

    await vi.waitFor(() => {
      expect(host.textContent).toContain("CORE-1");
    });

    const header = host.querySelector("header");
    expect(header).not.toBeNull();
    expect(header?.querySelector('nav[aria-label="Primary"]')).toBeNull();

    const sidebar = host.querySelector("aside");
    expect(sidebar).not.toBeNull();
    expect(sidebar?.getAttribute("data-sidebar-mode")).toBe("desktop");
    expect(sidebar?.getAttribute("data-state")).toBe("open");
    expect(sidebar?.getAttribute("aria-hidden")).toBeNull();

    const nav = sidebar?.querySelector('nav[aria-label="Primary"]');
    expect(nav).not.toBeNull();
    const tablist = nav?.querySelector('[role="tablist"][aria-label="Control plane sections"]');
    expect(tablist?.getAttribute("aria-orientation")).toBe("vertical");

    const tabs = Array.from(nav?.querySelectorAll('[role="tab"]') ?? []);
    expect(tabs.map((tab) => tab.textContent?.replace(/\s+/g, " ").trim())).toEqual([
      "Get Started3/5",
      "Board",
      "Dependency DAG",
      "Approval Inbox3",
      "Coordination",
      "Telemetry",
      "Settings",
    ]);

    const toggleButton = header?.querySelector(
      'button[aria-label="Collapse navigation sidebar"]'
    ) as HTMLButtonElement | null;
    expect(toggleButton).not.toBeNull();
    expect(toggleButton?.getAttribute("aria-expanded")).toBe("true");
    expect(toggleButton?.getAttribute("aria-controls")).toBe(sidebar?.id);
    expect(toggleButton?.getAttribute("title")).toBe("Collapse navigation sidebar");

    toggleButton?.click();
    flush();

    expect(sidebar?.getAttribute("data-state")).toBe("collapsed");
    expect(sidebar?.getAttribute("aria-hidden")).toBeNull();
    expect(sidebar?.hasAttribute("inert")).toBe(false);
    expect(sidebar?.className).toContain("w-14");
    expect(sidebar?.className).toContain("border-r");
    expect(sidebar?.className).not.toContain("w-0");
    expect(sidebar?.className).not.toContain("invisible");
    expect(toggleButton?.getAttribute("aria-expanded")).toBe("false");
    expect(toggleButton?.getAttribute("aria-label")).toBe("Expand navigation sidebar");
    expect(toggleButton?.getAttribute("title")).toBe("Expand navigation sidebar");
    expect(storage.getItem(SIDEBAR_OPEN_STORAGE_KEY)).toBe("false");

    cleanupAll();
    const remounted = mountSolid(() => <App />);
    await vi.waitFor(() => {
      expect(remounted.textContent).toContain("CORE-1");
    });
    const remountedSidebar = remounted.querySelector("aside");
    const remountedToggle = remounted.querySelector(
      'header button[aria-label="Expand navigation sidebar"]'
    ) as HTMLButtonElement | null;
    expect(remountedSidebar?.getAttribute("data-state")).toBe("collapsed");
    expect(remountedSidebar?.className).toContain("w-14");
    expect(remountedToggle?.getAttribute("aria-expanded")).toBe("false");

    remountedToggle?.click();
    flush();
    expect(remountedSidebar?.getAttribute("data-state")).toBe("open");
    expect(remountedSidebar?.className).toContain("w-60");
    expect(remountedToggle?.getAttribute("aria-expanded")).toBe("true");
    expect(remountedToggle?.getAttribute("aria-label")).toBe("Collapse navigation sidebar");
    expect(storage.getItem(SIDEBAR_OPEN_STORAGE_KEY)).toBe("true");

    window.dispatchEvent(
      new StorageEvent("storage", {
        key: SIDEBAR_OPEN_STORAGE_KEY,
        newValue: "false",
      })
    );
    flush();
    expect(remountedSidebar?.getAttribute("data-state")).toBe("collapsed");

    window.dispatchEvent(
      new StorageEvent("storage", {
        key: SIDEBAR_OPEN_STORAGE_KEY,
        newValue: "true",
      })
    );
    flush();
    expect(remountedSidebar?.getAttribute("data-state")).toBe("open");
  });

  it("keeps a clickable desktop icon rail with badges, footer controls, and theme cycle", async () => {
    const storage = stubMemoryLocalStorage();
    const media = stubMatchMedia(true);
    stubWorkspaceApi({
      devMode: true,
      pendingGateCount: 2,
      quarantinedCount: 1,
      actor: makeActorUser({ displayName: "Jane Operator", role: "human", scopes: ["*"] }),
    });
    window.history.replaceState(null, "", "/?project=CORE&tab=board");

    const host = mountSolid(() => <App />);
    await vi.waitFor(() => {
      expect(host.textContent).toContain("CORE-1");
    });

    const expandedInbox = Array.from(host.querySelectorAll('aside [role="tab"]')).find((el) =>
      (el.textContent ?? "").includes("Approval Inbox")
    );
    expect(expandedInbox?.textContent).toContain("3");
    expect(expandedInbox?.textContent).not.toContain("9+");
    expect(expandedInbox?.querySelector(".sr-only")).toBeNull();

    const toggle = host.querySelector(
      'header button[aria-label="Collapse navigation sidebar"]'
    ) as HTMLButtonElement;
    toggle.click();
    flush();

    const sidebar = host.querySelector("aside");
    expect(sidebar?.getAttribute("data-sidebar-mode")).toBe("desktop");
    expect(sidebar?.getAttribute("data-state")).toBe("collapsed");
    expect(sidebar?.className).toContain("w-14");
    expect(sidebar?.className).toContain("overflow-x-clip");
    expect(sidebar?.className).not.toContain("overflow-x-hidden");
    expect(sidebar?.getAttribute("aria-hidden")).toBeNull();
    expect(sidebar?.hasAttribute("inert")).toBe(false);
    expect(sidebar?.className).not.toContain("invisible");
    expect(sidebar?.className).not.toContain("pointer-events-none");

    const heading = sidebar?.querySelector("div.sr-only");
    expect(heading?.textContent).toContain("CORE Workspace");

    const expectedTabs = [
      "Get Started",
      "Board",
      "Dependency DAG",
      "Approval Inbox",
      "Coordination",
      "Telemetry",
      "Settings",
    ];
    const tabs = Array.from(sidebar?.querySelectorAll('[role="tab"]') ?? []);
    expect(tabs.map((tab) => tab.getAttribute("title"))).toEqual(expectedTabs);
    for (const [index, tab] of tabs.entries()) {
      const label = expectedTabs[index] ?? "";
      expect(tab.querySelector(".sr-only")?.textContent).toContain(label);
      expect(tab.querySelector("svg")).not.toBeNull();
      expect(tab.className).toContain("justify-center");
      expect(tab.className).toContain("min-h-9");
      expect(tab.className).toContain("w-full");
    }

    const getStarted = tabs[0];
    expect(getStarted?.textContent).toContain("3/5");
    expect(getStarted?.querySelectorAll(".sr-only").length).toBeGreaterThan(1);
    expect(getStarted?.querySelector(".absolute.size-2")).not.toBeNull();

    const inbox = tabs[3];
    const inboxBadge = inbox?.querySelector(".absolute.rounded-full");
    expect(inboxBadge?.textContent?.trim()).toBe("3");
    expect(inbox?.textContent).not.toContain("9+");

    const telemetry = tabs[5] as HTMLElement;
    telemetry.focus();
    telemetry.click();
    flush();
    await vi.waitFor(() => {
      expect(window.location.search).toContain("tab=telemetry");
    });
    expect(sidebar?.getAttribute("data-state")).toBe("collapsed");
    expect(document.activeElement).not.toBe(toggle);
    expect(telemetry.getAttribute("aria-selected")).toBe("true");

    const footer = sidebar?.querySelector('[data-sidebar-footer="true"]') as HTMLElement;
    const workers = footer.querySelector(
      'button[aria-label*="view in Telemetry"]'
    ) as HTMLButtonElement;
    expect(workers.className).toContain("justify-center");
    expect(workers.querySelector(".sr-only")).not.toBeNull();

    const notifications = footer.querySelector(
      'button[aria-label="Notifications"]'
    ) as HTMLButtonElement;
    expect(notifications.querySelector(".sr-only")?.textContent).toBe("Notifications");

    const admin = footer.querySelector('a[href="/admin"]') as HTMLAnchorElement;
    expect(admin.querySelector(".sr-only")?.textContent).toBe("Admin");
    const statechart = footer.querySelector('a[href="/statechart"]') as HTMLAnchorElement;
    expect(statechart.querySelector(".sr-only")?.textContent).toBe("Statechart");
    const manual = footer.querySelector('a[href="/manual/"]') as HTMLAnchorElement;
    expect(manual.getAttribute("target")).toBe("_blank");
    expect(manual.getAttribute("rel")).toBe("noopener noreferrer");
    expect(manual.textContent).toContain("opens in a new tab");
    expect(manual.querySelector(".sr-only")?.textContent).toContain("Manual");

    const demo = footer.querySelector('button[aria-label="Load Demo Data"]') as HTMLButtonElement;
    expect(demo.querySelector("svg")).not.toBeNull();
    expect(demo.querySelector(".sr-only")?.textContent).toBe("Load Demo Data");

    const themeButton = footer.querySelector(
      'button[aria-label="Color theme, System"]'
    ) as HTMLButtonElement;
    expect(themeButton.querySelector("svg")).not.toBeNull();
    expect(footer.querySelector('[role="radio"]')).toBeNull();

    themeButton.click();
    flush();
    expect(storage.getItem("agent-pm-theme")).toBe("light");
    expect(footer.querySelector('button[aria-label="Color theme, Light"]')).not.toBeNull();

    (footer.querySelector('button[aria-label="Color theme, Light"]') as HTMLButtonElement).click();
    flush();
    expect(storage.getItem("agent-pm-theme")).toBe("dark");
    expect(document.documentElement.dataset.theme).toBe("dark");

    (footer.querySelector('button[aria-label="Color theme, Dark"]') as HTMLButtonElement).click();
    flush();
    expect(storage.getItem("agent-pm-theme")).toBeNull();
    expect(footer.querySelector('button[aria-label="Color theme, System"]')).not.toBeNull();

    const account = footer.querySelector('[role="img"]') as HTMLElement;
    expect(account.getAttribute("aria-label")).toBe("Jane Operator (human)");
    expect(account.getAttribute("title")).toBe("Jane Operator (human)");
    expect(account.textContent?.trim()).toBe("J");
    expect(account.tagName).toBe("DIV");

    media.setMatches(false);
    flush();
    expect(sidebar?.getAttribute("data-sidebar-mode")).toBe("mobile");
    expect(sidebar?.getAttribute("data-state")).toBe("closed");
    expect(sidebar?.getAttribute("aria-hidden")).toBe("true");
    expect(sidebar?.hasAttribute("inert")).toBe(true);
    expect(host.querySelector('[data-sidebar-backdrop="true"]')).toBeNull();
    expect(
      host.querySelector('header button[aria-label="Show navigation sidebar"]')
    ).not.toBeNull();

    media.setMatches(true);
    flush();
    expect(sidebar?.getAttribute("data-state")).toBe("collapsed");
    expect(
      host.querySelector('header button[aria-label="Expand navigation sidebar"]')
    ).not.toBeNull();
  });

  it("shows 9+ on the collapsed inbox icon when the count exceeds 9", async () => {
    const storage = stubMemoryLocalStorage();
    storage.setItem(SIDEBAR_OPEN_STORAGE_KEY, "false");
    stubMatchMedia(true);
    stubWorkspaceApi({ pendingGateCount: 10, quarantinedCount: 0 });
    window.history.replaceState(null, "", "/?project=CORE&tab=board");

    const host = mountSolid(() => <App />);
    await vi.waitFor(() => {
      expect(host.textContent).toContain("CORE-1");
    });

    const inbox = Array.from(host.querySelectorAll('aside [role="tab"]')).find(
      (el) => el.getAttribute("title") === "Approval Inbox"
    );
    expect(inbox?.querySelector(".absolute.rounded-full")?.textContent?.trim()).toBe("9+");
    expect(host.querySelector("aside")?.getAttribute("data-state")).toBe("collapsed");
  });

  it("keeps header right side limited to WebSocket status and renders utility controls, theme toggle, and account in sidebar footer", async () => {
    const storage = stubMemoryLocalStorage();
    stubMatchMedia(true);
    const { fetchMock } = stubWorkspaceApi({
      devMode: true,
      actor: makeActorUser({ displayName: "Jane Operator", role: "human", scopes: ["*"] }),
      workers: {
        connectedCount: 2,
        idleCount: 1,
        busyCount: 1,
        drainingCount: 0,
        workers: [
          {
            clientId: "wc-1",
            projectId: "proj-1",
            clientName: "Builder One",
            actorId: "builder-1",
            actorDisplayName: "Builder Agent 1",
            role: "builder",
            reviewFocus: null,
            isAdvisory: false,
            runtime: "claude",
            model: null,
            effort: null,
            lane: null,
            status: "busy",
            connected: true,
            maxConcurrency: 1,
            activeJobs: [],
            completedCount: 0,
            failedCount: 0,
            lastHeartbeatAt: "2026-01-01T00:00:00.000Z",
            connectedAt: "2026-01-01T00:00:00.000Z",
            disconnectedAt: null,
            hostname: "host-1",
            version: "1.0.0",
          },
          {
            clientId: "wc-2",
            projectId: "proj-1",
            clientName: "Reviewer One",
            actorId: "reviewer-1",
            actorDisplayName: "Reviewer Agent 1",
            role: "reviewer",
            reviewFocus: "code",
            isAdvisory: false,
            runtime: "codex",
            model: null,
            effort: null,
            lane: null,
            status: "idle",
            connected: true,
            maxConcurrency: 1,
            activeJobs: [],
            completedCount: 0,
            failedCount: 0,
            lastHeartbeatAt: "2026-01-01T00:00:00.000Z",
            connectedAt: "2026-01-01T00:00:00.000Z",
            disconnectedAt: null,
            hostname: "host-2",
            version: "1.0.0",
          },
        ],
      },
    });
    window.history.replaceState(null, "", "/?project=CORE&tab=board");

    const host = mountSolid(() => <App />);

    await vi.waitFor(() => {
      expect(host.textContent).toContain("CORE-1");
      expect(host.querySelector('header [data-state="connected"]')?.textContent).toContain(
        "Live WS"
      );
    });

    const header = host.querySelector("header") as HTMLElement;
    const headerRightGroup = header.firstElementChild?.children[1] as HTMLElement | undefined;
    expect(headerRightGroup).toBeDefined();
    expect(headerRightGroup?.children.length).toBe(1);
    expect(headerRightGroup?.querySelector('[data-state="connected"]')?.textContent).toContain(
      "Live WS"
    );
    expect(header.querySelector('a[href="/admin"]')).toBeNull();
    expect(findButtonByText(header, "Load Demo Data")).toBeUndefined();
    expect(header.querySelector('button[aria-label*="view in Telemetry"]')).toBeNull();
    expect(header.querySelector('[aria-label="Color theme"]')).toBeNull();
    expect(header.textContent).not.toContain("Jane Operator");

    const sidebarFooter = host.querySelector('aside [data-sidebar-footer="true"]') as HTMLElement;
    expect(sidebarFooter).not.toBeNull();

    const footerStack = sidebarFooter.firstElementChild as HTMLElement;
    expect(footerStack.children.length).toBe(8);

    const workersBtn = footerStack.children[0] as HTMLButtonElement;
    expect(workersBtn.tagName).toBe("BUTTON");
    expect(workersBtn.getAttribute("data-state")).toBe("active");
    expect(workersBtn.getAttribute("title")).toBe("2 Workers (1B/1R · 1 busy)");
    expect(workersBtn.getAttribute("aria-label")).toContain("view in Telemetry");
    expect(workersBtn.textContent).toContain("2 Workers (1B/1R · 1 busy)");

    const notificationsBtn = footerStack.children[1] as HTMLButtonElement;
    expect(notificationsBtn.tagName).toBe("BUTTON");
    expect(notificationsBtn.textContent).toContain("Notifications");

    const adminLink = footerStack.children[2] as HTMLAnchorElement;
    expect(adminLink.tagName).toBe("A");
    expect(adminLink.getAttribute("href")).toBe("/admin");
    expect(adminLink.getAttribute("data-touch-target")).toBe("true");
    expect(adminLink.getAttribute("aria-current")).toBeNull();
    expect(adminLink.textContent).toContain("Admin");

    const statechartLink = footerStack.children[3] as HTMLAnchorElement;
    expect(statechartLink.tagName).toBe("A");
    expect(statechartLink.getAttribute("href")).toBe("/statechart");
    expect(statechartLink.getAttribute("data-touch-target")).toBe("true");
    expect(statechartLink.getAttribute("aria-current")).toBeNull();
    expect(statechartLink.textContent).toContain("Statechart");

    const manualLink = footerStack.children[4] as HTMLAnchorElement;
    expect(manualLink.tagName).toBe("A");
    expect(manualLink.getAttribute("href")).toBe("/manual/");
    expect(manualLink.getAttribute("target")).toBe("_blank");
    expect(manualLink.getAttribute("rel")).toBe("noopener noreferrer");
    expect(manualLink.getAttribute("data-touch-target")).toBe("true");
    expect(manualLink.textContent).toContain("Manual");

    const demoBtn = footerStack.children[5] as HTMLButtonElement;
    expect(demoBtn.tagName).toBe("BUTTON");
    expect(demoBtn.textContent).toContain("Load Demo Data");

    const themeControl = footerStack.children[6] as HTMLElement;
    expect(themeControl.getAttribute("aria-label")).toBe("Color theme");
    expect(themeControl.className).toContain("flex");
    expect(themeControl.className).toContain("w-full");
    expect(themeControl.className).not.toContain("inline-flex");
    const themeRadios = Array.from(
      themeControl.querySelectorAll('[role="radio"]')
    ) as HTMLElement[];
    expect(themeRadios.map((el) => el.textContent?.trim())).toEqual(["System", "Light", "Dark"]);
    for (const radio of themeRadios) {
      expect(radio.className).toContain("flex-1");
      expect(radio.className).toContain("min-w-0");
    }

    const accountRow = footerStack.children[7] as HTMLElement;
    expect(accountRow.getAttribute("title")).toBe("Jane Operator (human)");
    expect(accountRow.textContent).toContain("Jane Operator");
    expect(accountRow.textContent).toContain("human");
    expect(accountRow.className).not.toContain("hidden");
    expect(accountRow.className).not.toContain("2xl:");

    themeRadios[2]?.click();
    flush();
    expect(storage.getItem("agent-pm-theme")).toBe("dark");
    expect(document.documentElement.dataset.theme).toBe("dark");

    themeRadios[1]?.click();
    flush();
    expect(storage.getItem("agent-pm-theme")).toBe("light");
    expect(document.documentElement.dataset.theme).toBe("light");

    themeRadios[0]?.click();
    flush();
    expect(storage.getItem("agent-pm-theme")).toBeNull();
    expect(document.documentElement.dataset.theme).toBeUndefined();

    window.dispatchEvent(
      new StorageEvent("storage", {
        key: "agent-pm-theme",
        newValue: "dark",
      })
    );
    flush();
    expect(document.documentElement.dataset.theme).toBe("dark");

    demoBtn.click();
    await vi.waitFor(() => {
      expect(
        fetchMock.mock.calls.some(
          ([input, init]) =>
            String(input).endsWith("/api/v1/dev/seed") &&
            (init as RequestInit | undefined)?.method === "POST"
        )
      ).toBe(true);
    });

    workersBtn.click();
    flush();
    await vi.waitFor(() => {
      expect(window.location.search).toContain("tab=telemetry");
    });
  });

  it("includes triage workers in sidebar footer badge counts and aria-label", async () => {
    stubMemoryLocalStorage();
    stubMatchMedia(true);
    stubWorkspaceApi({
      devMode: true,
      actor: makeActorUser({ displayName: "Jane Operator", role: "human", scopes: ["*"] }),
      workers: {
        connectedCount: 3,
        idleCount: 2,
        busyCount: 1,
        drainingCount: 0,
        workers: [
          {
            clientId: "wc-1",
            projectId: "proj-1",
            clientName: "Builder One",
            actorId: "builder-1",
            actorDisplayName: "Builder Agent 1",
            role: "builder",
            reviewFocus: null,
            isAdvisory: false,
            runtime: "claude",
            model: null,
            effort: null,
            lane: null,
            status: "busy",
            connected: true,
            maxConcurrency: 1,
            activeJobs: [],
            completedCount: 0,
            failedCount: 0,
            lastHeartbeatAt: "2026-01-01T00:00:00.000Z",
            connectedAt: "2026-01-01T00:00:00.000Z",
            disconnectedAt: null,
            hostname: "host-1",
            version: "1.0.0",
          },
          {
            clientId: "wc-2",
            projectId: "proj-1",
            clientName: "Reviewer One",
            actorId: "reviewer-1",
            actorDisplayName: "Reviewer Agent 1",
            role: "reviewer",
            reviewFocus: "code",
            isAdvisory: false,
            runtime: "codex",
            model: null,
            effort: null,
            lane: null,
            status: "idle",
            connected: true,
            maxConcurrency: 1,
            activeJobs: [],
            completedCount: 0,
            failedCount: 0,
            lastHeartbeatAt: "2026-01-01T00:00:00.000Z",
            connectedAt: "2026-01-01T00:00:00.000Z",
            disconnectedAt: null,
            hostname: "host-2",
            version: "1.0.0",
          },
          {
            clientId: "wc-3",
            projectId: "proj-1",
            clientName: "Triage One",
            actorId: "triage-1",
            actorDisplayName: "Triage Agent 1",
            role: "triage",
            reviewFocus: null,
            isAdvisory: false,
            runtime: "codex",
            model: null,
            effort: null,
            lane: null,
            status: "idle",
            connected: true,
            maxConcurrency: 1,
            activeJobs: [],
            completedCount: 0,
            failedCount: 0,
            lastHeartbeatAt: "2026-01-01T00:00:00.000Z",
            connectedAt: "2026-01-01T00:00:00.000Z",
            disconnectedAt: null,
            hostname: "host-3",
            version: "1.0.0",
          },
          {
            clientId: "wc-4",
            projectId: "proj-1",
            clientName: "Offline Triage",
            actorId: "triage-2",
            actorDisplayName: "Triage Agent 2",
            role: "triage",
            reviewFocus: null,
            isAdvisory: false,
            runtime: "claude",
            model: null,
            effort: null,
            lane: null,
            status: "disconnected",
            connected: false,
            maxConcurrency: 1,
            activeJobs: [],
            completedCount: 0,
            failedCount: 0,
            lastHeartbeatAt: "2026-01-01T00:00:00.000Z",
            connectedAt: "2026-01-01T00:00:00.000Z",
            disconnectedAt: "2026-01-01T00:01:00.000Z",
            hostname: "host-4",
            version: "1.0.0",
          },
        ],
      },
    });
    window.history.replaceState(null, "", "/?project=CORE&tab=board");

    const mixedHost = mountSolid(() => <App />);
    await vi.waitFor(() => {
      expect(mixedHost.textContent).toContain("CORE-1");
    });

    const mixedWorkersBtn = mixedHost.querySelector(
      'aside [data-sidebar-footer="true"] button[aria-label*="view in Telemetry"]'
    ) as HTMLButtonElement | null;
    expect(mixedWorkersBtn).not.toBeNull();
    expect(mixedWorkersBtn?.getAttribute("title")).toBe("3 Workers (1B/1R/1T · 1 busy)");
    expect(mixedWorkersBtn?.getAttribute("aria-label")).toBe(
      "3 Workers (1 builder, 1 reviewer, 1 triage) — view in Telemetry"
    );
    expect(mixedWorkersBtn?.textContent).toContain("3 Workers (1B/1R/1T · 1 busy)");

    cleanupAll();
    stubWorkspaceApi({
      devMode: true,
      actor: makeActorUser({ displayName: "Jane Operator", role: "human", scopes: ["*"] }),
      workers: {
        connectedCount: 2,
        idleCount: 2,
        busyCount: 0,
        drainingCount: 0,
        workers: [
          {
            clientId: "wc-1",
            projectId: "proj-1",
            clientName: "Builder One",
            actorId: "builder-1",
            actorDisplayName: "Builder Agent 1",
            role: "builder",
            reviewFocus: null,
            isAdvisory: false,
            runtime: "claude",
            model: null,
            effort: null,
            lane: null,
            status: "idle",
            connected: true,
            maxConcurrency: 1,
            activeJobs: [],
            completedCount: 0,
            failedCount: 0,
            lastHeartbeatAt: "2026-01-01T00:00:00.000Z",
            connectedAt: "2026-01-01T00:00:00.000Z",
            disconnectedAt: null,
            hostname: "host-1",
            version: "1.0.0",
          },
          {
            clientId: "wc-3",
            projectId: "proj-1",
            clientName: "Triage One",
            actorId: "triage-1",
            actorDisplayName: "Triage Agent 1",
            role: "triage",
            reviewFocus: null,
            isAdvisory: false,
            runtime: "codex",
            model: null,
            effort: null,
            lane: null,
            status: "idle",
            connected: true,
            maxConcurrency: 1,
            activeJobs: [],
            completedCount: 0,
            failedCount: 0,
            lastHeartbeatAt: "2026-01-01T00:00:00.000Z",
            connectedAt: "2026-01-01T00:00:00.000Z",
            disconnectedAt: null,
            hostname: "host-3",
            version: "1.0.0",
          },
        ],
      },
    });
    window.history.replaceState(null, "", "/?project=CORE&tab=board");

    const builderTriageHost = mountSolid(() => <App />);
    await vi.waitFor(() => {
      expect(builderTriageHost.textContent).toContain("CORE-1");
    });

    const builderTriageBtn = builderTriageHost.querySelector(
      'aside [data-sidebar-footer="true"] button[aria-label*="view in Telemetry"]'
    ) as HTMLButtonElement | null;
    expect(builderTriageBtn).not.toBeNull();
    expect(builderTriageBtn?.getAttribute("title")).toBe("2 Workers (1B/0R/1T)");
    expect(builderTriageBtn?.getAttribute("aria-label")).toBe(
      "2 Workers (1 builder, 0 reviewer, 1 triage) — view in Telemetry"
    );
    expect(builderTriageBtn?.textContent).toContain("2 Workers (1B/0R/1T)");
  });

  it("renders amber paused state on the sidebar footer worker badge when dispatch is paused", async () => {
    stubMemoryLocalStorage();
    stubMatchMedia(true);
    stubWorkspaceApi({
      devMode: true,
      actor: makeActorUser({ displayName: "Jane Operator", role: "human", scopes: ["*"] }),
      workers: {
        connectedCount: 2,
        idleCount: 1,
        busyCount: 1,
        drainingCount: 0,
        dispatchPaused: true,
        dispatchPausedAt: "2026-04-01T12:34:00.000Z",
        dispatchPausedBy: "human-ops",
        dispatchPausedReason: "Upgrading daemon",
        workers: [
          {
            clientId: "wc-1",
            projectId: "proj-1",
            clientName: "Builder One",
            actorId: "builder-1",
            actorDisplayName: "Builder Agent 1",
            role: "builder",
            reviewFocus: null,
            isAdvisory: false,
            runtime: "claude",
            model: null,
            effort: null,
            lane: null,
            status: "busy",
            connected: true,
            maxConcurrency: 1,
            activeJobs: [],
            completedCount: 0,
            failedCount: 0,
            lastHeartbeatAt: "2026-01-01T00:00:00.000Z",
            connectedAt: "2026-01-01T00:00:00.000Z",
            disconnectedAt: null,
            hostname: "host-1",
            version: "1.0.0",
          },
          {
            clientId: "wc-2",
            projectId: "proj-1",
            clientName: "Reviewer One",
            actorId: "reviewer-1",
            actorDisplayName: "Reviewer Agent 1",
            role: "reviewer",
            reviewFocus: "code",
            isAdvisory: false,
            runtime: "codex",
            model: null,
            effort: null,
            lane: null,
            status: "idle",
            connected: true,
            maxConcurrency: 1,
            activeJobs: [],
            completedCount: 0,
            failedCount: 0,
            lastHeartbeatAt: "2026-01-01T00:00:00.000Z",
            connectedAt: "2026-01-01T00:00:00.000Z",
            disconnectedAt: null,
            hostname: "host-2",
            version: "1.0.0",
          },
        ],
      },
    });
    window.history.replaceState(null, "", "/?project=CORE&tab=board");

    const host = mountSolid(() => <App />);
    await vi.waitFor(() => {
      expect(host.textContent).toContain("CORE-1");
    });

    const workersBtn = host.querySelector(
      'aside [data-sidebar-footer="true"] button[data-dispatch-paused="true"]'
    ) as HTMLButtonElement | null;
    expect(workersBtn).not.toBeNull();
    expect(workersBtn?.getAttribute("data-state")).toBe("paused");
    expect(workersBtn?.className).toContain("bg-status-active-bg");
    expect(workersBtn?.className).toContain("text-status-active-fg");
    expect(workersBtn?.getAttribute("title")).toBe("Paused · 2 Workers (1B/1R · 1 busy)");
    expect(workersBtn?.getAttribute("aria-label")).toBe(
      "Dispatch paused — 2 Workers (1 builder, 1 reviewer) — view in Telemetry"
    );
    expect(workersBtn?.textContent).toContain("Paused · 2 Workers (1B/1R · 1 busy)");
  });

  it("shows idle workers state and omits Admin and Load Demo Data when actor lacks actors:read and devMode is false", async () => {
    stubMemoryLocalStorage();
    stubMatchMedia(true);
    stubWorkspaceApi({
      devMode: false,
      actor: makeActorUser({
        displayName: "Restricted Builder",
        role: "builder_agent",
        scopes: ["tasks:read"],
      }),
      workers: { connectedCount: 0, idleCount: 0, busyCount: 0, drainingCount: 0, workers: [] },
    });
    window.history.replaceState(null, "", "/?project=CORE&tab=board");

    const host = mountSolid(() => <App />);

    await vi.waitFor(() => {
      expect(host.textContent).toContain("CORE-1");
    });

    const sidebarFooter = host.querySelector('aside [data-sidebar-footer="true"]') as HTMLElement;
    expect(sidebarFooter).not.toBeNull();

    const workersBtn = sidebarFooter.querySelector(
      'button[aria-label*="view in Telemetry"]'
    ) as HTMLButtonElement | null;
    expect(workersBtn).not.toBeNull();
    expect(workersBtn?.getAttribute("data-state")).toBe("idle");
    expect(workersBtn?.getAttribute("title")).toBe("0 Workers");

    expect(sidebarFooter.querySelector('a[href="/admin"]')).toBeNull();
    expect(findButtonByText(sidebarFooter, "Load Demo Data")).toBeUndefined();
    expect(sidebarFooter.querySelector('[aria-label="Color theme"]')).not.toBeNull();

    const accountRow = sidebarFooter.querySelector('[title="Restricted Builder (builder_agent)"]');
    expect(accountRow).not.toBeNull();
    expect(accountRow?.textContent).toContain("Restricted Builder");
    expect(accountRow?.textContent).toContain("builder_agent");
  });

  it("falls back safely to open when localStorage throws", () => {
    const getItem = vi.fn(() => {
      throw new Error("storage blocked");
    });
    const setItem = vi.fn(() => {
      throw new Error("storage blocked");
    });
    vi.stubGlobal("localStorage", {
      getItem,
      setItem,
      removeItem: vi.fn(),
      clear: vi.fn(),
      key: vi.fn(),
      length: 0,
    });

    expect(readStoredSidebarOpen()).toBe(true);
    expect(() => writeStoredSidebarOpen(false)).not.toThrow();
    expect(getItem).toHaveBeenCalledWith(SIDEBAR_OPEN_STORAGE_KEY);
    expect(setItem).toHaveBeenCalledWith(SIDEBAR_OPEN_STORAGE_KEY, "false");
  });

  it("keeps sidebar hidden by default on mobile, renders footer controls, marks skip link inert, and closes drawer on backdrop, Escape, nav, Admin, and Workers", async () => {
    const storage = stubMemoryLocalStorage();
    const media = stubMatchMedia(false);
    stubWorkspaceApi({ pendingGateCount: 1, quarantinedCount: 0 });
    storage.setItem(SIDEBAR_OPEN_STORAGE_KEY, "true");
    window.history.replaceState(null, "", "/?project=CORE&tab=board");

    const host = mountSolid(() => <App />);

    await vi.waitFor(() => {
      expect(host.textContent).toContain("CORE-1");
    });

    const skipLink = host.querySelector('a[href="#main-content"]') as HTMLAnchorElement | null;
    const sidebar = host.querySelector("aside");
    const header = host.querySelector("header");
    const main = host.querySelector("main");
    const toggleButton = header?.querySelector(
      'button[aria-label="Show navigation sidebar"]'
    ) as HTMLButtonElement | null;

    expect(skipLink?.hasAttribute("inert")).toBe(false);
    expect(sidebar?.getAttribute("data-sidebar-mode")).toBe("mobile");
    expect(sidebar?.getAttribute("data-state")).toBe("closed");
    expect(toggleButton?.getAttribute("aria-expanded")).toBe("false");
    expect(host.querySelector('[data-sidebar-backdrop="true"]')).toBeNull();

    toggleButton?.click();
    flush();
    expect(sidebar?.getAttribute("data-state")).toBe("open");
    expect(toggleButton?.getAttribute("aria-expanded")).toBe("true");
    const dialog = sidebar?.querySelector('[role="dialog"][aria-modal="true"]');
    expect(dialog).not.toBeNull();
    const mobileFooter = dialog?.querySelector('[data-sidebar-footer="true"]');
    expect(mobileFooter).not.toBeNull();
    expect(mobileFooter?.querySelector('button[aria-label*="view in Telemetry"]')).not.toBeNull();
    expect(mobileFooter?.querySelector('a[href="/admin"]')).not.toBeNull();
    expect(findButtonByText(mobileFooter as HTMLElement, "Load Demo Data")).toBeDefined();
    expect(mobileFooter?.querySelector('[aria-label="Color theme"]')).not.toBeNull();
    expect(mobileFooter?.querySelector('[title="Operator (human)"]')).not.toBeNull();

    const backdrop = host.querySelector('[data-sidebar-backdrop="true"]') as HTMLElement | null;
    const toastRegion = document.body.querySelector(
      'section[data-side="bottom"][data-align="end"]'
    ) as HTMLElement | null;
    expect(backdrop).not.toBeNull();
    expect(skipLink?.hasAttribute("inert")).toBe(true);
    expect(header?.hasAttribute("inert")).toBe(true);
    expect(main?.hasAttribute("inert")).toBe(true);
    expect(toastRegion).not.toBeNull();
    expect(toastRegion?.hasAttribute("inert")).toBe(true);

    backdrop?.click();
    flush();
    expect(sidebar?.getAttribute("data-state")).toBe("closed");
    expect(host.querySelector('[data-sidebar-backdrop="true"]')).toBeNull();
    expect(skipLink?.hasAttribute("inert")).toBe(false);
    expect(header?.hasAttribute("inert")).toBe(false);
    expect(main?.hasAttribute("inert")).toBe(false);
    expect(toastRegion?.hasAttribute("inert")).toBe(false);
    expect(document.activeElement).toBe(toggleButton);

    toggleButton?.click();
    flush();
    expect(sidebar?.getAttribute("data-state")).toBe("open");
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    flush();
    expect(sidebar?.getAttribute("data-state")).toBe("closed");
    expect(skipLink?.hasAttribute("inert")).toBe(false);
    expect(toastRegion?.hasAttribute("inert")).toBe(false);
    expect(document.activeElement).toBe(toggleButton);

    toggleButton?.click();
    flush();
    expect(sidebar?.getAttribute("data-state")).toBe("open");
    const closeButton = sidebar?.querySelector(
      'button[aria-label="Close navigation sidebar"]'
    ) as HTMLButtonElement | null;
    expect(closeButton).not.toBeNull();
    closeButton?.click();
    flush();
    expect(sidebar?.getAttribute("data-state")).toBe("closed");
    expect(document.activeElement).toBe(toggleButton);

    toggleButton?.click();
    flush();
    expect(sidebar?.getAttribute("data-state")).toBe("open");
    const telemetryTab = Array.from(sidebar?.querySelectorAll('[role="tab"]') ?? []).find((el) =>
      (el.textContent ?? "").includes("Telemetry")
    ) as HTMLElement | undefined;
    expect(telemetryTab).toBeDefined();
    telemetryTab?.click();
    flush();
    expect(sidebar?.getAttribute("data-state")).toBe("closed");
    expect(document.activeElement).toBe(toggleButton);
    await vi.waitFor(() => {
      expect(window.location.search).toContain("tab=telemetry");
    });

    toggleButton?.click();
    flush();
    expect(sidebar?.getAttribute("data-state")).toBe("open");
    const activeTelemetryTab = Array.from(sidebar?.querySelectorAll('[role="tab"]') ?? []).find(
      (el) => (el.textContent ?? "").includes("Telemetry")
    ) as HTMLElement | undefined;
    activeTelemetryTab?.click();
    flush();
    expect(sidebar?.getAttribute("data-state")).toBe("closed");
    expect(document.activeElement).toBe(toggleButton);

    toggleButton?.click();
    flush();
    expect(sidebar?.getAttribute("data-state")).toBe("open");
    const mobileAdminLink = sidebar?.querySelector(
      '[data-sidebar-footer="true"] a[href="/admin"]'
    ) as HTMLAnchorElement | null;
    expect(mobileAdminLink).not.toBeNull();
    mobileAdminLink?.click();
    flush();
    expect(sidebar?.getAttribute("data-state")).toBe("closed");
    expect(skipLink?.hasAttribute("inert")).toBe(false);
    expect(toastRegion?.hasAttribute("inert")).toBe(false);
    expect(document.activeElement).toBe(toggleButton);
    await vi.waitFor(() => {
      expect(window.location.pathname).toBe("/admin");
    });

    toggleButton?.click();
    flush();
    expect(sidebar?.getAttribute("data-state")).toBe("open");
    const mobileWorkersBtn = sidebar?.querySelector(
      '[data-sidebar-footer="true"] button[aria-label*="view in Telemetry"]'
    ) as HTMLButtonElement | null;
    expect(mobileWorkersBtn).not.toBeNull();
    mobileWorkersBtn?.click();
    flush();
    expect(sidebar?.getAttribute("data-state")).toBe("closed");
    expect(document.activeElement).toBe(toggleButton);
    await vi.waitFor(() => {
      expect(window.location.pathname).toBe("/");
      expect(window.location.search).toContain("tab=telemetry");
    });

    expect(storage.getItem(SIDEBAR_OPEN_STORAGE_KEY)).toBe("true");

    media.setMatches(true);
    flush();
    expect(sidebar?.getAttribute("data-sidebar-mode")).toBe("desktop");
    expect(sidebar?.getAttribute("data-state")).toBe("open");
  });

  it("traps Tab and Shift+Tab focus inside the open mobile drawer while skipping hidden and disabled elements", async () => {
    const storage = stubMemoryLocalStorage();
    stubMatchMedia(false);
    stubWorkspaceApi({ pendingGateCount: 1, quarantinedCount: 0 });
    storage.setItem(SIDEBAR_OPEN_STORAGE_KEY, "true");
    window.history.replaceState(null, "", "/?project=CORE&tab=board");

    const host = mountSolid(() => <App />);

    await vi.waitFor(() => {
      expect(host.textContent).toContain("CORE-1");
    });

    const toggleButton = host.querySelector(
      'header button[aria-label="Show navigation sidebar"]'
    ) as HTMLButtonElement | null;
    toggleButton?.click();
    flush();

    const dialog = host.querySelector(
      'aside [role="dialog"][aria-modal="true"]'
    ) as HTMLElement | null;
    expect(dialog).not.toBeNull();

    // Inject hidden, disabled, aria-disabled, aria-hidden, and inert elements to verify filtering
    const ignoredHidden = document.createElement("button");
    ignoredHidden.hidden = true;
    ignoredHidden.textContent = "Hidden";
    const ignoredDisplayNone = document.createElement("button");
    ignoredDisplayNone.style.display = "none";
    ignoredDisplayNone.textContent = "DisplayNone";
    const ignoredDisabled = document.createElement("button");
    ignoredDisabled.disabled = true;
    ignoredDisabled.textContent = "Disabled";
    const ignoredAriaDisabled = document.createElement("button");
    ignoredAriaDisabled.setAttribute("aria-disabled", "true");
    ignoredAriaDisabled.textContent = "AriaDisabled";
    const ignoredInert = document.createElement("button");
    ignoredInert.setAttribute("inert", "");
    ignoredInert.textContent = "Inert";
    dialog?.append(
      ignoredHidden,
      ignoredDisplayNone,
      ignoredDisabled,
      ignoredAriaDisabled,
      ignoredInert
    );

    const focusables = Array.from(
      dialog?.querySelectorAll<HTMLElement>("a[href], button:not([disabled]), [tabindex]") ?? []
    ).filter(
      (el) =>
        !el.hidden &&
        el.tabIndex >= 0 &&
        el.style.display !== "none" &&
        el.getAttribute("aria-disabled") !== "true" &&
        !el.hasAttribute("inert")
    );
    expect(focusables.length).toBeGreaterThanOrEqual(2);
    const first = focusables[0] as HTMLElement;
    const last = focusables[focusables.length - 1] as HTMLElement;

    // Wait for initial focus microtask to place focus on close button (first focusable)
    await Promise.resolve();
    expect(document.activeElement).toBe(first);

    // Shift+Tab from first element wraps to last visible enabled element
    const shiftTabEvent = new KeyboardEvent("keydown", {
      key: "Tab",
      shiftKey: true,
      bubbles: true,
      cancelable: true,
    });
    document.dispatchEvent(shiftTabEvent);
    expect(shiftTabEvent.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(last);

    // Tab from last element wraps back to first
    const tabEvent = new KeyboardEvent("keydown", {
      key: "Tab",
      bubbles: true,
      cancelable: true,
    });
    document.dispatchEvent(tabEvent);
    expect(tabEvent.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(first);

    // Tab while focus is outside the dialog pulls focus back to first element
    (document.activeElement as HTMLElement | null)?.blur();
    expect(document.activeElement).toBe(document.body);
    const outsideTabEvent = new KeyboardEvent("keydown", {
      key: "Tab",
      bubbles: true,
      cancelable: true,
    });
    document.dispatchEvent(outsideTabEvent);
    expect(outsideTabEvent.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(first);

    // Shift+Tab while focus is outside the dialog pulls focus back to last element
    (document.activeElement as HTMLElement | null)?.blur();
    const outsideShiftTabEvent = new KeyboardEvent("keydown", {
      key: "Tab",
      shiftKey: true,
      bubbles: true,
      cancelable: true,
    });
    document.dispatchEvent(outsideShiftTabEvent);
    expect(outsideShiftTabEvent.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(last);

    // Tab from a middle focusable element does not get intercepted
    if (focusables.length >= 3) {
      const middle = focusables[1] as HTMLElement;
      middle.focus();
      expect(document.activeElement).toBe(middle);
      expect(middle).not.toBe(first);
      expect(middle).not.toBe(last);
      const middleTabEvent = new KeyboardEvent("keydown", {
        key: "Tab",
        bubbles: true,
        cancelable: true,
      });
      document.dispatchEvent(middleTabEvent);
      expect(middleTabEvent.defaultPrevented).toBe(false);
    }

    // Pressing Escape restores focus to the sidebar toggle button and releases the trap
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    flush();
    expect(document.activeElement).toBe(toggleButton);

    const postCloseTabEvent = new KeyboardEvent("keydown", {
      key: "Tab",
      bubbles: true,
      cancelable: true,
    });
    document.dispatchEvent(postCloseTabEvent);
    expect(postCloseTabEvent.defaultPrevented).toBe(false);
  });

  it("does not steal focus to the sidebar toggle when switching tabs on desktop", async () => {
    const storage = stubMemoryLocalStorage();
    stubMatchMedia(true);
    stubWorkspaceApi({ pendingGateCount: 0, quarantinedCount: 0 });
    storage.setItem(SIDEBAR_OPEN_STORAGE_KEY, "true");
    window.history.replaceState(null, "", "/?project=CORE&tab=board");

    const host = mountSolid(() => <App />);

    await vi.waitFor(() => {
      expect(host.textContent).toContain("CORE-1");
    });

    const toggleButton = host.querySelector(
      'header button[aria-label="Collapse navigation sidebar"]'
    ) as HTMLButtonElement | null;
    const telemetryTab = Array.from(host.querySelectorAll('aside [role="tab"]')).find((el) =>
      (el.textContent ?? "").includes("Telemetry")
    ) as HTMLElement | undefined;
    expect(telemetryTab).toBeDefined();
    telemetryTab?.focus();
    telemetryTab?.click();
    flush();
    expect(document.activeElement).not.toBe(toggleButton);
  });

  it("keeps sidebar and toggle visible across ticket and /admin routes and navigates back to workspace tabs from /admin", async () => {
    stubMemoryLocalStorage();
    stubMatchMedia(true);
    stubWorkspaceApi({ pendingGateCount: 1, quarantinedCount: 0 });
    window.history.replaceState(null, "", "/tickets/CORE-1");

    const host = mountSolid(() => <App />);

    await vi.waitFor(() => {
      expect(host.textContent).toContain("Implement statechart verification");
    });

    expect(host.querySelector("aside")).not.toBeNull();
    expect(
      host.querySelector('header button[aria-label="Collapse navigation sidebar"]')
    ).not.toBeNull();

    const dagTab = Array.from(host.querySelectorAll('aside [role="tab"]')).find((el) =>
      (el.textContent ?? "").includes("Dependency DAG")
    ) as HTMLElement | undefined;
    expect(dagTab).toBeDefined();
    dagTab?.click();
    flush();
    await vi.waitFor(() => {
      expect(window.location.pathname).toBe("/");
      expect(window.location.search).toContain("tab=dag");
    });

    window.history.replaceState(null, "", "/?project=CORE&tab=inbox");
    window.dispatchEvent(new PopStateEvent("popstate"));
    flush();
    await vi.waitFor(() => {
      const inboxTab = Array.from(host.querySelectorAll('aside [role="tab"]')).find((el) =>
        (el.textContent ?? "").includes("Approval Inbox")
      );
      expect(inboxTab?.getAttribute("aria-selected")).toBe("true");
    });

    const adminLink = host.querySelector(
      'aside [data-sidebar-footer="true"] a[href="/admin"]'
    ) as HTMLAnchorElement | null;
    expect(adminLink).not.toBeNull();
    adminLink?.click();
    flush();

    await vi.waitFor(() => {
      expect(window.location.pathname).toBe("/admin");
    });

    expect(host.querySelector("aside")).not.toBeNull();
    expect(host.querySelector("aside")?.getAttribute("data-state")).toBe("open");
    expect(
      host.querySelector('header button[aria-label="Collapse navigation sidebar"]')
    ).not.toBeNull();

    const activeAdminLink = host.querySelector(
      'aside [data-sidebar-footer="true"] a[href="/admin"]'
    );
    expect(activeAdminLink?.getAttribute("aria-current")).toBe("page");
    expect(host.querySelector('aside [role="tab"][aria-selected="true"]')).toBeNull();

    const dagTabFromAdmin = Array.from(host.querySelectorAll('aside [role="tab"]')).find((el) =>
      (el.textContent ?? "").includes("Dependency DAG")
    ) as HTMLElement | undefined;
    dagTabFromAdmin?.click();
    flush();
    await vi.waitFor(() => {
      expect(window.location.pathname).toBe("/");
      expect(window.location.search).toContain("tab=dag");
    });

    const adminLinkAgain = host.querySelector(
      'aside [data-sidebar-footer="true"] a[href="/admin"]'
    ) as HTMLAnchorElement | null;
    adminLinkAgain?.click();
    flush();
    await vi.waitFor(() => {
      expect(window.location.pathname).toBe("/admin");
    });

    const workersBtnFromAdmin = host.querySelector(
      'aside [data-sidebar-footer="true"] button[aria-label*="view in Telemetry"]'
    ) as HTMLButtonElement | null;
    expect(workersBtnFromAdmin).not.toBeNull();
    workersBtnFromAdmin?.click();
    flush();
    await vi.waitFor(() => {
      expect(window.location.pathname).toBe("/");
      expect(window.location.search).toContain("tab=telemetry");
    });
  });

  it("renders Manual external link in sidebar footer on desktop, mobile drawer, and without actors:read scope", async () => {
    expect(buildManualPath()).toBe("/manual/");
    stubMemoryLocalStorage();
    const media = stubMatchMedia(true);
    stubWorkspaceApi({
      actor: {
        id: "viewer-1",
        displayName: "Viewer",
        role: "human",
        scopes: ["projects:read", "tasks:read"],
        authSource: "bearer",
      },
    });
    window.history.replaceState(null, "", "/?project=CORE&tab=board");

    const host = mountSolid(() => <App />);

    await vi.waitFor(() => {
      expect(host.textContent).toContain("CORE-1");
    });

    const footer = host.querySelector('aside [data-sidebar-footer="true"]');
    expect(footer?.querySelector('a[href="/admin"]')).toBeNull();
    const desktopManualLink = footer?.querySelector(
      'a[href="/manual/"]'
    ) as HTMLAnchorElement | null;
    expect(desktopManualLink).not.toBeNull();
    expect(desktopManualLink?.getAttribute("target")).toBe("_blank");
    expect(desktopManualLink?.getAttribute("rel")).toBe("noopener noreferrer");
    expect(desktopManualLink?.textContent).toContain("Manual");

    media.setMatches(false);
    flush();
    const toggleButton = host.querySelector(
      'header button[aria-label="Show navigation sidebar"]'
    ) as HTMLButtonElement | null;
    toggleButton?.click();
    flush();

    const sidebar = host.querySelector("aside");
    expect(sidebar?.getAttribute("data-state")).toBe("open");
    const mobileManualLink = sidebar?.querySelector(
      '[data-sidebar-footer="true"] a[href="/manual/"]'
    ) as HTMLAnchorElement | null;
    expect(mobileManualLink).not.toBeNull();
    expect(mobileManualLink?.getAttribute("target")).toBe("_blank");
    expect(mobileManualLink?.getAttribute("rel")).toBe("noopener noreferrer");

    let wasDefaultPrevented = false;
    mobileManualLink?.addEventListener("click", (event) => {
      wasDefaultPrevented = event.defaultPrevented;
      event.preventDefault();
    });
    mobileManualLink?.click();
    flush();

    expect(wasDefaultPrevented).toBe(false);
    expect(sidebar?.getAttribute("data-state")).toBe("closed");
  });

  it("renders error alert banner and omits Admin link when /api/v1/me fails", async () => {
    stubMemoryLocalStorage();
    stubMatchMedia(true);
    const { fetchMock } = stubWorkspaceApi();
    const baseImpl = fetchMock.getMockImplementation();
    if (!baseImpl) {
      throw new Error("Expected stubWorkspaceApi fetch mock implementation");
    }
    fetchMock.mockImplementation((input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).endsWith("/api/v1/me")) {
        return Promise.resolve(
          new Response(
            JSON.stringify({ error: { code: "INTERNAL_ERROR", message: "Auth backend down" } }),
            { status: 500, headers: { "Content-Type": "application/json" } }
          )
        );
      }
      return baseImpl(input, init);
    });
    window.history.replaceState(null, "", "/?project=CORE&tab=board");

    const host = mountSolid(() => <App />);

    await vi.waitFor(() => {
      expect(host.textContent).toContain("CORE-1");
    });

    const alert = host.querySelector('[role="alert"]');
    expect(alert).not.toBeNull();
    expect(alert?.textContent).toContain("Failed to load current actor");
    expect(alert?.textContent).toContain("Auth backend down");
    expect(host.querySelector('aside a[href="/admin"]')).toBeNull();
  });
});

describe("App mobile PWA UX", () => {
  let themeMeta: HTMLMetaElement | null = null;

  afterEach(() => {
    window.history.replaceState(null, "", "/");
    delete document.documentElement.dataset.theme;
    themeMeta?.remove();
    themeMeta = null;
  });

  it("renders MobileBottomNav with badge count on mobile, switches tabs, sets inert while drawer open, and omits on desktop", async () => {
    stubMemoryLocalStorage();
    stubMatchMedia(false);
    stubWorkspaceApi({ pendingGateCount: 2, quarantinedCount: 1 });
    window.history.replaceState(null, "", "/?project=CORE&tab=board");

    const host = mountSolid(() => <App />);

    await vi.waitFor(() => {
      expect(host.textContent).toContain("CORE-1");
    });

    const bottomNav = host.querySelector(
      'nav[data-mobile-bottom-nav="true"][aria-label="Mobile navigation"]'
    ) as HTMLElement | null;
    expect(bottomNav).not.toBeNull();

    const navButtons = Array.from(bottomNav?.querySelectorAll("button") ?? []);
    expect(navButtons).toHaveLength(6);
    expect(navButtons.map((btn) => btn.lastElementChild?.textContent?.trim())).toEqual([
      "Board",
      "DAG",
      "Inbox",
      "Coord",
      "Stats",
      "Settings",
    ]);
    expect(navButtons[0]?.getAttribute("aria-current")).toBe("page");
    expect(navButtons[2]?.textContent).toContain("3");
    expect(navButtons[2]?.getAttribute("aria-label")).toBe("Approval Inbox (3 pending)");

    navButtons[4]?.click();
    flush();
    await vi.waitFor(() => {
      expect(navButtons[4]?.getAttribute("aria-current")).toBe("page");
      expect(navButtons[0]?.getAttribute("aria-current")).toBeNull();
      expect(window.location.search).toContain("tab=telemetry");
    });

    const toggleButton = host.querySelector(
      'header button[aria-label="Show navigation sidebar"]'
    ) as HTMLButtonElement | null;
    expect(bottomNav?.hasAttribute("inert")).toBe(false);

    toggleButton?.click();
    flush();
    expect(bottomNav?.hasAttribute("inert")).toBe(true);

    const backdrop = host.querySelector('[data-sidebar-backdrop="true"]') as HTMLElement | null;
    backdrop?.click();
    flush();
    expect(bottomNav?.hasAttribute("inert")).toBe(false);

    cleanupAll();
    stubMatchMedia(true);
    const desktopHost = mountSolid(() => <App />);
    await vi.waitFor(() => {
      expect(desktopHost.textContent).toContain("CORE-1");
    });
    expect(desktopHost.querySelector('nav[data-mobile-bottom-nav="true"]')).toBeNull();
  });

  it("syncs meta[name='theme-color'] when switching between Dark, Light, and System", async () => {
    themeMeta = document.createElement("meta");
    themeMeta.setAttribute("name", "theme-color");
    themeMeta.setAttribute("content", "#ffffff");
    document.head.appendChild(themeMeta);

    stubMemoryLocalStorage();
    stubMatchMedia(true);
    stubWorkspaceApi();
    window.history.replaceState(null, "", "/?project=CORE&tab=board");

    const host = mountSolid(() => <App />);
    await vi.waitFor(() => {
      expect(host.textContent).toContain("CORE-1");
    });

    const themeControl = host.querySelector(
      'aside [data-sidebar-footer="true"] [aria-label="Color theme"]'
    ) as HTMLElement | null;
    expect(themeControl).not.toBeNull();
    const radios = Array.from(
      themeControl?.querySelectorAll('[role="radio"]') ?? []
    ) as HTMLElement[];
    expect(radios.map((el) => el.textContent?.trim())).toEqual(["System", "Light", "Dark"]);

    radios[2]?.click();
    flush();
    expect(themeMeta.getAttribute("content")).toBe("#111114");

    radios[1]?.click();
    flush();
    expect(themeMeta.getAttribute("content")).toBe("#ffffff");

    radios[0]?.click();
    flush();
    expect(themeMeta.getAttribute("content")).toBe("#111114");
  });

  it("renders offline banner when navigator.onLine is false and clears it on online recovery", async () => {
    let online = false;
    vi.spyOn(navigator, "onLine", "get").mockImplementation(() => online);

    stubMemoryLocalStorage();
    stubMatchMedia(false);
    stubWorkspaceApi();
    window.history.replaceState(null, "", "/?project=CORE&tab=board");

    const host = mountSolid(() => <App />);
    await vi.waitFor(() => {
      expect(host.textContent).toContain("CORE-1");
    });

    expect(host.querySelector('[data-offline-banner="true"]')).not.toBeNull();
    expect(host.querySelector('header [data-state="offline"]')).not.toBeNull();

    online = true;
    window.dispatchEvent(new Event("online"));
    flush();

    await vi.waitFor(() => {
      expect(host.querySelector('[data-offline-banner="true"]')).toBeNull();
    });
  });

  it("renders Get Started in the desktop sidebar with live completion badge and routes to tab=get-started", async () => {
    stubMemoryLocalStorage();
    stubMatchMedia(true);
    stubWorkspaceApi();
    window.history.replaceState(null, "", "/?project=CORE&tab=board");

    const host = mountSolid(() => <App />);
    await vi.waitFor(() => {
      expect(host.textContent).toContain("CORE-1");
    });

    const sidebar = host.querySelector('aside[data-sidebar-mode="desktop"]');
    expect(sidebar).not.toBeNull();
    const getStartedTab = Array.from(sidebar?.querySelectorAll('[role="tab"]') ?? []).find((el) =>
      (el.textContent ?? "").includes("Get Started")
    ) as HTMLElement | undefined;
    expect(getStartedTab).toBeDefined();
    expect(getStartedTab?.textContent).toContain("/5");

    getStartedTab?.click();
    flush();

    await vi.waitFor(() => {
      expect(window.location.search).toContain("tab=get-started");
      expect(host.textContent).toContain("Onboarding progress");
      expect(host.textContent).toContain("Project created");
      expect(host.textContent).toContain("Agent daemon connected");
    });
  });
});

describe("GetStartedView", () => {
  it("renders 5 steps, webhook URL, scope notes, collapsible Remote MCP snippet, and role-aware CTAs", async () => {
    const project = makeProject({
      id: "proj-gs",
      key: "GSAPP",
      name: "Get Started App",
      trustBoundaryGlobs: ["src/auth/**", "migrations/**"],
    });
    const repo: ProjectRepositoryRecord = {
      id: "repo-gs",
      projectId: project.id,
      provider: "github",
      owner: "acme",
      repo: "gs-app",
      defaultBranch: "main",
      installationId: 42,
      autoMergeEnabled: false,
    };
    const vcsSettings: ProjectVcsSettings = {
      projectId: project.id,
      provider: "github",
      enabled: true,
      webhookUrl: "https://pm.example.com/webhooks/projects/proj-gs/github",
      config: {
        apiBaseUrl: "https://api.github.com",
        appId: null,
        defaultInstallationId: null,
      },
      secretsStatus: {
        hasWebhookSecret: true,
        hasPrivateKey: false,
        hasAccessToken: false,
      },
      updatedAt: "2026-01-01T00:00:00.000Z",
    };
    const workers: WorkerClientsResponse = {
      projectId: project.id,
      connectedCount: 3,
      idleCount: 2,
      busyCount: 1,
      drainingCount: 0,
      dispatchPaused: false,
      dispatchPausedAt: null,
      dispatchPausedBy: null,
      dispatchPausedReason: null,
      workers: [
        {
          clientId: "b1",
          projectId: project.id,
          actorId: "builder-1",
          actorDisplayName: "Builder 1",
          clientName: "builder-1",
          role: "builder",
          reviewFocus: null,
          isAdvisory: false,
          hostname: "dev-1",
          lane: null,
          runtime: "agy",
          model: null,
          effort: null,
          maxConcurrency: 1,
          activeJobs: [],
          completedCount: 0,
          failedCount: 0,
          version: "0.1.0",
          status: "busy",
          connected: true,
          connectedAt: "2026-01-01T00:00:00.000Z",
          lastHeartbeatAt: "2026-01-01T00:00:00.000Z",
          disconnectedAt: null,
        },
        {
          clientId: "r1",
          projectId: project.id,
          actorId: "reviewer-1",
          actorDisplayName: "Reviewer 1",
          clientName: "reviewer-1",
          role: "reviewer",
          reviewFocus: "code",
          isAdvisory: false,
          hostname: "dev-2",
          lane: null,
          runtime: "codex",
          model: null,
          effort: null,
          maxConcurrency: 1,
          activeJobs: [],
          completedCount: 0,
          failedCount: 0,
          version: "0.1.0",
          status: "idle",
          connected: true,
          connectedAt: "2026-01-01T00:00:00.000Z",
          lastHeartbeatAt: "2026-01-01T00:00:00.000Z",
          disconnectedAt: null,
        },
        {
          clientId: "triage1",
          projectId: project.id,
          actorId: "triage-1",
          actorDisplayName: "Triage 1",
          clientName: "triage-1",
          role: "triage",
          reviewFocus: null,
          isAdvisory: false,
          hostname: "dev-3",
          lane: null,
          runtime: "codex",
          model: null,
          effort: null,
          maxConcurrency: 1,
          activeJobs: [],
          completedCount: 0,
          failedCount: 0,
          version: "0.1.0",
          status: "idle",
          connected: true,
          connectedAt: "2026-01-01T00:00:00.000Z",
          lastHeartbeatAt: "2026-01-01T00:00:00.000Z",
          disconnectedAt: null,
        },
        {
          clientId: "triage-offline",
          projectId: project.id,
          actorId: "triage-2",
          actorDisplayName: "Triage 2",
          clientName: "triage-2",
          role: "triage",
          reviewFocus: null,
          isAdvisory: false,
          hostname: "dev-4",
          lane: null,
          runtime: "claude",
          model: null,
          effort: null,
          maxConcurrency: 1,
          activeJobs: [],
          completedCount: 0,
          failedCount: 0,
          version: "0.1.0",
          status: "disconnected",
          connected: false,
          connectedAt: "2026-01-01T00:00:00.000Z",
          lastHeartbeatAt: "2026-01-01T00:00:00.000Z",
          disconnectedAt: "2026-01-01T00:01:00.000Z",
        },
      ],
    };

    const onNavigateTab = vi.fn();
    const onOpenNewItem = vi.fn();
    const onNavigateAdmin = vi.fn();
    const onNavigateDevice = vi.fn();

    const host = mountSolid(() => (
      <GetStartedView
        project={project}
        repositories={[repo]}
        vcsSettings={vcsSettings}
        workerClients={workers}
        board={{
          project,
          items: [],
          countsByStatus: makeCountsByStatus(),
          verdictsByWorkItemId: {},
          usageByWorkItemId: {},
        }}
        canWriteProjects={false}
        canWriteTasks={false}
        origin="https://pm.example.com"
        onNavigateTab={onNavigateTab}
        onOpenNewItem={onOpenNewItem}
        onNavigateAdmin={onNavigateAdmin}
        onNavigateDevice={onNavigateDevice}
      />
    ));

    expect(host.textContent).toContain("4/5 complete");
    const manualLink = host.querySelector('a[href="/manual/"]') as HTMLAnchorElement | null;
    expect(manualLink).not.toBeNull();
    expect(manualLink?.getAttribute("target")).toBe("_blank");
    expect(manualLink?.getAttribute("rel")).toBe("noopener noreferrer");
    expect(manualLink?.textContent).toContain("Visual Manual");
    expect(host.textContent).toContain("proj-gs");
    expect(host.textContent).toContain("src/auth/**");
    expect(host.textContent).toContain("acme/gs-app");
    expect(host.textContent).toContain("https://pm.example.com/webhooks/projects/proj-gs/github");
    const workerBreakdown = host.querySelector(
      '[data-worker-breakdown="true"]'
    ) as HTMLElement | null;
    expect(workerBreakdown).not.toBeNull();
    expect(workerBreakdown?.textContent).toContain("3 connected");
    expect(workerBreakdown?.textContent).toContain("1 builder");
    expect(workerBreakdown?.textContent).toContain("1 reviewer");
    expect(workerBreakdown?.textContent).toContain("1 triage");
    expect(workerBreakdown?.textContent).toContain("2 idle");
    expect(workerBreakdown?.textContent).toContain("1 busy");
    expect(host.textContent).toContain(
      "projectz-builder setup --url https://pm.example.com --project GSAPP"
    );
    expect(host.textContent).toContain(
      "projectz-reviewer setup --url https://pm.example.com --project GSAPP"
    );
    expect(host.textContent).toContain(
      "projectz-triage setup --url https://pm.example.com --project GSAPP"
    );
    expect(host.textContent).toContain("projectz-onboard configure-mcp --harness all");
    expect(host.textContent).toContain("projectz-onboard smoke-mcp --harness all");
    expect(host.textContent).toContain("must exit 0 before projectz-triage is ready");
    expect(host.textContent).toContain("/projectz-onboard");
    expect(host.querySelectorAll('[data-scope-note="projects:write"]')).toHaveLength(2);

    // Remote MCP section starts collapsed
    expect(host.textContent).not.toContain("<TRIAGE_TOKEN>");
    const mcpToggle = findButtonByText(host, "Remote MCP & manual tokens");
    expect(mcpToggle).toBeDefined();
    expect(mcpToggle?.getAttribute("aria-expanded")).toBe("false");

    mcpToggle?.click();
    flush();
    expect(mcpToggle?.getAttribute("aria-expanded")).toBe("true");
    expect(host.textContent).toContain("<TRIAGE_TOKEN>");
    expect(host.textContent).toContain("<BUILDER_TOKEN>");
    expect(host.textContent).toContain("<REVIEWER_TOKEN>");
    expect(host.textContent).toContain("https://pm.example.com/mcp");
    expect(host.textContent).toContain("ACTOR_SEPARATION_VIOLATION");

    const adminLink = host.querySelector('a[href="/admin"]') as HTMLAnchorElement | null;
    const deviceLink = host.querySelector('a[href="/device"]') as HTMLAnchorElement | null;
    adminLink?.click();
    deviceLink?.click();
    expect(onNavigateAdmin).toHaveBeenCalledTimes(1);
    expect(onNavigateDevice).toHaveBeenCalledTimes(1);

    const settingsBtn = findButtonByText(host, "Manage in Settings");
    settingsBtn?.click();
    expect(onNavigateTab).toHaveBeenCalledWith("settings");

    const boardBtn = findButtonByText(host, "Go to Board");
    expect(boardBtn).toBeDefined();
    boardBtn?.click();
    expect(onNavigateTab).toHaveBeenCalledWith("board");
    expect(onOpenNewItem).not.toHaveBeenCalled();

    // When actor has tasks:write, Step 5 opens the New Work Item dialog
    cleanupAll();
    const writerHost = mountSolid(() => (
      <GetStartedView
        project={project}
        repositories={[repo]}
        vcsSettings={vcsSettings}
        workerClients={workers}
        board={{
          project,
          items: [],
          countsByStatus: makeCountsByStatus(),
          verdictsByWorkItemId: {},
          usageByWorkItemId: {},
        }}
        canWriteProjects={true}
        canWriteTasks={true}
        origin="https://pm.example.com"
        onNavigateTab={onNavigateTab}
        onOpenNewItem={onOpenNewItem}
        onNavigateAdmin={onNavigateAdmin}
        onNavigateDevice={onNavigateDevice}
      />
    ));

    expect(writerHost.querySelectorAll('[data-scope-note="projects:write"]')).toHaveLength(0);
    const newItemBtn = findButtonByText(writerHost, "New Work Item");
    expect(newItemBtn).toBeDefined();
    newItemBtn?.click();
    flush();

    const menuItems = Array.from(document.body.querySelectorAll('[role="menuitem"]'));
    expect(menuItems.map((el) => el.getAttribute("data-create-mode"))).toEqual([
      "bug",
      "feature",
      "improvement",
      "full",
    ]);
    expect(document.body.textContent).toContain("Bug");
    expect(document.body.textContent).toContain("Feature");
    expect(document.body.textContent).toContain("Improvement");
    expect(document.body.textContent).toContain("Full form…");

    const bugItem = document.body.querySelector('[data-create-mode="bug"]') as HTMLElement | null;
    bugItem?.click();
    flush();
    expect(onOpenNewItem).toHaveBeenCalledTimes(1);
    expect(onOpenNewItem).toHaveBeenCalledWith("bug");
  });
});

describe("NewWorkItemMenu", () => {
  it("opens dropdown with ordered presets, separator, and full form, invoking onSelectMode and closing", () => {
    const onSelectMode = vi.fn();
    const host = mountSolid(() => <NewWorkItemMenu onSelectMode={onSelectMode} />);

    const trigger = findButtonByText(host, "New Work Item");
    expect(trigger).toBeDefined();

    const modes = ["bug", "feature", "improvement", "full"] as const;
    for (const mode of modes) {
      trigger?.click();
      flush();

      const popup = document.body.querySelector('[role="menu"]');
      expect(popup).not.toBeNull();
      const children = Array.from(popup?.children ?? []);
      expect(
        children.map((el) => el.getAttribute("data-create-mode") ?? el.getAttribute("role"))
      ).toEqual(["bug", "feature", "improvement", "separator", "full"]);

      const item = document.body.querySelector(
        `[data-create-mode="${mode}"]`
      ) as HTMLElement | null;
      expect(item).not.toBeNull();
      item?.click();
      flush();

      expect(onSelectMode).toHaveBeenLastCalledWith(mode);
      expect(document.body.querySelector('[role="menu"]')).toBeNull();
    }

    expect(onSelectMode).toHaveBeenCalledTimes(modes.length);
  });
});

describe("QuickWorkItemDialog", () => {
  it("renders distinct copy, badge, placeholders, and strictly two editable inputs for each preset", () => {
    const presets: QuickWorkItemPreset[] = ["bug", "feature", "improvement"];

    for (const preset of presets) {
      cleanupAll();
      mountSolid(() => (
        <QuickWorkItemDialog
          preset={preset}
          projectId="proj-1"
          onClose={vi.fn()}
          onCreated={vi.fn()}
        />
      ));
      flush();

      const config = QUICK_WORK_ITEM_PRESETS[preset];
      expect(document.body.textContent).toContain(config.dialogTitle);
      expect(document.body.textContent).toContain(config.badgeLabel);
      expect(document.body.textContent).toContain(config.submitLabel);
      expect(document.body.textContent).toContain("Created in Backlog for PM triage.");

      const form = document.body.querySelector("form") as HTMLFormElement;
      const inputs = form.querySelectorAll('input:not([type="file"]), textarea, select');
      expect(inputs).toHaveLength(2);

      const titleInput = form.querySelector('input[type="text"]') as HTMLInputElement;
      const descriptionArea = form.querySelector("textarea") as HTMLTextAreaElement;
      expect(titleInput.type).toBe("text");
      expect(titleInput.hasAttribute("data-autofocus")).toBe(true);
      expect(titleInput.getAttribute("placeholder")).toBe(config.titlePlaceholder);
      expect(descriptionArea.getAttribute("placeholder")).toBe(config.descriptionPlaceholder);
    }
  });

  it("validates empty, whitespace, and >240-char title plus empty description without calling fetch", () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    mountSolid(() => (
      <QuickWorkItemDialog preset="bug" projectId="proj-1" onClose={vi.fn()} onCreated={vi.fn()} />
    ));
    flush();

    const form = document.body.querySelector("form") as HTMLFormElement;
    const titleInput = form.querySelector("input") as HTMLInputElement;
    const descriptionArea = form.querySelector("textarea") as HTMLTextAreaElement;

    // Empty submit
    form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    flush();
    expect(form.querySelector('[role="alert"]')).not.toBeNull();
    expect(form.textContent).toContain("Enter a concise title for the work item.");
    expect(form.textContent).toContain("Provide a short description for PM triage.");
    expect(fetchMock).not.toHaveBeenCalled();

    // Whitespace-only title & description
    setInputValue(titleInput, "   ");
    setInputValue(descriptionArea, "   \n  ");
    form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    flush();
    expect(form.textContent).toContain("Enter a concise title for the work item.");
    expect(form.textContent).toContain("Provide a short description for PM triage.");
    expect(fetchMock).not.toHaveBeenCalled();

    // Title > 240 chars with valid description
    setInputValue(titleInput, "x".repeat(241));
    setInputValue(descriptionArea, "Valid description");
    form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    flush();
    expect(form.textContent).toContain("Title must be 240 characters or fewer.");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("posts backlog brief payload with exact preset mapping and resets on success", async () => {
    const cases: Array<{
      preset: QuickWorkItemPreset;
      expectedType: string;
      expectedLabels: string[];
    }> = [
      { preset: "bug", expectedType: "bug", expectedLabels: [] },
      { preset: "feature", expectedType: "feature", expectedLabels: [] },
      { preset: "improvement", expectedType: "chore", expectedLabels: ["improvement"] },
    ];

    for (const testCase of cases) {
      cleanupAll();
      const createdItem = makeWorkItem({
        id: `wi-${testCase.preset}`,
        itemKey: "CORE-99",
        title: `Quick ${testCase.preset}`,
        status: "backlog",
      });
      const fetchMock = vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            command: "create_work_item",
            workItem: createdItem,
            permalink: "http://localhost/tickets/CORE-99",
          }),
          {
            status: 201,
            headers: { "Content-Type": "application/json" },
          }
        )
      );
      vi.stubGlobal("fetch", fetchMock);

      const onCreated = vi.fn();
      const onClose = vi.fn();
      mountSolid(() => (
        <QuickWorkItemDialog
          preset={testCase.preset}
          projectId="proj-1"
          onClose={onClose}
          onCreated={onCreated}
        />
      ));
      flush();

      const form = document.body.querySelector("form") as HTMLFormElement;
      const titleInput = form.querySelector("input") as HTMLInputElement;
      const descriptionArea = form.querySelector("textarea") as HTMLTextAreaElement;
      setInputValue(titleInput, `  Quick ${testCase.preset}  `);
      setInputValue(descriptionArea, `  Short description for ${testCase.preset}  `);
      flush();

      form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
      await vi.waitFor(() => {
        expect(onCreated).toHaveBeenCalledWith(createdItem);
      });
      expect(onClose).toHaveBeenCalledTimes(1);

      expect(fetchMock).toHaveBeenCalledWith(
        "/api/v1/projects/proj-1/commands",
        expect.objectContaining({ method: "POST" })
      );
      const reqInit = fetchMock.mock.calls[0]?.[1] as RequestInit | undefined;
      expect(JSON.parse(String(reqInit?.body ?? "{}"))).toEqual({
        type: "create_work_item",
        itemType: testCase.expectedType,
        title: `Quick ${testCase.preset}`,
        specMarkdown: `Short description for ${testCase.preset}`,
        acceptanceCriteria: [],
        status: "backlog",
        priority: 2,
        labels: testCase.expectedLabels,
        isBrief: true,
      });
      expect(titleInput.value).toBe("");
      expect(descriptionArea.value).toBe("");
    }
  });

  it("keeps dialog open and preserves input when API returns an error", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({ error: { code: "INTERNAL_ERROR", message: "Server rejected item" } }),
        {
          status: 500,
          headers: { "Content-Type": "application/json" },
        }
      )
    );
    vi.stubGlobal("fetch", fetchMock);

    const onCreated = vi.fn();
    const onClose = vi.fn();
    mountSolid(() => (
      <QuickWorkItemDialog
        preset="feature"
        projectId="proj-1"
        onClose={onClose}
        onCreated={onCreated}
      />
    ));
    flush();

    const form = document.body.querySelector("form") as HTMLFormElement;
    const titleInput = form.querySelector("input") as HTMLInputElement;
    const descriptionArea = form.querySelector("textarea") as HTMLTextAreaElement;
    setInputValue(titleInput, "Add search shortcut");
    setInputValue(descriptionArea, "Open search with Cmd+K");
    flush();

    form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await vi.waitFor(() => {
      expect(form.querySelector('[role="alert"]')).not.toBeNull();
    });
    expect(form.textContent).toContain("Server rejected item");
    expect(onCreated).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
    expect(titleInput.value).toBe("Add search shortcut");
    expect(descriptionArea.value).toBe("Open search with Cmd+K");
  });

  it("resets fields when switching between presets and clears errors on reopen", () => {
    const [preset, setPreset] = createSignal<QuickWorkItemPreset | null>("bug");
    mountSolid(() => (
      <QuickWorkItemDialog
        preset={preset()}
        projectId="proj-1"
        onClose={vi.fn()}
        onCreated={vi.fn()}
      />
    ));
    flush();

    const form = document.body.querySelector("form") as HTMLFormElement;
    const titleInput = form.querySelector("input") as HTMLInputElement;
    const descriptionArea = form.querySelector("textarea") as HTMLTextAreaElement;
    setInputValue(titleInput, "Bug draft");
    setInputValue(descriptionArea, "Bug details");
    setPreset("feature");
    flush();

    expect(document.body.textContent).toContain("New Feature");
    expect(titleInput.value).toBe("");
    expect(descriptionArea.value).toBe("");

    // Submit empty to trigger error, close and reopen same preset
    form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    flush();
    expect(form.querySelector('[role="alert"]')).not.toBeNull();

    setPreset(null);
    flush();
    setPreset("feature");
    flush();
    expect(form.querySelector('[role="alert"]')).toBeNull();
  });

  it("uploads reference images via FormData without manual Content-Type and validates with Zod", async () => {
    const mediaRecord = {
      id: "med-1",
      workItemId: "wi-1",
      actorId: "actor-1",
      label: "Before screenshot",
      pairGroup: "login",
      pairRole: "before",
      r2Key: "media/wi-1/med-1.png",
      url: "https://example.com/media/wi-1/med-1.png",
      contentType: "image/png",
      byteSize: 4,
      sha256: "abc123",
      createdAt: "2027-01-01T00:00:00.000Z",
    };
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse({ media: mediaRecord }, 201));
    vi.stubGlobal("fetch", fetchMock);

    const file = new File([new Uint8Array([1, 2, 3, 4])], "before.png", { type: "image/png" });
    const uploaded = await uploadWorkItemMedia("wi/1", {
      file,
      label: "  Before screenshot  ",
      pairGroup: "  login  ",
      pairRole: "before",
    });

    expect(uploaded).toEqual(mediaRecord);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("/api/v1/work-items/wi%2F1/media");
    expect(init.method).toBe("POST");
    expect(init.credentials).toBe("same-origin");
    expect(init.headers).toBeUndefined();
    expect(init.body).toBeInstanceOf(FormData);
    const formData = init.body as FormData;
    expect(formData.get("file")).toBeInstanceOf(File);
    expect(formData.get("label")).toBe("Before screenshot");
    expect(formData.get("pairGroup")).toBe("login");
    expect(formData.get("pairRole")).toBe("before");
  });

  it("supports attach via file input, drag-drop, paste (without intercepting text), remove, and partial failure retry-only flow", async () => {
    let urlCounter = 0;
    const createObjectURL = vi.fn(() => `blob:http://localhost/img-${++urlCounter}`);
    const revokeObjectURL = vi.fn();
    vi.stubGlobal("URL", Object.assign(URL, { createObjectURL, revokeObjectURL }));

    const createdItem = makeWorkItem({
      id: "wi-media-1",
      itemKey: "CORE-121",
      title: "Visual bug",
      status: "backlog",
    });

    let mediaAttempt = 0;
    const fetchMock = vi.fn(async (input: RequestInfo | URL, _init?: RequestInit) => {
      const url = String(input);
      if (url === "/api/v1/projects/proj-1/commands") {
        return jsonResponse(
          {
            command: "create_work_item",
            workItem: createdItem,
            permalink: "http://localhost/tickets/CORE-121",
          },
          201
        );
      }
      if (url === "/api/v1/work-items/wi-media-1/media") {
        mediaAttempt += 1;
        // Fail the second image on initial batch, succeed on retry
        if (mediaAttempt === 2) {
          return jsonResponse(
            { error: { code: "INTERNAL_ERROR", message: "Upload failed for second" } },
            500
          );
        }
        return jsonResponse(
          {
            media: {
              id: `med-${mediaAttempt}`,
              workItemId: createdItem.id,
              actorId: "actor-1",
              label: `Image ${mediaAttempt}`,
              pairGroup: null,
              pairRole: null,
              r2Key: `media/${createdItem.id}/med-${mediaAttempt}.png`,
              url: `https://example.com/media/${createdItem.id}/med-${mediaAttempt}.png`,
              contentType: "image/png",
              byteSize: 8,
              sha256: `sha-${mediaAttempt}`,
              createdAt: "2027-01-01T00:00:00.000Z",
            },
          },
          201
        );
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    const warnSpy = vi.spyOn(toast, "warning");
    const onCreated = vi.fn();
    const onClose = vi.fn();

    mountSolid(() => (
      <QuickWorkItemDialog
        preset="bug"
        projectId="proj-1"
        onClose={onClose}
        onCreated={onCreated}
      />
    ));
    flush();

    const form = document.body.querySelector("form") as HTMLFormElement;
    const titleInput = form.querySelector('input[type="text"]') as HTMLInputElement;
    const descriptionArea = form.querySelector("textarea") as HTMLTextAreaElement;
    const fileInput = form.querySelector('input[type="file"]') as HTMLInputElement;
    const dropzone = form.querySelector('[aria-label="Reference image dropzone"]') as HTMLElement;

    // 1. Attach via file input
    const file1 = new File([new Uint8Array([1, 2, 3, 4])], "first.png", {
      type: "image/png",
      lastModified: 1,
    });
    Object.defineProperty(fileInput, "files", { configurable: true, value: [file1] });
    fileInput.dispatchEvent(new Event("change", { bubbles: true }));
    flush();
    expect(form.querySelectorAll("ul li")).toHaveLength(1);

    // 2. Attach via drag-and-drop
    const file2 = new File([new Uint8Array([5, 6, 7, 8])], "second.png", {
      type: "image/png",
      lastModified: 2,
    });
    const dropEvent = new Event("drop", { bubbles: true, cancelable: true });
    Object.defineProperty(dropEvent, "dataTransfer", { value: { files: [file2] } });
    dropzone.dispatchEvent(dropEvent);
    flush();
    expect(form.querySelectorAll("ul li")).toHaveLength(2);

    // 3. Plain text paste is NOT intercepted
    const textPasteEvent = new Event("paste", { bubbles: true, cancelable: true });
    Object.defineProperty(textPasteEvent, "clipboardData", {
      value: {
        items: [{ kind: "string", type: "text/plain", getAsFile: () => null }],
        files: [],
      },
    });
    form.dispatchEvent(textPasteEvent);
    flush();
    expect(textPasteEvent.defaultPrevented).toBe(false);
    expect(form.querySelectorAll("ul li")).toHaveLength(2);

    // 4. Image paste IS intercepted and attached
    const file3 = new File([new Uint8Array([9, 10, 11, 12])], "image.png", {
      type: "image/png",
      lastModified: 3,
    });
    const imgPasteEvent = new Event("paste", { bubbles: true, cancelable: true });
    Object.defineProperty(imgPasteEvent, "clipboardData", {
      value: {
        items: [{ kind: "file", type: "image/png", getAsFile: () => file3 }],
        files: [],
      },
    });
    form.dispatchEvent(imgPasteEvent);
    flush();
    expect(imgPasteEvent.defaultPrevented).toBe(true);
    expect(form.querySelectorAll("ul li")).toHaveLength(3);

    // 5. Remove third image and verify object URL revocation
    const removeBtn = form.querySelector(
      'button[aria-label="Remove image: Reference image 1"]'
    ) as HTMLButtonElement;
    expect(removeBtn).not.toBeNull();
    removeBtn.click();
    flush();
    expect(form.querySelectorAll("ul li")).toHaveLength(2);
    expect(revokeObjectURL).toHaveBeenCalledWith("blob:http://localhost/img-3");

    // 6. Submit -> create succeeds, image 1 succeeds, image 2 fails -> retry mode
    setInputValue(titleInput, "Visual bug");
    setInputValue(descriptionArea, "Button misaligned");
    flush();
    form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));

    await vi.waitFor(() => {
      expect(document.body.textContent).toContain("Retry Failed Uploads");
    });
    expect(onCreated).toHaveBeenCalledTimes(1);
    expect(onCreated).toHaveBeenCalledWith(createdItem);
    expect(onClose).not.toHaveBeenCalled();
    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(document.body.textContent).toContain("Done");
    expect(form.querySelectorAll("ul li")).toHaveLength(1);
    expect(form.textContent).toContain("Upload failed for second");
    expect(titleInput.disabled).toBe(true);
    expect(revokeObjectURL).toHaveBeenCalledWith("blob:http://localhost/img-1");

    // 7. Retry uploads ONLY failed image without re-calling create_work_item
    form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await vi.waitFor(() => {
      expect(onClose).toHaveBeenCalledTimes(1);
    });
    const commandCalls = fetchMock.mock.calls.filter(
      ([url]) => String(url) === "/api/v1/projects/proj-1/commands"
    );
    const mediaCalls = fetchMock.mock.calls.filter(
      ([url]) => String(url) === "/api/v1/work-items/wi-media-1/media"
    );
    expect(commandCalls).toHaveLength(1);
    expect(mediaCalls).toHaveLength(3);
    expect(onCreated).toHaveBeenCalledTimes(1);
    expect(revokeObjectURL).toHaveBeenCalledWith("blob:http://localhost/img-2");
  });
});

describe("NewWorkItemDialog", () => {
  it("supports image paste, Done closing retry mode without duplicate creation, and revokes object URLs on close", async () => {
    let urlCounter = 0;
    const createObjectURL = vi.fn(() => `blob:http://localhost/new-${++urlCounter}`);
    const revokeObjectURL = vi.fn();
    vi.stubGlobal("URL", Object.assign(URL, { createObjectURL, revokeObjectURL }));

    const createdItem = makeWorkItem({
      id: "wi-new-1",
      itemKey: "CORE-122",
      title: "Full dialog bug",
      status: "ready",
    });

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/v1/projects/proj-1/commands") {
        return jsonResponse(
          {
            command: "create_work_item",
            workItem: createdItem,
            permalink: "http://localhost/tickets/CORE-122",
          },
          201
        );
      }
      if (url === "/api/v1/work-items/wi-new-1/media") {
        return jsonResponse(
          { error: { code: "INTERNAL_ERROR", message: "Storage busy" } },
          500
        );
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    const [open, setOpen] = createSignal(true);
    const onCreated = vi.fn();
    const onClose = vi.fn(() => setOpen(false));

    mountSolid(() => (
      <NewWorkItemDialog
        open={open()}
        projectId="proj-1"
        repositories={[]}
        existingItems={[]}
        onClose={onClose}
        onCreated={onCreated}
      />
    ));
    flush();

    const form = document.body.querySelector("form") as HTMLFormElement;
    const titleInput = form.querySelector("input[required]") as HTMLInputElement;
    const specArea = form.querySelector("textarea[required]") as HTMLTextAreaElement;

    const pastedFile = new File([new Uint8Array([1, 2, 3])], "error_state.png", {
      type: "image/png",
      lastModified: 10,
    });
    const pasteEvent = new Event("paste", { bubbles: true, cancelable: true });
    Object.defineProperty(pasteEvent, "clipboardData", {
      value: {
        items: [{ kind: "file", type: "image/png", getAsFile: () => pastedFile }],
        files: [],
      },
    });
    form.dispatchEvent(pasteEvent);
    flush();
    expect(pasteEvent.defaultPrevented).toBe(true);
    expect(form.querySelectorAll("ul li")).toHaveLength(1);

    setInputValue(titleInput, "Full dialog bug");
    setInputValue(specArea, "Repro steps with screenshot");
    flush();

    form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await vi.waitFor(() => {
      expect(document.body.textContent).toContain("Retry Failed Uploads");
    });
    expect(onCreated).toHaveBeenCalledTimes(1);
    expect(form.textContent).toContain("Storage busy");

    const doneButton = findButtonByText(document.body, "Done");
    expect(doneButton).toBeDefined();
    doneButton?.click();
    flush();

    await vi.waitFor(() => {
      expect(onClose).toHaveBeenCalledTimes(1);
    });
    expect(revokeObjectURL).toHaveBeenCalledWith("blob:http://localhost/new-1");
    const commandCalls = fetchMock.mock.calls.filter(
      ([url]) => String(url) === "/api/v1/projects/proj-1/commands"
    );
    expect(commandCalls).toHaveLength(1);
  });
});

describe("VerdictSummaryPills", () => {
  it("renders nothing when verdicts array is empty", () => {
    const host = mountSolid(() => <VerdictSummaryPills verdicts={[]} />);
    expect(host.children.length).toBe(0);
  });

  it("renders compact pills with tones, advisory marker, blocker pluralization, and accessible metadata", () => {
    const verdicts: ReviewVerdictSummary[] = [
      makeVerdictSummary({
        id: "rv-1",
        focus: "code",
        verdict: "pass",
        isAdvisory: false,
        reviewedSha: "1111111abcdef",
        actorId: "reviewer-code",
        summary: "Clean implementation",
        blockerCount: 0,
      }),
      makeVerdictSummary({
        id: "rv-2",
        focus: "security",
        verdict: "block",
        isAdvisory: false,
        reviewedSha: "2222222abcdef",
        actorId: "reviewer-sec",
        summary: "Missing auth check",
        blockerCount: 2,
      }),
      makeVerdictSummary({
        id: "rv-3",
        focus: "docs",
        verdict: "error",
        isAdvisory: true,
        reviewedSha: "3333333abcdef",
        actorId: "reviewer-docs",
        summary: "Tool timeout",
        blockerCount: 1,
      }),
    ];

    const host = mountSolid(() => <VerdictSummaryPills verdicts={verdicts} mode="compact" />);

    const passPill = host.querySelector('[data-focus="code"][data-verdict="pass"]');
    expect(passPill).not.toBeNull();
    expect(passPill?.getAttribute("data-advisory")).toBe("false");
    expect(passPill?.className).toContain("bg-status-done-bg");
    expect(passPill?.className).toContain("text-status-done-fg");
    expect(passPill?.textContent).toContain("code: PASS");
    expect(passPill?.textContent).not.toContain("advisory");
    expect(passPill?.textContent).not.toContain("blocker");
    expect(passPill?.getAttribute("title")).toContain("SHA 1111111");
    expect(passPill?.getAttribute("title")).toContain("by reviewer-code");
    expect(passPill?.getAttribute("title")).toContain("Clean implementation");
    expect(passPill?.getAttribute("aria-label")).toBe(passPill?.getAttribute("title"));

    const blockPill = host.querySelector('[data-focus="security"][data-verdict="block"]');
    expect(blockPill).not.toBeNull();
    expect(blockPill?.className).toContain("bg-status-quarantine-bg");
    expect(blockPill?.className).toContain("text-status-quarantine-fg");
    expect(blockPill?.textContent).toContain("security: BLOCK");
    expect(blockPill?.textContent).toContain("2 blockers");
    expect(blockPill?.getAttribute("title")).toContain("SHA 2222222");
    expect(blockPill?.getAttribute("title")).toContain("by reviewer-sec");
    expect(blockPill?.getAttribute("title")).toContain("Missing auth check");

    const errorPill = host.querySelector('[data-focus="docs"][data-verdict="error"]');
    expect(errorPill).not.toBeNull();
    expect(errorPill?.getAttribute("data-advisory")).toBe("true");
    expect(errorPill?.className).toContain("bg-status-approval-bg");
    expect(errorPill?.className).toContain("text-status-approval-fg");
    expect(errorPill?.textContent).toContain("docs: ERROR");
    expect(errorPill?.textContent).toContain("advisory");
    expect(errorPill?.textContent).toContain("1 blocker");
    expect(errorPill?.getAttribute("title")).toContain("SHA 3333333");
    expect(errorPill?.getAttribute("title")).toContain("by reviewer-docs");
    expect(errorPill?.getAttribute("title")).toContain("Tool timeout");
  });

  it("renders detailed rows with short SHA, actorId, and XSS-escaped summary text", () => {
    const xssPayload = "<script>alert(1)</script>";
    const verdicts: ReviewVerdictSummary[] = [
      makeVerdictSummary({
        id: "rv-xss",
        focus: "security",
        verdict: "block",
        isAdvisory: true,
        reviewedSha: "deadbeef12345678",
        actorId: "reviewer-sec",
        summary: xssPayload,
        blockerCount: 1,
      }),
    ];

    const host = mountSolid(() => <VerdictSummaryPills verdicts={verdicts} mode="detailed" />);

    expect(host.querySelector("script")).toBeNull();
    expect(host.textContent).toContain("security: BLOCK");
    expect(host.textContent).toContain("advisory");
    expect(host.textContent).toContain("1 blocker");
    expect(host.textContent).toContain("deadbee");
    expect(host.textContent).not.toContain("deadbeef12345678");
    expect(host.textContent).toContain("reviewer-sec");
    expect(host.querySelector("p")?.textContent).toBe(xssPayload);
  });
});

describe("Verdict visibility in InboxView and BoardView", () => {
  it("InboxView renders latest reviewer verdicts immediately and empty notice when missing", () => {
    const inbox: ProjectInbox = {
      projectId: "proj-1",
      trustBoundaryGlobs: [],
      pendingGates: [
        {
          id: "gate-reviewed",
          workItemId: "wi-1",
          itemKey: "CORE-1",
          workItemTitle: "Reviewed gate item",
          gateType: "trust_boundary",
          status: "pending",
          reason: "Touched auth",
          requestedBy: "builder-1",
          decidedBy: null,
          decisionNote: null,
          decidedAt: null,
          createdAt: "2026-01-01T00:00:00.000Z",
        },
        {
          id: "gate-empty",
          workItemId: "wi-2",
          itemKey: "CORE-2",
          workItemTitle: "Unreviewed gate item",
          gateType: "trust_boundary",
          status: "pending",
          reason: "Touched infra",
          requestedBy: "builder-2",
          decidedBy: null,
          decisionNote: null,
          decidedAt: null,
          createdAt: "2026-01-01T00:00:00.000Z",
        },
      ],
      quarantinedItems: [
        makeWorkItem({
          id: "wi-3",
          itemKey: "CORE-3",
          title: "Reviewed quarantined item",
          status: "quarantined",
        }),
        makeWorkItem({
          id: "wi-4",
          itemKey: "CORE-4",
          title: "Unreviewed quarantined item",
          status: "quarantined",
        }),
      ],
      awaitingSpecApprovalItems: [],
      verdictsByWorkItemId: {
        "wi-1": [
          makeVerdictSummary({
            id: "rv-1",
            workItemId: "wi-1",
            focus: "security",
            verdict: "block",
            isAdvisory: true,
            reviewedSha: "abcdef1234567890",
            actorId: "rev-sec",
            summary: "Check CSRF token rotation",
            blockerCount: 2,
          }),
        ],
        "wi-3": [
          makeVerdictSummary({
            id: "rv-3",
            workItemId: "wi-3",
            focus: "code",
            verdict: "error",
            isAdvisory: false,
            reviewedSha: "9876543210fedcba",
            actorId: "rev-code",
            summary: "Reviewer crashed on diff",
            blockerCount: 1,
          }),
        ],
      },
    };

    const host = mountSolid(() => (
      <InboxView inbox={inbox} refreshNonce={-1} onSelectWorkItem={vi.fn()} onMutated={vi.fn()} />
    ));

    const gateCards = () => Array.from(host.querySelectorAll('article[data-kind="approval"]'));
    expect(gateCards()).toHaveLength(1);

    const reviewedGate = gateCards()[0] as HTMLElement;
    const reviewedGateText = reviewedGate.textContent ?? "";
    expect(reviewedGateText).toContain("Latest Reviewer Verdicts");
    expect(reviewedGateText).toContain("security: BLOCK");
    expect(reviewedGateText).toContain("advisory");
    expect(reviewedGateText).toContain("2 blockers");
    expect(reviewedGateText).toContain("abcdef1");
    expect(reviewedGateText).toContain("Check CSRF token rotation");
    expect(reviewedGateText.indexOf("Latest Reviewer Verdicts")).toBeLessThan(
      reviewedGateText.indexOf("Approve Gate")
    );

    selectInboxOption(host, "CORE-2");
    const unreviewedGate = gateCards()[0] as HTMLElement;
    expect(unreviewedGate.textContent).toContain("Latest Reviewer Verdicts");
    expect(unreviewedGate.textContent).toContain("No reviewer verdicts recorded yet");
    expect(unreviewedGate.textContent).not.toContain("security: BLOCK");

    selectInboxOption(host, "CORE-3");
    const quarantineCards = () =>
      Array.from(host.querySelectorAll('article[data-kind="quarantine"]'));
    expect(quarantineCards()).toHaveLength(1);

    const reviewedQuarantine = quarantineCards()[0] as HTMLElement;
    const reviewedQuarantineText = reviewedQuarantine.textContent ?? "";
    expect(reviewedQuarantineText).toContain("Latest Reviewer Verdicts");
    expect(reviewedQuarantineText).toContain("code: ERROR");
    expect(reviewedQuarantineText).toContain("1 blocker");
    expect(reviewedQuarantineText).toContain("9876543");
    expect(reviewedQuarantineText).toContain("Reviewer crashed on diff");
    expect(reviewedQuarantineText.indexOf("Latest Reviewer Verdicts")).toBeLessThan(
      reviewedQuarantineText.indexOf("Reset Quarantine Budget")
    );

    selectInboxOption(host, "CORE-4");
    const unreviewedQuarantine = quarantineCards()[0] as HTMLElement;
    expect(unreviewedQuarantine.textContent).toContain("Latest Reviewer Verdicts");
    expect(unreviewedQuarantine.textContent).toContain("No reviewer verdicts recorded yet");
    expect(unreviewedQuarantine.textContent).not.toContain("code: ERROR");
  });

  it("BoardView renders compact verdict pills only for reviewed items in Kanban and Verdicts column in List view", () => {
    const project = makeProject();
    const items: WorkItemRecord[] = [
      makeWorkItem({ id: "wi-1", itemKey: "CORE-1", title: "Reviewed item", status: "in_review" }),
      makeWorkItem({ id: "wi-2", itemKey: "CORE-2", title: "Unreviewed item", status: "ready" }),
    ];
    const board: ProjectBoard = {
      project,
      items,
      countsByStatus: makeCountsByStatus({ in_review: 1, ready: 1 }),
      verdictsByWorkItemId: {
        "wi-1": [
          makeVerdictSummary({
            id: "rv-1",
            workItemId: "wi-1",
            focus: "code",
            verdict: "pass",
            reviewedSha: "1234567890abcdef",
            actorId: "reviewer-code",
            summary: "Looks good",
            blockerCount: 0,
          }),
        ],
      },
      usageByWorkItemId: {},
    };

    const kanbanHost = mountSolid(() => (
      <BoardView
        board={board}
        viewMode="board"
        onViewModeChange={vi.fn()}
        canWriteTasks={true}
        onSelectWorkItem={vi.fn()}
        onOpenNewItem={vi.fn()}
        onMutated={vi.fn()}
      />
    ));

    const reviewedCard = kanbanHost.querySelector('[data-item-key="CORE-1"]');
    expect(reviewedCard?.querySelector('[data-verdict="pass"]')?.textContent).toContain(
      "code: PASS"
    );
    const unreviewedCard = kanbanHost.querySelector('[data-item-key="CORE-2"]');
    expect(unreviewedCard?.querySelector("[data-verdict]")).toBeNull();

    cleanupAll();
    const listHost = mountSolid(() => (
      <BoardView
        board={board}
        viewMode="list"
        onViewModeChange={vi.fn()}
        canWriteTasks={true}
        onSelectWorkItem={vi.fn()}
        onOpenNewItem={vi.fn()}
        onMutated={vi.fn()}
      />
    ));

    const headers = Array.from(listHost.querySelectorAll("thead th")).map((th) =>
      (th.textContent ?? "").trim()
    );
    const typeIdx = headers.indexOf("Type");
    const updatedIdx = headers.indexOf("Updated");
    const verdictsIdx = headers.indexOf("Verdicts");
    const leaseIdx = headers.indexOf("Lease / Agent");
    expect(updatedIdx).toBe(typeIdx + 1);
    expect(verdictsIdx).toBe(updatedIdx + 1);
    expect(leaseIdx).toBe(verdictsIdx + 1);

    const rows = Array.from(listHost.querySelectorAll("tbody tr"));
    const reviewedRow = rows.find((tr) => tr.textContent?.includes("CORE-1"));
    const reviewedCell = reviewedRow?.querySelector('td[data-label="Verdicts"]');
    expect(reviewedCell?.querySelector('[data-verdict="pass"]')?.textContent).toContain(
      "code: PASS"
    );

    const unreviewedRow = rows.find((tr) => tr.textContent?.includes("CORE-2"));
    const unreviewedCell = unreviewedRow?.querySelector('td[data-label="Verdicts"]');
    expect(unreviewedCell?.textContent?.trim()).toBe("—");

    cleanupAll();
    const emptyListHost = mountSolid(() => (
      <BoardView
        board={{
          project,
          items: [],
          countsByStatus: makeCountsByStatus(),
          verdictsByWorkItemId: {},
          usageByWorkItemId: {},
        }}
        viewMode="list"
        onViewModeChange={vi.fn()}
        canWriteTasks={true}
        onSelectWorkItem={vi.fn()}
        onOpenNewItem={vi.fn()}
        onMutated={vi.fn()}
      />
    ));
    expect(emptyListHost.querySelector("tbody td")?.getAttribute("colspan")).toBe("10");
  });

  it("InboxView enforces URL safety on primary PR links", async () => {
    const project = makeProject();
    const item = makeWorkItem({
      id: "wi-1",
      itemKey: "CORE-1",
      title: "Gated unsafe PR item",
      status: "awaiting_human_approval",
    });
    const detail = makeWorkItemDetail(item, project);
    detail.pullRequests = [
      {
        id: "pr-1",
        workItemId: "wi-1",
        repoId: "repo-1",
        prNumber: 12,
        prUrl: "javascript:alert(1)",
        branchName: "feat/unsafe",
        headSha: "abcdef1234567890",
        prState: "open",
        ciStatus: "success",
        verificationR2Key: null,
        lastSyncedAt: "2026-01-01T00:00:00.000Z",
      },
    ];
    const inbox: ProjectInbox = {
      projectId: project.id,
      trustBoundaryGlobs: [],
      pendingGates: [
        {
          id: "gate-1",
          workItemId: "wi-1",
          itemKey: "CORE-1",
          workItemTitle: "Gated unsafe PR item",
          gateType: "trust_boundary",
          status: "pending",
          reason: "Touched auth",
          requestedBy: "builder-1",
          decidedBy: null,
          decisionNote: null,
          decidedAt: null,
          createdAt: "2026-01-01T00:00:00.000Z",
        },
      ],
      quarantinedItems: [],
      awaitingSpecApprovalItems: [],
      verdictsByWorkItemId: {},
    };

    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(JSON.stringify(detail), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        })
      )
    );

    const host = mountSolid(() => (
      <InboxView inbox={inbox} refreshNonce={0} onSelectWorkItem={vi.fn()} onMutated={vi.fn()} />
    ));

    await vi.waitFor(() => {
      expect(host.textContent).toContain("feat/unsafe");
    });

    const article = host.querySelector('article[data-kind="approval"]') as HTMLElement;
    expect(article.querySelector("a[href]")).toBeNull();
    expect(article.textContent).toContain("PR #12");
  });

  it("TicketDetailView enforces URL safety on links/media and encodes R2 artifact hrefs", async () => {
    const project = makeProject();
    const item = makeWorkItem({
      id: "wi-1",
      itemKey: "CORE-1",
      title: "URL safety ticket",
      status: "in_review",
    });
    const detail = makeWorkItemDetail(item, project);
    detail.artifactUris = [
      { r2Key: "artifacts/wi-1/evil.json", uri: "javascript:alert(1)" },
      { r2Key: "artifacts/wi-1/report #1?.json", uri: "" },
      { r2Key: "artifacts/wi-1/cp #1?.json", uri: "" },
    ];
    detail.pullRequests = [
      {
        id: "pr-1",
        workItemId: "wi-1",
        repoId: "repo-1",
        prNumber: 1,
        prUrl: "javascript:alert(1)",
        branchName: "feat/unsafe-pr",
        headSha: "1111111122222222",
        prState: "open",
        ciStatus: "pending",
        verificationR2Key: null,
        lastSyncedAt: "2026-01-01T00:00:00.000Z",
      },
      {
        id: "pr-2",
        workItemId: "wi-1",
        repoId: "repo-1",
        prNumber: 2,
        prUrl: "/pulls/1",
        branchName: "feat/safe-pr",
        headSha: "3333333344444444",
        prState: "open",
        ciStatus: "success",
        verificationR2Key: null,
        lastSyncedAt: "2026-01-01T00:00:00.000Z",
      },
    ];
    detail.media = [
      {
        id: "m-1",
        workItemId: "wi-1",
        actorId: "builder-1",
        label: "Bad shot",
        pairGroup: null,
        pairRole: null,
        r2Key: "media/bad.png",
        url: "javascript:alert(1)",
        contentType: "image/png",
        byteSize: 12,
        sha256: "abc",
        createdAt: "2026-01-01T00:00:00.000Z",
      },
      {
        id: "m-2",
        workItemId: "wi-1",
        actorId: "builder-1",
        label: "Good shot",
        pairGroup: null,
        pairRole: null,
        r2Key: "media/a.png",
        url: "/media/a.png",
        contentType: "image/png",
        byteSize: 12,
        sha256: "def",
        createdAt: "2026-01-01T00:00:00.000Z",
      },
    ];
    detail.checkpoints = [
      {
        id: "cp-1",
        workItemId: "wi-1",
        fencingToken: 1,
        actorId: "builder-1",
        summary: "Unsafe checkpoint artifact",
        decisions: [],
        filesTouched: [],
        gitBranch: null,
        gitHeadSha: null,
        nextStep: "Fix URL check",
        turnsUsedDelta: 1,
        costUsdDelta: 0.1,
        artifactR2Key: "artifacts/wi-1/evil.json",
        createdAt: "2026-01-01T00:00:00.000Z",
      },
      {
        id: "cp-2",
        workItemId: "wi-1",
        fencingToken: 2,
        actorId: "builder-1",
        summary: "Encoded checkpoint artifact",
        decisions: [],
        filesTouched: [],
        gitBranch: null,
        gitHeadSha: null,
        nextStep: "Done",
        turnsUsedDelta: 1,
        costUsdDelta: 0.1,
        artifactR2Key: "artifacts/wi-1/cp #1?.json",
        createdAt: "2026-01-01T00:00:00.000Z",
      },
    ];

    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(JSON.stringify(detail), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        })
      )
    );

    const host = mountSolid(() => (
      <TicketDetailView
        idOrKey="CORE-1"
        refreshNonce={0}
        backLabel="Back to Board"
        backHref="/?project=CORE&tab=board"
        onNavigateWorkspace={vi.fn()}
        onNavigateTicket={vi.fn()}
        onTicketLoaded={vi.fn()}
        onMutated={vi.fn()}
      />
    ));

    await vi.waitFor(() => {
      expect(host.textContent).toContain("URL safety ticket");
    });

    clickDetailTab(host, "Reviews");
    const reviewHrefs = Array.from(host.querySelectorAll("a[href]")).map(
      (a) => a.getAttribute("href") ?? ""
    );
    expect(reviewHrefs.some((h) => h.startsWith("javascript:"))).toBe(false);
    expect(reviewHrefs).toContain("/pulls/1");
    expect(reviewHrefs).toContain("/api/v1/artifacts/wi-1/report%20%231%3F.json");
    expect(host.textContent).toContain("artifacts/wi-1/evil.json");

    clickDetailTab(host, "Media");
    const mediaHrefs = Array.from(host.querySelectorAll("a[href]")).map(
      (a) => a.getAttribute("href") ?? ""
    );
    const imgSrcs = Array.from(host.querySelectorAll("img[src]")).map(
      (img) => img.getAttribute("src") ?? ""
    );
    expect(mediaHrefs.some((h) => h.startsWith("javascript:"))).toBe(false);
    expect(imgSrcs.some((s) => s.startsWith("javascript:"))).toBe(false);
    expect(mediaHrefs).toContain("/media/a.png");
    expect(imgSrcs).toContain("/media/a.png");

    const badFigure = Array.from(host.querySelectorAll("figure")).find((f) =>
      f.textContent?.includes("Bad shot")
    );
    expect(badFigure).toBeDefined();
    expect(badFigure?.querySelector("a[href]")).toBeNull();
    expect(badFigure?.querySelector("img[src]")).toBeNull();
    expect((badFigure?.textContent ?? "").match(/Invalid media URL/g)).toHaveLength(1);

    clickDetailTab(host, "Activity");
    const activityHrefs = Array.from(host.querySelectorAll("a[href]")).map(
      (a) => a.getAttribute("href") ?? ""
    );
    expect(activityHrefs.some((h) => h.startsWith("javascript:"))).toBe(false);
    expect(activityHrefs).toContain("/api/v1/artifacts/wi-1/cp%20%231%3F.json");
    expect(host.textContent).toContain("artifacts/wi-1/evil.json");
  });

  it("WorkItemDialog enforces URL safety on PR and media links", async () => {
    const detail = makeWorkItemDetail(
      makeWorkItem({
        id: "wi-1",
        itemKey: "CORE-1",
        title: "Dialog URL safety",
        status: "in_review",
      })
    );
    detail.pullRequests = [
      {
        id: "pr-1",
        workItemId: "wi-1",
        repoId: "repo-1",
        prNumber: 1,
        prUrl: "javascript:alert(1)",
        branchName: "feat/unsafe-pr",
        headSha: "1111111122222222",
        prState: "open",
        ciStatus: "pending",
        verificationR2Key: null,
        lastSyncedAt: "2026-01-01T00:00:00.000Z",
      },
      {
        id: "pr-2",
        workItemId: "wi-1",
        repoId: "repo-1",
        prNumber: 2,
        prUrl: "/pulls/1",
        branchName: "feat/safe-pr",
        headSha: "3333333344444444",
        prState: "open",
        ciStatus: "success",
        verificationR2Key: null,
        lastSyncedAt: "2026-01-01T00:00:00.000Z",
      },
    ];
    detail.media = [
      {
        id: "m-1",
        workItemId: "wi-1",
        actorId: "builder-1",
        label: "Bad shot",
        pairGroup: null,
        pairRole: null,
        r2Key: "media/bad.png",
        url: "javascript:alert(1)",
        contentType: "image/png",
        byteSize: 12,
        sha256: "abc",
        createdAt: "2026-01-01T00:00:00.000Z",
      },
      {
        id: "m-2",
        workItemId: "wi-1",
        actorId: "builder-1",
        label: "Good shot",
        pairGroup: null,
        pairRole: null,
        r2Key: "media/a.png",
        url: "/media/a.png",
        contentType: "image/png",
        byteSize: 12,
        sha256: "def",
        createdAt: "2026-01-01T00:00:00.000Z",
      },
    ];

    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(JSON.stringify(detail), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        })
      )
    );

    mountSolid(() => (
      <WorkItemDialog
        workItemId="wi-1"
        refreshNonce={0}
        onClose={vi.fn()}
        onSelectWorkItem={vi.fn()}
        onMutated={vi.fn()}
      />
    ));

    await vi.waitFor(() => {
      expect(document.body.textContent).toContain("Dialog URL safety");
    });

    clickDetailTab(document.body, "Reviews");
    const reviewHrefs = Array.from(document.body.querySelectorAll("a[href]")).map(
      (a) => a.getAttribute("href") ?? ""
    );
    expect(reviewHrefs.some((h) => h.startsWith("javascript:"))).toBe(false);
    expect(reviewHrefs).toContain("/pulls/1");

    clickDetailTab(document.body, "Media");
    const mediaHrefs = Array.from(document.body.querySelectorAll("a[href]")).map(
      (a) => a.getAttribute("href") ?? ""
    );
    const imgSrcs = Array.from(document.body.querySelectorAll("img[src]")).map(
      (img) => img.getAttribute("src") ?? ""
    );
    expect(mediaHrefs.some((h) => h.startsWith("javascript:"))).toBe(false);
    expect(imgSrcs.some((s) => s.startsWith("javascript:"))).toBe(false);
    expect(mediaHrefs).toContain("/media/a.png");
    expect(imgSrcs).toContain("/media/a.png");

    const badFigure = Array.from(document.body.querySelectorAll("figure")).find((f) =>
      f.textContent?.includes("Bad shot")
    );
    expect(badFigure).toBeDefined();
    expect(badFigure?.querySelector("a[href]")).toBeNull();
    expect(badFigure?.querySelector("img[src]")).toBeNull();
    expect((badFigure?.textContent ?? "").match(/Invalid media URL/g)).toHaveLength(1);
  });
});

describe("App history and routing consolidation", () => {
  afterEach(() => {
    window.history.replaceState(null, "", "/");
    document.title = "";
  });

  it("registers exactly one popstate listener on window and removes it on unmount", async () => {
    stubMemoryLocalStorage();
    stubMatchMedia(true);
    stubWorkspaceApi();
    window.history.replaceState(null, "", "/?project=CORE&tab=board");

    const addSpy = vi.spyOn(window, "addEventListener");
    const removeSpy = vi.spyOn(window, "removeEventListener");

    const host = mountSolid(() => <App />);
    await vi.waitFor(() => {
      expect(host.textContent).toContain("CORE-1");
    });

    const addedPopState = addSpy.mock.calls.filter(([type]) => type === "popstate");
    expect(addedPopState).toHaveLength(1);

    cleanupAll();

    const removedPopState = removeSpy.mock.calls.filter(([type]) => type === "popstate");
    expect(removedPopState).toHaveLength(1);
    expect(removedPopState[0]?.[1]).toBe(addedPopState[0]?.[1]);
  });

  it("uses replaceState for initial canonicalization from / and preserves stored board view", async () => {
    const storage = stubMemoryLocalStorage();
    storage.setItem("agent-pm-board-view", "list");
    stubMatchMedia(true);
    stubWorkspaceApi();
    window.history.replaceState(null, "", "/");

    const replaceSpy = vi.spyOn(window.history, "replaceState");
    const pushSpy = vi.spyOn(window.history, "pushState");

    const host = mountSolid(() => <App />);
    await vi.waitFor(() => {
      expect(host.textContent).toContain("CORE-1");
      expect(`${window.location.pathname}${window.location.search}`).toBe(
        "/?project=CORE&tab=board&view=list"
      );
    });

    expect(replaceSpy).toHaveBeenCalledTimes(1);
    expect(replaceSpy).toHaveBeenCalledWith(null, "", "/?project=CORE&tab=board&view=list");
    expect(pushSpy).not.toHaveBeenCalled();
  });

  it("does not call replaceState on an already-canonical URL and pushes history entries on view, tab, and project switches while handling popstate without feedback loops", async () => {
    stubMemoryLocalStorage();
    stubMatchMedia(true);
    const docsProject = makeProject({
      id: "proj-2",
      key: "DOCS",
      name: "Documentation",
    });
    stubWorkspaceApi({ extraProjects: [docsProject] });
    window.history.replaceState(null, "", "/?project=CORE&tab=board");

    const origReplaceState = window.history.replaceState.bind(window.history);
    const replaceSpy = vi.spyOn(window.history, "replaceState");
    const pushSpy = vi.spyOn(window.history, "pushState");

    const host = mountSolid(() => <App />);
    await vi.waitFor(() => {
      expect(host.textContent).toContain("CORE-1");
    });

    expect(replaceSpy).not.toHaveBeenCalled();
    expect(pushSpy).not.toHaveBeenCalled();

    const listToggle = Array.from(
      host.querySelectorAll('[aria-label="Board display mode"] [role="radio"]')
    ).find((el) => (el.textContent ?? "").trim() === "List") as HTMLElement | undefined;
    expect(listToggle).toBeDefined();
    listToggle?.click();
    flush();

    await vi.waitFor(() => {
      expect(`${window.location.pathname}${window.location.search}`).toBe(
        "/?project=CORE&tab=board&view=list"
      );
    });
    expect(pushSpy).toHaveBeenLastCalledWith(null, "", "/?project=CORE&tab=board&view=list");
    expect(replaceSpy).not.toHaveBeenCalled();

    const telemetryTab = Array.from(host.querySelectorAll('aside [role="tab"]')).find((el) =>
      (el.textContent ?? "").includes("Telemetry")
    ) as HTMLElement | undefined;
    expect(telemetryTab).toBeDefined();
    telemetryTab?.click();
    flush();

    await vi.waitFor(() => {
      expect(`${window.location.pathname}${window.location.search}`).toBe(
        "/?project=CORE&tab=telemetry"
      );
    });
    expect(pushSpy).toHaveBeenCalledTimes(2);
    expect(pushSpy).toHaveBeenLastCalledWith(null, "", "/?project=CORE&tab=telemetry");
    expect(replaceSpy).not.toHaveBeenCalled();

    // Clicking the already-active tab must not push a duplicate history entry.
    telemetryTab?.click();
    flush();
    expect(pushSpy).toHaveBeenCalledTimes(2);
    expect(replaceSpy).not.toHaveBeenCalled();

    const projectLabel = Array.from(host.querySelectorAll("header label")).find(
      (el) => (el.textContent ?? "").trim() === "Project"
    );
    const projectTriggerId = projectLabel?.getAttribute("for");
    const projectTrigger = projectTriggerId ? document.getElementById(projectTriggerId) : null;
    expect(projectTrigger).not.toBeNull();
    projectTrigger?.click();
    flush();
    const docsOption = await vi.waitFor(() => {
      const found = Array.from(document.body.querySelectorAll('[role="option"]')).find((el) =>
        (el.textContent ?? "").includes("DOCS")
      );
      expect(found).toBeDefined();
      return found as HTMLElement;
    });
    docsOption.click();
    flush();

    await vi.waitFor(() => {
      expect(`${window.location.pathname}${window.location.search}`).toBe(
        "/?project=DOCS&tab=telemetry"
      );
    });
    expect(pushSpy).toHaveBeenCalledTimes(3);
    expect(pushSpy).toHaveBeenLastCalledWith(null, "", "/?project=DOCS&tab=telemetry");
    expect(replaceSpy).not.toHaveBeenCalled();

    pushSpy.mockClear();
    replaceSpy.mockClear();

    // Back to CORE telemetry.
    origReplaceState(null, "", "/?project=CORE&tab=telemetry");
    window.dispatchEvent(new PopStateEvent("popstate"));
    flush();
    await vi.waitFor(() => {
      expect(projectTrigger?.textContent).toContain("CORE");
      expect(telemetryTab?.getAttribute("aria-selected")).toBe("true");
    });
    expect(pushSpy).not.toHaveBeenCalled();
    expect(replaceSpy).not.toHaveBeenCalled();

    // Back to CORE board list view.
    origReplaceState(null, "", "/?project=CORE&tab=board&view=list");
    window.dispatchEvent(new PopStateEvent("popstate"));
    flush();
    await vi.waitFor(() => {
      const boardTab = Array.from(host.querySelectorAll('aside [role="tab"]')).find((el) =>
        (el.textContent ?? "").includes("Board")
      );
      expect(boardTab?.getAttribute("aria-selected")).toBe("true");
      const activeListToggle = Array.from(
        host.querySelectorAll('[aria-label="Board display mode"] [role="radio"]')
      ).find((el) => (el.textContent ?? "").trim() === "List");
      expect(activeListToggle?.getAttribute("aria-checked")).toBe("true");
    });
    expect(pushSpy).not.toHaveBeenCalled();
    expect(replaceSpy).not.toHaveBeenCalled();

    // Back to CORE board kanban view.
    origReplaceState(null, "", "/?project=CORE&tab=board");
    window.dispatchEvent(new PopStateEvent("popstate"));
    flush();
    await vi.waitFor(() => {
      const activeBoardToggle = Array.from(
        host.querySelectorAll('[aria-label="Board display mode"] [role="radio"]')
      ).find((el) => (el.textContent ?? "").trim() === "Board");
      expect(activeBoardToggle?.getAttribute("aria-checked")).toBe("true");
    });
    expect(pushSpy).not.toHaveBeenCalled();
    expect(replaceSpy).not.toHaveBeenCalled();
  });

  it("writes the loaded ticket document.title once via the reactive effect", async () => {
    stubMemoryLocalStorage();
    stubMatchMedia(true);
    stubWorkspaceApi();
    window.history.replaceState(null, "", "/tickets/CORE-1");

    const titleDescriptor = Object.getOwnPropertyDescriptor(Document.prototype, "title");
    expect(titleDescriptor?.get).toBeDefined();
    expect(titleDescriptor?.set).toBeDefined();
    const writtenTitles: string[] = [];
    Object.defineProperty(document, "title", {
      configurable: true,
      get() {
        return titleDescriptor?.get?.call(this) ?? "";
      },
      set(value: string) {
        writtenTitles.push(value);
        titleDescriptor?.set?.call(this, value);
      },
    });

    try {
      const host = mountSolid(() => <App />);
      const expectedTitle = "CORE-1: Implement statechart verification | Agent PM Control Plane";
      await vi.waitFor(() => {
        expect(host.textContent).toContain("Implement statechart verification");
        expect(document.title).toBe(expectedTitle);
      });
      flush();

      expect(writtenTitles.filter((t) => t === expectedTitle)).toHaveLength(1);
    } finally {
      Reflect.deleteProperty(document, "title");
    }
  });
});

describe("PROJZ-26 scope gating and WorkItemDialog unification", () => {
  it("DagView disables dependency mutations and hides Remove buttons when canWriteTasks is false", () => {
    const dag: ProjectDag = {
      projectId: "proj-1",
      nodes: [
        {
          id: "wi-1",
          itemKey: "CORE-1",
          title: "Blocker item",
          status: "ready",
          priority: 1,
          type: "feature",
        },
        {
          id: "wi-2",
          itemKey: "CORE-2",
          title: "Blocked item",
          status: "blocked",
          priority: 1,
          type: "feature",
        },
      ],
      edges: [{ blockerId: "wi-1", blockedId: "wi-2" }],
      metrics: {
        layers: { "wi-1": 0, "wi-2": 1 },
        criticalPathIds: ["wi-1", "wi-2"],
        unlockImpact: { "wi-1": 1, "wi-2": 0 },
      },
    };

    const readOnlyHost = mountSolid(() => (
      <DagView dag={dag} canWriteTasks={false} onSelectWorkItem={vi.fn()} onMutated={vi.fn()} />
    ));

    expect(readOnlyHost.querySelector('[data-scope-note="tasks:write"]')?.textContent).toContain(
      "tasks:write"
    );
    const addButton = findButtonByText(readOnlyHost, "Add Dependency");
    expect(addButton?.disabled).toBe(true);
    expect(
      readOnlyHost.querySelector('button[aria-label="Remove blocker CORE-1 from CORE-2"]')
    ).toBeNull();
    const fitRadio = Array.from(readOnlyHost.querySelectorAll('[role="radio"]')).find(
      (el) => el.textContent?.trim() === "Fit"
    ) as HTMLElement | undefined;
    expect(fitRadio?.getAttribute("aria-disabled")).not.toBe("true");
    const selectTriggers = readOnlyHost.querySelectorAll('button[aria-haspopup="listbox"]');
    expect(selectTriggers.length).toBeGreaterThanOrEqual(2);
    for (const trigger of Array.from(selectTriggers)) {
      expect((trigger as HTMLButtonElement).disabled).toBe(true);
    }

    cleanupAll();
    const authorizedHost = mountSolid(() => (
      <DagView dag={dag} onSelectWorkItem={vi.fn()} onMutated={vi.fn()} />
    ));
    expect(authorizedHost.querySelector('[data-scope-note="tasks:write"]')).toBeNull();
    expect(findButtonByText(authorizedHost, "Add Dependency")?.disabled).toBe(false);
    expect(
      authorizedHost.querySelector('button[aria-label="Remove blocker CORE-1 from CORE-2"]')
    ).not.toBeNull();
  });

  it("InboxView hides gate decision and quarantine reset controls when canApproveGates is false", () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(JSON.stringify({}), {
          status: 404,
          headers: { "Content-Type": "application/json" },
        })
      )
    );

    const quarantinedItem = makeWorkItem({
      id: "wi-q",
      itemKey: "CORE-Q",
      title: "Quarantined item",
      status: "quarantined",
    });

    const inbox: ProjectInbox = {
      projectId: "proj-1",
      trustBoundaryGlobs: ["src/auth/**"],
      pendingGates: [
        {
          id: "gate-1",
          workItemId: "wi-g",
          itemKey: "CORE-G",
          workItemTitle: "Gate item",
          gateType: "trust_boundary",
          reason: "Touches auth code",
          requestedBy: "builder-1",
          status: "pending",
          decidedBy: null,
          decisionNote: null,
          createdAt: "2026-01-01T00:00:00.000Z",
          decidedAt: null,
        },
      ],
      quarantinedItems: [quarantinedItem],
      awaitingSpecApprovalItems: [],
      verdictsByWorkItemId: {},
    };

    const readOnlyHost = mountSolid(() => (
      <InboxView
        inbox={inbox}
        canApproveGates={false}
        refreshNonce={0}
        onSelectWorkItem={vi.fn()}
        onMutated={vi.fn()}
      />
    ));

    expect(
      readOnlyHost.querySelector('[data-scope-note="approvals:decide"]')?.textContent
    ).toContain("approvals:decide");
    expect(findButtonByText(readOnlyHost, "Approve Gate")).toBeUndefined();
    expect(findButtonByText(readOnlyHost, "Request Changes")).toBeUndefined();
    expect(findButtonByText(readOnlyHost, "Reset Quarantine Budget")).toBeUndefined();
    expect(readOnlyHost.textContent).not.toContain("Decision Note");
    expect(readOnlyHost.textContent).not.toContain("New Max Agent Turns");
    expect(findButtonByText(readOnlyHost, "Open ticket")).toBeDefined();
    expect(findButtonByText(readOnlyHost, "Inspect Full Context")).toBeUndefined();
    selectInboxOption(readOnlyHost, "CORE-Q");
    expect(findButtonByText(readOnlyHost, "Reset Quarantine Budget")).toBeUndefined();
    expect(readOnlyHost.textContent).not.toContain("New Max Agent Turns");
    expect(
      Array.from(readOnlyHost.querySelectorAll("button")).filter((button) =>
        (button.textContent ?? "").includes("Open ticket")
      )
    ).toHaveLength(1);

    cleanupAll();
    const authorizedHost = mountSolid(() => (
      <InboxView inbox={inbox} refreshNonce={0} onSelectWorkItem={vi.fn()} onMutated={vi.fn()} />
    ));

    expect(authorizedHost.querySelector('[data-scope-note="approvals:decide"]')).toBeNull();
    expect(findButtonByText(authorizedHost, "Approve Gate")).toBeDefined();
    expect(findButtonByText(authorizedHost, "Request Changes")).toBeDefined();
    expect(findButtonByText(authorizedHost, "Reset Quarantine Budget")).toBeUndefined();
    selectInboxOption(authorizedHost, "CORE-Q");
    expect(findButtonByText(authorizedHost, "Reset Quarantine Budget")).toBeDefined();
    expect(findButtonByText(authorizedHost, "Approve Gate")).toBeUndefined();
  });

  it("ProjectSettingsView gates VCS and repository mutations when canWriteProjects is false", () => {
    stubSettingsDeliveries();
    const project = makeProject();
    const providers = makeVcsProviders();
    const vcsSettings: ProjectVcsSettings = {
      projectId: project.id,
      provider: "github",
      enabled: true,
      config: {
        apiBaseUrl: "https://api.github.com",
        appId: "998877",
        defaultInstallationId: 12345,
      },
      secretsStatus: {
        hasPrivateKey: true,
        hasAccessToken: true,
        hasWebhookSecret: true,
      },
      webhookUrl: "https://control.example/webhooks/projects/proj-1/github",
      updatedAt: "2026-01-01T00:00:00.000Z",
    };
    const repos: ProjectRepositoryRecord[] = [
      {
        id: "repo-1",
        projectId: project.id,
        provider: "github",
        owner: "acme",
        repo: "projectz",
        defaultBranch: "main",
        installationId: 12345,
        autoMergeEnabled: true,
      },
    ];

    const readOnlyHost = mountSolid(() => (
      <ProjectSettingsView
        project={project}
        vcsSettings={vcsSettings}
        vcsProviders={providers}
        repositories={repos}
        canWriteProjects={false}
        onMutated={vi.fn()}
      />
    ));

    expect(readOnlyHost.querySelector('[data-scope-note="projects:write"]')?.textContent).toContain(
      "projects:write"
    );
    expect(findButtonByText(readOnlyHost, "Copy Webhook URL")?.disabled).toBe(false);
    expect(findButtonByText(readOnlyHost, "Generate")?.disabled).toBe(true);
    expect(findButtonByText(readOnlyHost, "Save VCS Settings")?.disabled).toBe(true);
    expect(findButtonByText(readOnlyHost, "Test Connection")?.disabled).toBe(true);
    expect(
      (readOnlyHost.querySelector('input[name="webhookSecret"]') as HTMLInputElement | null)
        ?.disabled
    ).toBe(true);
    expect(
      (readOnlyHost.querySelector('input[name="vcs-provider"]') as HTMLInputElement | null)
        ?.disabled
    ).toBe(true);
    expect(
      (
        readOnlyHost.querySelector(
          'button[aria-label="Auto-merge for acme/projectz"]'
        ) as HTMLButtonElement | null
      )?.disabled
    ).toBe(true);
    expect(findButtonByText(readOnlyHost, "Remove")).toBeUndefined();
    expect(readOnlyHost.textContent).toContain("Read-only");
    expect(findButtonByText(readOnlyHost, "Add Repository")).toBeUndefined();
    expect(findButtonByText(readOnlyHost, "Dry run")?.disabled).toBe(true);
    expect(findButtonByText(readOnlyHost, "Reconcile now")?.disabled).toBe(true);
    expect(findButtonByText(readOnlyHost, "Dry run")?.getAttribute("title")).toBe(
      "Requires projects:write"
    );

    cleanupAll();
    const authorizedHost = mountSolid(() => (
      <ProjectSettingsView
        project={project}
        vcsSettings={vcsSettings}
        vcsProviders={providers}
        repositories={repos}
        onMutated={vi.fn()}
      />
    ));
    expect(authorizedHost.querySelector('[data-scope-note="projects:write"]')).toBeNull();
    expect(findButtonByText(authorizedHost, "Save VCS Settings")?.disabled).toBe(false);
    expect(findButtonByText(authorizedHost, "Test Connection")?.disabled).toBe(false);
    expect(findButtonByText(authorizedHost, "Generate")?.disabled).toBe(false);
    expect(findButtonByText(authorizedHost, "Remove")).toBeDefined();
    expect(findButtonByText(authorizedHost, "Add Repository")).toBeDefined();
    expect(findButtonByText(authorizedHost, "Dry run")?.disabled).toBe(false);
    expect(findButtonByText(authorizedHost, "Reconcile now")?.disabled).toBe(false);
  });

  it("TicketDetailView gates edit, external resume, triage, approval gates, and quarantine reset by scope", async () => {
    const project = makeProject();
    const externalItem = makeWorkItem({
      id: "wi-ext",
      itemKey: "CORE-EXT",
      title: "Waiting externally",
      status: "awaiting_external",
      externalWait: {
        externalRef: "pr-123",
        checkCommand: "gh pr checks 123",
        remainingWork: "Merge after CI",
        gitHeadSha: "abcdef123456",
        pausedAt: "2026-01-01T00:00:00.000Z",
        actorId: "builder-1",
      },
    });
    const gateDetail = makeWorkItemDetail(externalItem, project);
    gateDetail.approvalGates = [
      {
        id: "gate-1",
        workItemId: "wi-ext",
        gateType: "trust_boundary",
        reason: "Needs human sign-off",
        requestedBy: "builder-1",
        status: "pending",
        decidedBy: null,
        decisionNote: null,
        createdAt: "2026-01-01T00:00:00.000Z",
        decidedAt: null,
      },
    ];

    vi.stubGlobal(
      "fetch",
      vi.fn().mockImplementation(() =>
        Promise.resolve(
          new Response(JSON.stringify(gateDetail), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          })
        )
      )
    );

    const readOnlyHost = mountSolid(() => (
      <TicketDetailView
        idOrKey="CORE-EXT"
        canWriteTasks={false}
        canApproveGates={false}
        refreshNonce={0}
        backLabel="Back"
        backHref="/"
        onNavigateWorkspace={vi.fn()}
        onNavigateTicket={vi.fn()}
        onTicketLoaded={vi.fn()}
        onMutated={vi.fn()}
      />
    ));

    await vi.waitFor(() => {
      expect(readOnlyHost.textContent).toContain("Waiting externally");
    });

    expect(findButtonByText(readOnlyHost, "Copy Link")).toBeDefined();
    expect(findButtonByText(readOnlyHost, "Edit Content")).toBeUndefined();
    expect(findButtonByText(readOnlyHost, "Resume to Ready")).toBeUndefined();
    expect(findButtonByText(readOnlyHost, "Approve Gate")).toBeUndefined();
    expect(findButtonByText(readOnlyHost, "Request Changes")).toBeUndefined();
    expect(
      readOnlyHost.querySelectorAll('[data-scope-note="tasks:write"]').length
    ).toBeGreaterThanOrEqual(2);
    expect(readOnlyHost.querySelector('[data-scope-note="approvals:decide"]')).not.toBeNull();
    expect(findButtonByText(readOnlyHost, "Apply lane")?.disabled).toBe(true);
    expect(findButtonByText(readOnlyHost, "Apply labels")?.disabled).toBe(true);

    cleanupAll();
    const quarantinedDetail = makeWorkItemDetail(
      makeWorkItem({
        id: "wi-q",
        itemKey: "CORE-Q",
        title: "Quarantined ticket",
        status: "quarantined",
      }),
      project
    );
    vi.stubGlobal(
      "fetch",
      vi.fn().mockImplementation(() =>
        Promise.resolve(
          new Response(JSON.stringify(quarantinedDetail), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          })
        )
      )
    );

    const qReadOnlyHost = mountSolid(() => (
      <TicketDetailView
        idOrKey="CORE-Q"
        canWriteTasks={true}
        canApproveGates={false}
        refreshNonce={0}
        backLabel="Back"
        backHref="/"
        onNavigateWorkspace={vi.fn()}
        onNavigateTicket={vi.fn()}
        onTicketLoaded={vi.fn()}
        onMutated={vi.fn()}
      />
    ));

    await vi.waitFor(() => {
      expect(qReadOnlyHost.textContent).toContain("Quarantined ticket");
    });
    expect(findButtonByText(qReadOnlyHost, "Edit Content")).toBeDefined();
    expect(findButtonByText(qReadOnlyHost, "Reset Quarantine Budget")).toBeUndefined();
    expect(qReadOnlyHost.querySelector('[data-scope-note="approvals:decide"]')).not.toBeNull();

    cleanupAll();
    const qAuthorizedHost = mountSolid(() => (
      <TicketDetailView
        idOrKey="CORE-Q"
        canWriteTasks={true}
        canApproveGates={true}
        refreshNonce={0}
        backLabel="Back"
        backHref="/"
        onNavigateWorkspace={vi.fn()}
        onNavigateTicket={vi.fn()}
        onTicketLoaded={vi.fn()}
        onMutated={vi.fn()}
      />
    ));

    await vi.waitFor(() => {
      expect(qAuthorizedHost.textContent).toContain("Quarantined ticket");
    });
    expect(findButtonByText(qAuthorizedHost, "Reset Quarantine Budget")).toBeDefined();
    expect(qAuthorizedHost.querySelector('[data-scope-note="approvals:decide"]')).toBeNull();
  });

  it("WorkItemDialog obeys server allowedActions as single source of truth paired with scope props", async () => {
    // 1. UPDATE_STATUS hidden when allowedActions is empty even when canWriteTasks is true.
    const readyNoActions = makeWorkItemDetail(
      makeWorkItem({
        id: "wi-1",
        itemKey: "CORE-1",
        title: "No server actions",
        status: "ready",
      })
    );
    readyNoActions.allowedActions = [];
    vi.stubGlobal(
      "fetch",
      vi.fn().mockImplementation(() =>
        Promise.resolve(
          new Response(JSON.stringify(readyNoActions), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          })
        )
      )
    );

    mountSolid(() => (
      <WorkItemDialog
        workItemId="wi-1"
        canWriteTasks={true}
        canApproveGates={true}
        refreshNonce={0}
        onClose={vi.fn()}
        onSelectWorkItem={vi.fn()}
        onMutated={vi.fn()}
      />
    ));

    await vi.waitFor(() => {
      expect(document.body.textContent).toContain("No server actions");
    });
    expect(document.body.querySelector('section[aria-label="Move status"]')).toBeNull();

    // 2. RESUME_FROM_EXTERNAL gated by both allowedActions and canWriteTasks.
    cleanupAll();
    const extItem = makeWorkItem({
      id: "wi-ext",
      itemKey: "CORE-EXT",
      title: "External item",
      status: "awaiting_external",
      externalWait: {
        externalRef: "ext-1",
        checkCommand: "echo ok",
        remainingWork: "Finish deploy",
        gitHeadSha: null,
        pausedAt: "2026-01-01T00:00:00.000Z",
        actorId: "builder-1",
      },
    });
    let currentDetail = withServerAllowedActions(makeWorkItemDetail(extItem));
    vi.stubGlobal(
      "fetch",
      vi.fn().mockImplementation(() =>
        Promise.resolve(
          new Response(JSON.stringify(currentDetail), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          })
        )
      )
    );

    mountSolid(() => (
      <WorkItemDialog
        workItemId="wi-ext"
        canWriteTasks={false}
        canApproveGates={true}
        refreshNonce={0}
        onClose={vi.fn()}
        onSelectWorkItem={vi.fn()}
        onMutated={vi.fn()}
      />
    ));
    await vi.waitFor(() => {
      expect(document.body.textContent).toContain("External item");
    });
    expect(findButtonByText(document.body, "Resume to Ready")).toBeUndefined();
    expect(document.body.querySelector('[data-scope-note="tasks:write"]')).not.toBeNull();

    cleanupAll();
    currentDetail = { ...currentDetail, allowedActions: [] };
    mountSolid(() => (
      <WorkItemDialog
        workItemId="wi-ext"
        canWriteTasks={true}
        canApproveGates={true}
        refreshNonce={0}
        onClose={vi.fn()}
        onSelectWorkItem={vi.fn()}
        onMutated={vi.fn()}
      />
    ));
    await vi.waitFor(() => {
      expect(document.body.textContent).toContain("External item");
    });
    expect(findButtonByText(document.body, "Resume to Ready")).toBeUndefined();

    cleanupAll();
    currentDetail = withServerAllowedActions(makeWorkItemDetail(extItem));
    mountSolid(() => (
      <WorkItemDialog
        workItemId="wi-ext"
        canWriteTasks={true}
        canApproveGates={true}
        refreshNonce={0}
        onClose={vi.fn()}
        onSelectWorkItem={vi.fn()}
        onMutated={vi.fn()}
      />
    ));
    await vi.waitFor(() => {
      expect(findButtonByText(document.body, "Resume to Ready")).toBeDefined();
    });

    // 3. DECIDE_APPROVAL_GATE gated by both allowedActions and canApproveGates.
    cleanupAll();
    const gateItem = makeWorkItem({
      id: "wi-gate",
      itemKey: "CORE-GATE",
      title: "Gate dialog item",
      status: "awaiting_human_approval",
    });
    const baseGateDetail = makeWorkItemDetail(gateItem);
    baseGateDetail.approvalGates = [
      {
        id: "gate-1",
        workItemId: "wi-gate",
        gateType: "trust_boundary",
        reason: "Auth boundary touched",
        requestedBy: "builder-1",
        status: "pending",
        decidedBy: null,
        decisionNote: null,
        createdAt: "2026-01-01T00:00:00.000Z",
        decidedAt: null,
      },
    ];
    currentDetail = withServerAllowedActions(baseGateDetail);
    mountSolid(() => (
      <WorkItemDialog
        workItemId="wi-gate"
        canWriteTasks={true}
        canApproveGates={false}
        refreshNonce={0}
        onClose={vi.fn()}
        onSelectWorkItem={vi.fn()}
        onMutated={vi.fn()}
      />
    ));
    await vi.waitFor(() => {
      expect(document.body.textContent).toContain("Gate dialog item");
    });
    expect(findButtonByText(document.body, "Approve Gate")).toBeUndefined();
    expect(findButtonByText(document.body, "Request Changes")).toBeUndefined();
    expect(document.body.querySelector('[data-scope-note="approvals:decide"]')).not.toBeNull();

    cleanupAll();
    currentDetail = { ...baseGateDetail, allowedActions: [] };
    mountSolid(() => (
      <WorkItemDialog
        workItemId="wi-gate"
        canWriteTasks={true}
        canApproveGates={true}
        refreshNonce={0}
        onClose={vi.fn()}
        onSelectWorkItem={vi.fn()}
        onMutated={vi.fn()}
      />
    ));
    await vi.waitFor(() => {
      expect(document.body.textContent).toContain("Gate dialog item");
    });
    expect(findButtonByText(document.body, "Approve Gate")).toBeUndefined();
    expect(findButtonByText(document.body, "Request Changes")).toBeUndefined();
    expect(document.body.querySelector('[data-scope-note="approvals:decide"]')).toBeNull();

    cleanupAll();
    currentDetail = withServerAllowedActions(baseGateDetail);
    mountSolid(() => (
      <WorkItemDialog
        workItemId="wi-gate"
        canWriteTasks={true}
        canApproveGates={true}
        refreshNonce={0}
        onClose={vi.fn()}
        onSelectWorkItem={vi.fn()}
        onMutated={vi.fn()}
      />
    ));
    await vi.waitFor(() => {
      expect(findButtonByText(document.body, "Approve Gate")).toBeDefined();
      expect(findButtonByText(document.body, "Request Changes")).toBeDefined();
    });

    // 4. RESET_QUARANTINE gated by both allowedActions and canApproveGates.
    cleanupAll();
    const qDetail = withServerAllowedActions(
      makeWorkItemDetail(
        makeWorkItem({
          id: "wi-q",
          itemKey: "CORE-Q",
          title: "Quarantined dialog item",
          status: "quarantined",
        })
      )
    );
    currentDetail = qDetail;
    mountSolid(() => (
      <WorkItemDialog
        workItemId="wi-q"
        canWriteTasks={true}
        canApproveGates={false}
        refreshNonce={0}
        onClose={vi.fn()}
        onSelectWorkItem={vi.fn()}
        onMutated={vi.fn()}
      />
    ));
    await vi.waitFor(() => {
      expect(document.body.textContent).toContain("Quarantined dialog item");
    });
    expect(findButtonByText(document.body, "Reset Quarantine Budget")).toBeUndefined();
    expect(document.body.querySelector('[data-scope-note="approvals:decide"]')).not.toBeNull();

    cleanupAll();
    currentDetail = { ...qDetail, allowedActions: [] };
    mountSolid(() => (
      <WorkItemDialog
        workItemId="wi-q"
        canWriteTasks={true}
        canApproveGates={true}
        refreshNonce={0}
        onClose={vi.fn()}
        onSelectWorkItem={vi.fn()}
        onMutated={vi.fn()}
      />
    ));
    await vi.waitFor(() => {
      expect(document.body.textContent).toContain("Quarantined dialog item");
    });
    expect(findButtonByText(document.body, "Reset Quarantine Budget")).toBeUndefined();

    cleanupAll();
    currentDetail = qDetail;
    mountSolid(() => (
      <WorkItemDialog
        workItemId="wi-q"
        canWriteTasks={true}
        canApproveGates={true}
        refreshNonce={0}
        onClose={vi.fn()}
        onSelectWorkItem={vi.fn()}
        onMutated={vi.fn()}
      />
    ));
    await vi.waitFor(() => {
      expect(findButtonByText(document.body, "Reset Quarantine Budget")).toBeDefined();
    });
  });

  it("BoardView renders review leases and specifying leases in both board and list views", () => {
    const project = makeProject();
    const futureIso = new Date(Date.now() + 10 * 60 * 1000).toISOString();
    const reviewItem = makeWorkItem({
      id: "wi-rev",
      itemKey: "CORE-REV",
      title: "Multi-focus review item",
      status: "in_review",
      reviewLeases: [
        {
          leaseId: "rlease-code",
          workItemId: "wi-rev",
          focus: "code",
          reviewedSha: "abc1234567890",
          actorId: "reviewer-code",
          expiresAt: futureIso,
        },
        {
          leaseId: "rlease-sec",
          workItemId: "wi-rev",
          focus: "security",
          reviewedSha: "def9876543210",
          actorId: "reviewer-sec",
          expiresAt: futureIso,
        },
      ],
    });
    const specItem = makeWorkItem({
      id: "wi-spec",
      itemKey: "CORE-SPEC",
      title: "Claimed specifying item",
      status: "specifying",
      activeLeaseActorId: "triage-1",
      activeFencingToken: 0,
      leaseExpiresAt: futureIso,
    });
    const board: ProjectBoard = {
      project,
      items: [reviewItem, specItem],
      countsByStatus: makeCountsByStatus({ in_review: 1, specifying: 1 }),
      verdictsByWorkItemId: {},
      usageByWorkItemId: {},
    };

    const boardHost = mountSolid(() => (
      <BoardView
        board={board}
        viewMode="board"
        onViewModeChange={vi.fn()}
        canWriteTasks={true}
        onSelectWorkItem={vi.fn()}
        onOpenNewItem={vi.fn()}
        onMutated={vi.fn()}
      />
    ));

    const revCard = Array.from(boardHost.querySelectorAll("li")).find((li) =>
      li.textContent?.includes("CORE-REV")
    );
    expect(revCard).toBeDefined();
    expect(revCard?.textContent).toContain("reviewer-code");
    expect(revCard?.textContent).toContain("code");
    expect(revCard?.textContent).toContain("abc1234");
    expect(revCard?.textContent).not.toContain("abc1234567890");
    expect(revCard?.textContent).toContain("reviewer-sec");
    expect(revCard?.textContent).toContain("security");
    expect(revCard?.textContent).toContain("def9876");
    expect(revCard?.querySelectorAll('[data-expired="false"]').length).toBe(2);

    const specCard = Array.from(boardHost.querySelectorAll("li")).find((li) =>
      li.textContent?.includes("CORE-SPEC")
    );
    expect(specCard).toBeDefined();
    expect(specCard?.textContent).toContain("triage-1");
    expect(specCard?.textContent).toContain("specifying");
    expect(specCard?.querySelectorAll('[data-expired="false"]').length).toBe(1);

    cleanupAll();
    const listHost = mountSolid(() => (
      <BoardView
        board={board}
        viewMode="list"
        onViewModeChange={vi.fn()}
        canWriteTasks={true}
        onSelectWorkItem={vi.fn()}
        onOpenNewItem={vi.fn()}
        onMutated={vi.fn()}
      />
    ));

    const rows = Array.from(listHost.querySelectorAll("tbody tr"));
    const revCell = rows
      .find((tr) => tr.textContent?.includes("CORE-REV"))
      ?.querySelector('td[data-label="Lease / Agent"]');
    expect(revCell?.textContent?.trim()).not.toBe("—");
    expect(revCell?.textContent).toContain("reviewer-code");
    expect(revCell?.textContent).toContain("code");
    expect(revCell?.textContent).toContain("abc1234");
    expect(revCell?.textContent).toContain("reviewer-sec");
    expect(revCell?.textContent).toContain("security");
    expect(revCell?.textContent).toContain("def9876");
    expect(revCell?.querySelectorAll('[data-expired="false"]').length).toBe(2);

    const specCell = rows
      .find((tr) => tr.textContent?.includes("CORE-SPEC"))
      ?.querySelector('td[data-label="Lease / Agent"]');
    expect(specCell?.textContent?.trim()).not.toBe("—");
    expect(specCell?.textContent).toContain("triage-1");
    expect(specCell?.textContent).toContain("specifying");
    expect(specCell?.querySelectorAll('[data-expired="false"]').length).toBe(1);
  });

  it("TicketDetailView and WorkItemDialog show Active Lease accurately for review, specifying, and builder leases", async () => {
    const futureIso = new Date(Date.now() + 10 * 60 * 1000).toISOString();
    const cases: Array<{
      label: string;
      item: WorkItemRecord;
      expectTexts: string[];
      forbidTexts: string[];
      expectedCountdownCount: number;
    }> = [
      {
        label: "in_review multi-focus",
        item: makeWorkItem({
          id: "wi-rev-detail",
          itemKey: "CORE-RD",
          title: "Review lease detail",
          status: "in_review",
          activeFencingToken: 0,
          reviewLeases: [
            {
              leaseId: "rl-1",
              workItemId: "wi-rev-detail",
              focus: "code",
              reviewedSha: "112233445566",
              actorId: "reviewer-1",
              expiresAt: futureIso,
            },
            {
              leaseId: "rl-2",
              workItemId: "wi-rev-detail",
              focus: "security",
              reviewedSha: "aabbccddeeff",
              actorId: "reviewer-2",
              expiresAt: futureIso,
            },
          ],
        }),
        expectTexts: [
          "Active Lease",
          "reviewer-1",
          "code",
          "1122334",
          "reviewer-2",
          "security",
          "aabbccd",
        ],
        forbidTexts: ["Fencing token #0"],
        expectedCountdownCount: 2,
      },
      {
        label: "specifying claimed",
        item: makeWorkItem({
          id: "wi-spec-detail",
          itemKey: "CORE-SD",
          title: "Specifying lease detail",
          status: "specifying",
          activeLeaseActorId: "triage-1",
          activeFencingToken: 0,
          leaseExpiresAt: futureIso,
        }),
        expectTexts: ["Active Lease", "triage-1", "specifying"],
        forbidTexts: ["Fencing token #0"],
        expectedCountdownCount: 1,
      },
      {
        label: "builder leased",
        item: makeWorkItem({
          id: "wi-bld-detail",
          itemKey: "CORE-BD",
          title: "Builder lease detail",
          status: "in_progress",
          activeLeaseActorId: "builder-1",
          activeFencingToken: 7,
          leaseExpiresAt: futureIso,
        }),
        expectTexts: ["Active Lease", "builder-1", "Fencing token #7"],
        forbidTexts: [],
        expectedCountdownCount: 1,
      },
    ];

    for (const tc of cases) {
      const detail = withServerAllowedActions(makeWorkItemDetail(tc.item));
      vi.stubGlobal(
        "fetch",
        vi.fn().mockImplementation(() =>
          Promise.resolve(
            new Response(JSON.stringify(detail), {
              status: 200,
              headers: { "Content-Type": "application/json" },
            })
          )
        )
      );

      // TicketDetailView
      const ticketHost = mountSolid(() => (
        <TicketDetailView
          idOrKey={tc.item.itemKey}
          canWriteTasks={true}
          canApproveGates={true}
          refreshNonce={0}
          backLabel="Back to board"
          backHref="/"
          onNavigateWorkspace={vi.fn()}
          onNavigateTicket={vi.fn()}
          onTicketLoaded={vi.fn()}
          onMutated={vi.fn()}
        />
      ));
      await vi.waitFor(() => {
        expect(ticketHost.textContent).toContain(tc.item.title);
      });
      const ticketLeaseSection = Array.from(ticketHost.querySelectorAll("section")).find((s) =>
        s.querySelector("h2")?.textContent?.includes("Active Lease")
      );
      expect(ticketLeaseSection, `TicketDetailView (${tc.label})`).toBeDefined();
      for (const expected of tc.expectTexts) {
        expect(ticketLeaseSection?.textContent).toContain(expected);
      }
      for (const forbidden of tc.forbidTexts) {
        expect(ticketLeaseSection?.textContent).not.toContain(forbidden);
      }
      expect(ticketLeaseSection?.querySelectorAll('[data-expired="false"]').length).toBe(
        tc.expectedCountdownCount
      );
      cleanupAll();

      // WorkItemDialog
      mountSolid(() => (
        <WorkItemDialog
          workItemId={tc.item.id}
          canWriteTasks={true}
          canApproveGates={true}
          refreshNonce={0}
          onClose={vi.fn()}
          onSelectWorkItem={vi.fn()}
          onMutated={vi.fn()}
        />
      ));
      await vi.waitFor(() => {
        expect(document.body.textContent).toContain(tc.item.title);
      });
      const dialogLeaseSection = Array.from(document.body.querySelectorAll("section")).find((s) =>
        s.querySelector("h2")?.textContent?.includes("Active Lease")
      );
      expect(dialogLeaseSection, `WorkItemDialog (${tc.label})`).toBeDefined();
      for (const expected of tc.expectTexts) {
        expect(dialogLeaseSection?.textContent).toContain(expected);
      }
      for (const forbidden of tc.forbidTexts) {
        expect(dialogLeaseSection?.textContent).not.toContain(forbidden);
      }
      expect(dialogLeaseSection?.querySelectorAll('[data-expired="false"]').length).toBe(
        tc.expectedCountdownCount
      );
      cleanupAll();
    }
  });

  it("StatechartInspector shows claimed and unclaimed sub-states and hasActiveLease tag", () => {
    const futureIso = new Date(Date.now() + 10 * 60 * 1000).toISOString();

    const cases: Array<{
      label: string;
      item: WorkItemRecord;
      expectedPath: string;
      expectHasActiveLease: boolean;
    }> = [
      {
        label: "claimed specifying",
        item: makeWorkItem({
          id: "wi-sc-1",
          status: "specifying",
          activeLeaseActorId: "triage-1",
          leaseExpiresAt: futureIso,
        }),
        expectedPath: "running.lifecycle.specifying.claimed",
        expectHasActiveLease: true,
      },
      {
        label: "unclaimed specifying",
        item: makeWorkItem({
          id: "wi-sc-2",
          status: "specifying",
          activeLeaseActorId: null,
          leaseExpiresAt: null,
        }),
        expectedPath: "running.lifecycle.specifying.unclaimed",
        expectHasActiveLease: false,
      },
      {
        label: "claimed in_review",
        item: makeWorkItem({
          id: "wi-sc-3",
          status: "in_review",
          reviewLeases: [
            {
              leaseId: "rl-sc",
              workItemId: "wi-sc-3",
              focus: "code",
              reviewedSha: "deadbeef1234",
              actorId: "reviewer-1",
              expiresAt: futureIso,
            },
          ],
        }),
        expectedPath: "running.lifecycle.review.in_review.claimed",
        expectHasActiveLease: true,
      },
      {
        label: "unclaimed in_review",
        item: makeWorkItem({
          id: "wi-sc-4",
          status: "in_review",
          reviewLeases: [],
        }),
        expectedPath: "running.lifecycle.review.in_review.unclaimed",
        expectHasActiveLease: false,
      },
    ];

    for (const tc of cases) {
      const host = mountSolid(() => <StatechartInspector detail={makeWorkItemDetail(tc.item)} />);
      expect(host.textContent, tc.label).toContain(tc.expectedPath);
      if (tc.expectHasActiveLease) {
        expect(host.textContent, tc.label).toContain("hasActiveLease");
      } else {
        expect(host.textContent, tc.label).not.toContain("hasActiveLease");
      }
      cleanupAll();
    }
  });

  it("StatechartInspector and TicketSidebar reactively drop claimed in_review lease state when nowMs passes expiry", () => {
    const baseMs = Date.parse("2026-06-01T12:00:00.000Z");
    const expiresAtIso = new Date(baseMs + 30_000).toISOString();
    const detail = makeWorkItemDetail(
      makeWorkItem({
        id: "wi-sc-live",
        status: "in_review",
        reviewLeases: [
          {
            leaseId: "rl-sc-live",
            workItemId: "wi-sc-live",
            focus: "code",
            reviewedSha: "deadbeef1234",
            actorId: "reviewer-1",
            expiresAt: expiresAtIso,
          },
        ],
      })
    );

    const [nowMs, setNowMs] = createSignal(baseMs);

    const inspectorHost = mountSolid(() => <StatechartInspector detail={detail} nowMs={nowMs()} />);
    const sidebarHost = mountSolid(() => (
      <TicketSidebar
        detail={detail}
        actions={[]}
        statusOptions={[{ value: "in_review", label: "In Review" }]}
        otherAllowedTargets={[]}
        hasActiveLease={false}
        statusSelectDisabled={true}
        canWriteTasks={false}
        canApproveGates={false}
        actionBusy={false}
        maxAttemptsInput="3"
        maxFixRoundsInput="3"
        maxTurnsInput="10"
        maxCostInput="2.5"
        laneDraft=""
        labelsDraft=""
        onMaxAttemptsChange={vi.fn()}
        onMaxFixRoundsChange={vi.fn()}
        onMaxTurnsChange={vi.fn()}
        onMaxCostChange={vi.fn()}
        onResetQuarantine={vi.fn()}
        onSaveMetadata={vi.fn()}
        onRequestStatusChange={vi.fn()}
        onLaneDraftChange={vi.fn()}
        onLabelsDraftChange={vi.fn()}
        onApplyLane={vi.fn()}
        onApplyLabels={vi.fn()}
        onCopyPermalink={vi.fn()}
        onTicketLinkClick={vi.fn()}
      />
    ));

    expect(inspectorHost.textContent).toContain("running.lifecycle.review.in_review.claimed");
    expect(inspectorHost.textContent).toContain("hasActiveLease");
    expect(sidebarHost.textContent).not.toContain("running.lifecycle.review.in_review.claimed");
    expect(sidebarHost.textContent).not.toContain("hasActiveLease");

    setNowMs(baseMs + 30_000);
    flush();

    expect(inspectorHost.textContent).toContain("running.lifecycle.review.in_review.unclaimed");
    expect(inspectorHost.textContent).not.toContain("hasActiveLease");
    expect(sidebarHost.textContent).not.toContain("running.lifecycle.review.in_review.unclaimed");
    expect(sidebarHost.textContent).not.toContain("hasActiveLease");
  });

  it("filterBoardItems matches review lease actorId and focus", () => {
    const futureIso = new Date(Date.now() + 10 * 60 * 1000).toISOString();
    const reviewed = makeWorkItem({
      id: "wi-f1",
      itemKey: "CORE-F1",
      title: "Alpha task",
      status: "in_review",
      reviewLeases: [
        {
          leaseId: "rl-f1",
          workItemId: "wi-f1",
          focus: "security",
          reviewedSha: "1234567890abcdef",
          actorId: "sec-reviewer-bot",
          expiresAt: futureIso,
        },
      ],
    });
    const plain = makeWorkItem({
      id: "wi-f2",
      itemKey: "CORE-F2",
      title: "Beta task",
      status: "ready",
      reviewLeases: [],
    });

    const byActor = filterBoardItems([reviewed, plain], {
      query: "sec-reviewer",
      lane: ALL_LANES_VALUE,
      statusFilter: ALL_STATUSES_VALUE,
    });
    expect(byActor.map((item) => item.id)).toEqual(["wi-f1"]);

    const byFocus = filterBoardItems([reviewed, plain], {
      query: "SECURITY",
      lane: ALL_LANES_VALUE,
      statusFilter: ALL_STATUSES_VALUE,
    });
    expect(byFocus.map((item) => item.id)).toEqual(["wi-f1"]);

    const noMatch = filterBoardItems([reviewed, plain], {
      query: "nonexistent-reviewer",
      lane: ALL_LANES_VALUE,
      statusFilter: ALL_STATUSES_VALUE,
    });
    expect(noMatch).toEqual([]);
  });

  it("renders all 4 quarantine budget fields, helper text, and disables submit on invalid input across InboxView, TicketSidebar, and WorkItemDialog", async () => {
    const helperText = "Leave a field blank to keep its cap and reset that counter to 0.";
    const labels = [
      "New Max Attempts",
      "New Max Fix Rounds",
      "New Max Agent Turns",
      "New Max Cost USD",
    ];
    const quarantinedItem = makeWorkItem({
      id: "wi-q4",
      itemKey: "CORE-Q4",
      title: "Attempts breached item",
      status: "quarantined",
      budget: { maxAttempts: 3, maxFixRounds: 3, maxAgentTurns: 100, maxCostUsd: 5 },
      attemptsUsed: 4,
      fixRoundsUsed: 0,
      turnsUsed: 10,
      costUsdUsed: 1,
    });
    const qDetail = withServerAllowedActions(makeWorkItemDetail(quarantinedItem));

    // 1. InboxView
    const inbox: ProjectInbox = {
      projectId: "proj-1",
      trustBoundaryGlobs: [],
      pendingGates: [],
      quarantinedItems: [quarantinedItem],
      awaitingSpecApprovalItems: [],
      verdictsByWorkItemId: {},
    };
    const inboxHost = mountSolid(() => (
      <InboxView inbox={inbox} refreshNonce={-1} onSelectWorkItem={vi.fn()} onMutated={vi.fn()} />
    ));
    for (const label of labels) {
      expect(inboxHost.textContent).toContain(label);
    }
    expect(inboxHost.textContent).toContain(helperText);
    const inboxInputs = inboxHost.querySelectorAll('input[type="number"]');
    expect(inboxInputs).toHaveLength(4);
    expect((inboxInputs[0] as HTMLInputElement).value).toBe("5");
    expect((inboxInputs[1] as HTMLInputElement).value).toBe("3");
    expect((inboxInputs[2] as HTMLInputElement).value).toBe("100");
    expect((inboxInputs[3] as HTMLInputElement).value).toBe("5.00");

    const inboxBtn = findButtonByText(inboxHost, "Reset Quarantine Budget") as HTMLButtonElement;
    expect(inboxBtn.disabled).toBe(false);

    // Modified still-breached value (attemptsUsed is 4, cap is 3, setting to 4)
    setInputValue(inboxInputs[0] as HTMLInputElement, "4");
    flush();
    expect(inboxHost.textContent).toContain(
      "Must be greater than attempts used (4), or leave blank to reset to 0."
    );
    expect(inboxBtn.disabled).toBe(true);

    // Fix by raising to 6
    setInputValue(inboxInputs[0] as HTMLInputElement, "6");
    flush();
    expect(inboxBtn.disabled).toBe(false);

    // 2. TicketSidebar
    cleanupAll();
    const [attemptsVal, setAttemptsVal] = createSignal("5");
    const sidebarHost = mountSolid(() => (
      <TicketSidebar
        detail={qDetail}
        actions={[
          {
            eventType: "RESET_QUARANTINE",
            label: "Reset Quarantine",
            enabled: true,
            targetStatuses: ["ready"],
          },
        ]}
        statusOptions={[{ value: "quarantined", label: "Quarantined" }]}
        otherAllowedTargets={[]}
        hasActiveLease={false}
        statusSelectDisabled={true}
        canWriteTasks={false}
        canApproveGates={true}
        actionBusy={false}
        maxAttemptsInput={attemptsVal()}
        maxFixRoundsInput="3"
        maxTurnsInput="100"
        maxCostInput="5.00"
        laneDraft=""
        labelsDraft=""
        onMaxAttemptsChange={setAttemptsVal}
        onMaxFixRoundsChange={vi.fn()}
        onMaxTurnsChange={vi.fn()}
        onMaxCostChange={vi.fn()}
        onResetQuarantine={vi.fn()}
        onSaveMetadata={vi.fn()}
        onRequestStatusChange={vi.fn()}
        onLaneDraftChange={vi.fn()}
        onLabelsDraftChange={vi.fn()}
        onApplyLane={vi.fn()}
        onApplyLabels={vi.fn()}
        onCopyPermalink={vi.fn()}
        onTicketLinkClick={vi.fn()}
      />
    ));
    for (const label of labels) {
      expect(sidebarHost.textContent).toContain(label);
    }
    expect(sidebarHost.textContent).toContain(helperText);
    const sidebarBtn = findButtonByText(
      sidebarHost,
      "Reset Quarantine Budget"
    ) as HTMLButtonElement;
    expect(sidebarBtn.disabled).toBe(false);

    setAttemptsVal("0");
    flush();
    expect(sidebarHost.textContent).toContain("Must be a whole number between 1 and 100.");
    expect(sidebarBtn.disabled).toBe(true);

    // 3. WorkItemDialog
    cleanupAll();
    vi.stubGlobal(
      "fetch",
      vi.fn().mockImplementation(() =>
        Promise.resolve(
          new Response(JSON.stringify(qDetail), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          })
        )
      )
    );
    mountSolid(() => (
      <WorkItemDialog
        workItemId="wi-q4"
        canWriteTasks={true}
        canApproveGates={true}
        refreshNonce={0}
        onClose={vi.fn()}
        onSelectWorkItem={vi.fn()}
        onMutated={vi.fn()}
      />
    ));
    await vi.waitFor(() => {
      expect(findButtonByText(document.body, "Reset Quarantine Budget")).toBeDefined();
    });
    for (const label of labels) {
      expect(document.body.textContent).toContain(label);
    }
    expect(document.body.textContent).toContain(helperText);
    const dialogInputs = document.body.querySelectorAll('input[type="number"]');
    expect(dialogInputs).toHaveLength(4);
    const dialogBtn = findButtonByText(
      document.body,
      "Reset Quarantine Budget"
    ) as HTMLButtonElement;
    expect(dialogBtn.disabled).toBe(false);

    setInputValue(dialogInputs[0] as HTMLInputElement, "0");
    flush();
    expect(document.body.textContent).toContain("Must be a whole number between 1 and 100.");
    expect(dialogBtn.disabled).toBe(true);
  });

  it("keeps mutation controls disabled and ignores duplicate submits while requestingSpecChanges is in flight", async () => {
    const item = makeWorkItem({
      id: "wi-spec-busy",
      itemKey: "CORE-SPEC-1",
      title: "Spec approval item",
      status: "awaiting_spec_approval",
      specMarkdown: "## Summary\nDocument rollback notes clearly.",
      acceptanceCriteria: ["Includes rollback verification steps"],
      specFeedback: null,
    });
    let currentDetail = withServerAllowedActions(makeWorkItemDetail(item));
    const patchCalls: Array<{ url: string; body: Record<string, unknown> }> = [];
    const patchResolvers: Array<(response: Response) => void> = [];
    const onMutated = vi.fn();

    vi.stubGlobal(
      "fetch",
      vi.fn().mockImplementation((input: RequestInfo | URL, init?: RequestInit) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        const method = (init?.method ?? "GET").toUpperCase();
        if (url.endsWith(`/api/v1/work-items/${item.id}/commands`) && method === "POST") {
          const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
          patchCalls.push({ url, body });
          return new Promise<Response>((resolve) => {
            patchResolvers.push(resolve);
          });
        }
        return Promise.resolve(jsonResponse(currentDetail));
      })
    );

    mountSolid(() => (
      <WorkItemDialog
        workItemId={item.id}
        currentActor={makeActorUser({ role: "human", scopes: ["tasks:write"] })}
        canWriteTasks={true}
        canApproveGates={true}
        refreshNonce={0}
        onClose={vi.fn()}
        onSelectWorkItem={vi.fn()}
        onMutated={onMutated}
      />
    ));

    await vi.waitFor(() => {
      expect(findButtonByText(document.body, "Approve spec")).toBeDefined();
      expect(
        document.body.querySelector('textarea[aria-label="Request changes note"]')
      ).not.toBeNull();
      expect(findButtonByText(document.body, "Request changes")).toBeDefined();
      expect(
        document.body.querySelector('button[aria-label="Change work item status"]')
      ).not.toBeNull();
    });

    const approveBtn = findButtonByText(document.body, "Approve spec") as HTMLButtonElement;
    const noteTextarea = document.body.querySelector(
      'textarea[aria-label="Request changes note"]'
    ) as HTMLTextAreaElement;
    const requestBtn = findButtonByText(document.body, "Request changes") as HTMLButtonElement;
    const statusBtn = document.body.querySelector(
      'button[aria-label="Change work item status"]'
    ) as HTMLButtonElement;

    expect(approveBtn.disabled).toBe(false);
    expect(noteTextarea.disabled).toBe(false);
    expect(statusBtn.disabled).toBe(false);
    expect(requestBtn.disabled).toBe(true);

    setInputValue(noteTextarea, "Needs clearer rollback notes");
    flush();
    expect(requestBtn.disabled).toBe(false);

    requestBtn.click();
    flush();

    await vi.waitFor(() => {
      expect(patchCalls).toHaveLength(1);
    });
    expect(patchCalls[0]?.body).toEqual({
      type: "request_spec_changes",
      reason: "Needs clearer rollback notes",
    });

    expect(approveBtn.disabled).toBe(true);
    expect(noteTextarea.disabled).toBe(true);
    expect(requestBtn.disabled).toBe(true);
    expect(statusBtn.disabled).toBe(true);

    requestBtn.click();
    approveBtn.click();
    flush();
    expect(patchCalls).toHaveLength(1);

    const updatedItem = {
      ...item,
      status: "backlog" as const,
      specFeedback: "Needs clearer rollback notes",
    };
    currentDetail = withServerAllowedActions(makeWorkItemDetail(updatedItem));
    patchResolvers[0]?.(
      jsonResponse({
        command: "request_spec_changes",
        workItemId: item.id,
        status: updatedItem.status,
        workItem: updatedItem,
        permalink: `http://localhost/tickets/${item.itemKey}`,
      })
    );

    await vi.waitFor(() => {
      expect(onMutated).toHaveBeenCalledWith(`Requested spec changes on ${item.itemKey}`);
      expect(document.body.textContent).toContain("Needs clearer rollback notes");
      const recoveredStatusBtn = document.body.querySelector(
        'button[aria-label="Change work item status"]'
      ) as HTMLButtonElement | null;
      expect(recoveredStatusBtn).not.toBeNull();
      expect(recoveredStatusBtn?.disabled).toBe(false);
    });
    expect(patchCalls).toHaveLength(1);
  });
});

describe("spec approval commands", () => {
  it("TicketDetailView and WorkItemDialog dispatch approve_spec instead of change_status", async () => {
    const item = makeWorkItem({
      id: "wi-approve",
      itemKey: "CORE-APPROVE",
      title: "Spec ready for approval",
      status: "awaiting_spec_approval",
      specMarkdown: "## Summary\nShip the command dispatcher.",
      acceptanceCriteria: ["Approve sends approve_spec"],
      specFeedback: null,
    });
    const detail = withServerAllowedActions(makeWorkItemDetail(item));
    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];

    vi.stubGlobal(
      "fetch",
      vi.fn().mockImplementation((input: RequestInfo | URL, init?: RequestInit) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        const method = (init?.method ?? "GET").toUpperCase();
        if (url.endsWith(`/api/v1/work-items/${item.id}/commands`) && method === "POST") {
          const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
          calls.push({ url, body });
          return Promise.resolve(
            jsonResponse({
              command: body.type,
              workItemId: item.id,
              status: "ready",
              workItem: { ...item, status: "ready" },
              permalink: `http://localhost/tickets/${item.itemKey}`,
            })
          );
        }
        return Promise.resolve(jsonResponse(detail));
      })
    );

    const pageHost = mountSolid(() => (
      <TicketDetailView
        idOrKey={item.itemKey}
        canWriteTasks={true}
        canApproveGates={true}
        refreshNonce={0}
        backLabel="Back"
        backHref="/"
        onNavigateWorkspace={vi.fn()}
        onNavigateTicket={vi.fn()}
        onTicketLoaded={vi.fn()}
        onMutated={vi.fn()}
      />
    ));

    await vi.waitFor(() => {
      expect(findButtonByText(pageHost, "Approve spec")).toBeDefined();
    });
    findButtonByText(pageHost, "Approve spec")?.click();
    await vi.waitFor(() => {
      expect(calls).toContainEqual({
        url: `/api/v1/work-items/${item.id}/commands`,
        body: { type: "approve_spec" },
      });
    });
    expect(calls.some((call) => call.body.type === "change_status")).toBe(false);

    cleanupAll();
    calls.length = 0;

    mountSolid(() => (
      <WorkItemDialog
        workItemId={item.id}
        currentActor={makeActorUser({ role: "human", scopes: ["tasks:write"] })}
        canWriteTasks={true}
        canApproveGates={true}
        refreshNonce={0}
        onClose={vi.fn()}
        onSelectWorkItem={vi.fn()}
        onMutated={vi.fn()}
      />
    ));
    await vi.waitFor(() => {
      expect(findButtonByText(document.body, "Approve spec")).toBeDefined();
    });
    findButtonByText(document.body, "Approve spec")?.click();
    await vi.waitFor(() => {
      expect(calls).toContainEqual({
        url: `/api/v1/work-items/${item.id}/commands`,
        body: { type: "approve_spec" },
      });
    });
    expect(calls.some((call) => call.body.type === "change_status")).toBe(false);
  });
});

describe("StateTrajectory", () => {
  function makeTrajectoryEvent(
    seq: number,
    eventType: string,
    createdAt: string,
    payload: Record<string, unknown>,
    workItemId = "wi-traj-1"
  ): WorkItemDetail["events"][number] {
    return {
      projectId: "proj-1",
      seq,
      lane: null,
      source: "do",
      workItemId,
      eventType,
      eventLine: `${eventType} #${seq}`,
      payload,
      createdAt,
    };
  }

  it("WorkItemDetailSchema keeps trajectoryEvents undefined when omitted and parses array when present", () => {
    const item = makeWorkItem({ id: "wi-schema-traj", itemKey: "CORE-90" });
    const baseDetail = makeWorkItemDetail(item);
    const { events: _events, ...withoutEvents } = baseDetail;

    const omittedParsed = WorkItemDetailSchema.parse({
      ...withoutEvents,
      events: baseDetail.events,
    });
    expect(omittedParsed.trajectoryEvents).toBeUndefined();

    const sampleEvent = makeTrajectoryEvent(
      1,
      "work_item_created",
      "2026-06-01T10:00:00.000Z",
      { status: "ready" },
      item.id
    );
    const presentParsed = WorkItemDetailSchema.parse({
      ...baseDetail,
      trajectoryEvents: [sampleEvent],
    });
    expect(presentParsed.trajectoryEvents).toEqual([sampleEvent]);
  });

  it("renders directional flow, rework loops, grouped events, contextual details, and partial history", () => {
    const baseMs = Date.parse("2026-06-01T10:00:00.000Z");
    const iso = (offsetMinutes: number) => new Date(baseMs + offsetMinutes * 60_000).toISOString();

    const workItem = makeWorkItem({
      id: "wi-traj-1",
      itemKey: "CORE-63",
      status: "in_review",
      createdAt: iso(0),
      updatedAt: iso(45),
    });

    const checkpoints: WorkItemDetail["checkpoints"] = [
      {
        id: "cp-1",
        workItemId: workItem.id,
        fencingToken: 1,
        actorId: "builder-1",
        summary: "Implemented trajectory component",
        decisions: ["Use token classes only"],
        filesTouched: ["web/src/components/ticket/StateTrajectory.tsx"],
        gitBranch: "feat/projz-63",
        gitHeadSha: "1234567890abcdef",
        nextStep: "Submit for review",
        turnsUsedDelta: 4,
        costUsdDelta: 0.25,
        artifactR2Key: null,
        createdAt: iso(12),
      },
    ];

    const reviewVerdicts: WorkItemDetail["reviewVerdicts"] = [
      {
        id: "rv-1",
        workItemId: workItem.id,
        actorId: "reviewer-1",
        focus: "code",
        isAdvisory: false,
        verdict: "block",
        reviewedSha: "1234567890abcdef",
        baseSha: null,
        frozenDefaultSha: null,
        provider: "openai",
        model: "gpt-5",
        summary: "Missing mobile overflow guard",
        errorMessage: null,
        createdAt: iso(25),
      },
    ];

    const approvalGates: WorkItemDetail["approvalGates"] = [
      {
        id: "gate-1",
        workItemId: workItem.id,
        gateType: "pr_merge",
        reason: "Approve UI layout",
        requestedBy: "builder-1",
        status: "approved",
        decidedBy: "human-1",
        decisionNote: "Looks clean",
        createdAt: iso(42),
        decidedAt: iso(44),
      },
    ];

    const events: WorkItemDetail["events"] = [
      makeTrajectoryEvent(1, "work_item_created", iso(0), { status: "ready" }),
      makeTrajectoryEvent(2, "lease_claimed", iso(5), { actorId: "builder-1", fencingToken: 1 }),
      makeTrajectoryEvent(3, "work_item_transitioned", iso(10), {
        fromStatus: "leased",
        toStatus: "in_progress",
        actorId: "builder-1",
      }),
      makeTrajectoryEvent(4, "checkpoint_saved", iso(12), {
        status: "in_progress",
        actorId: "builder-1",
        checkpointId: "cp-1",
        fencingToken: 1,
      }),
      makeTrajectoryEvent(5, "pr_event", iso(15), {
        prNumber: 63,
        action: "opened",
        headSha: "1234567890abcdef",
        authorLogin: "virasak",
        detail: "Opened PR #63",
      }),
      makeTrajectoryEvent(6, "review_submitted", iso(20), {
        status: "in_review",
        actorId: "builder-1",
      }),
      makeTrajectoryEvent(7, "review_verdict_recorded", iso(25), {
        status: "changes_requested",
        actorId: "reviewer-1",
        verdictId: "rv-1",
        focus: "code",
        isAdvisory: false,
        verdict: "block",
        reviewedSha: "1234567890abcdef",
      }),
      makeTrajectoryEvent(8, "work_item_transitioned", iso(30), {
        fromStatus: "changes_requested",
        toStatus: "in_progress",
        reason: "address review feedback",
        actorId: "builder-1",
      }),
      makeTrajectoryEvent(9, "review_submitted", iso(40), {
        status: "in_review",
        actorId: "builder-1",
      }),
      makeTrajectoryEvent(10, "approval_requested", iso(42), {
        gateId: "gate-1",
        gateType: "pr_merge",
        actorId: "builder-1",
      }),
      makeTrajectoryEvent(11, "approval_decided", iso(44), {
        status: "in_review",
        gateId: "gate-1",
        decision: "approved",
        actorId: "human-1",
      }),
    ];

    const host = mountSolid(() => (
      <StateTrajectory
        workItem={workItem}
        events={events}
        checkpoints={checkpoints}
        reviewVerdicts={reviewVerdicts}
        reviewFindings={[]}
        approvalGates={approvalGates}
        nowMs={baseMs + 50 * 60_000}
      />
    ));

    expect(host.textContent).toContain("State Trajectory");
    expect(host.textContent).toContain("9 steps");
    expect(host.textContent).toContain("Total: 50m");
    expect(host.textContent).toContain("3 re-entries");
    expect(host.textContent).not.toContain("Partial history");

    const list = host.querySelector('ol[aria-label="State trajectory"]');
    expect(list).not.toBeNull();
    if (!list) {
      throw new Error("Expected state trajectory list");
    }
    const steps = Array.from(list.querySelectorAll(":scope > li"));
    expect(steps).toHaveLength(9);

    // Start and Current markers + aria-current
    expect(steps[0]?.textContent).toContain("Start");
    expect(steps[0]?.getAttribute("aria-current")).toBeNull();
    expect(steps[8]?.textContent).toContain("Current");
    expect(steps[8]?.getAttribute("aria-current")).toBe("step");

    // Connectors exist between steps and are aria-hidden="true"
    const connectors = list.querySelectorAll(':scope > li > div[aria-hidden="true"]');
    expect(connectors).toHaveLength(8);

    // Grouped consecutive same-state events show count badge + contextual details
    const firstInProgress = steps[2];
    expect(firstInProgress?.getAttribute("data-trajectory-status")).toBe("in_progress");
    expect(firstInProgress?.textContent).toContain("3 events");
    expect(firstInProgress?.textContent).toContain("Implemented trajectory component");
    expect(firstInProgress?.textContent).toContain("PR #63");

    // Rework loop preserves Visit 2 markers
    const secondInProgress = steps[5];
    expect(secondInProgress?.getAttribute("data-trajectory-status")).toBe("in_progress");
    expect(secondInProgress?.textContent).toContain("Visit 2");
    expect(secondInProgress?.textContent).toContain("address review feedback");

    const approvalStep = steps[7];
    expect(approvalStep?.getAttribute("data-trajectory-status")).toBe("awaiting_human_approval");
    expect(approvalStep?.textContent).toContain("pr_merge gate (requested)");

    const thirdReview = steps[8];
    expect(thirdReview?.getAttribute("data-trajectory-status")).toBe("in_review");
    expect(thirdReview?.textContent).toContain("Visit 3");
    expect(thirdReview?.textContent).toContain("Current");
    expect(thirdReview?.getAttribute("aria-current")).toBe("step");
    expect(thirdReview?.textContent).toContain("pr_merge gate (decided)");
    expect(thirdReview?.textContent).toContain("Looks clean");

    const changesRequestedStep = steps[4];
    expect(changesRequestedStep?.getAttribute("data-trajectory-status")).toBe("changes_requested");
    expect(changesRequestedStep?.textContent).toContain("Verdict: BLOCK (code)");
    expect(changesRequestedStep?.textContent).toContain("Missing mobile overflow guard");

    // Empty / missing creation event shows Partial history badge
    cleanupAll();
    const partialHost = mountSolid(() => (
      <StateTrajectory
        workItem={makeWorkItem({
          id: "wi-traj-empty",
          status: "ready",
          createdAt: iso(0),
          updatedAt: iso(10),
        })}
        events={[]}
        checkpoints={[]}
        reviewVerdicts={[]}
        reviewFindings={[]}
        approvalGates={[]}
        nowMs={baseMs + 10 * 60_000}
      />
    ));
    expect(partialHost.textContent).toContain("Partial history");
    expect(partialHost.textContent).toContain("1 step");
    expect(partialHost.querySelector('li[aria-current="step"]')).not.toBeNull();
  });

  it("TicketDetailView renders State Trajectory above Checkpoint Timeline and prefers trajectoryEvents with fallback to events", async () => {
    const baseMs = Date.parse("2026-06-01T10:00:00.000Z");
    const iso = (offsetMinutes: number) => new Date(baseMs + offsetMinutes * 60_000).toISOString();
    const item = makeWorkItem({
      id: "wi-detail-traj",
      itemKey: "CORE-630",
      title: "Trajectory view integration",
      status: "in_progress",
      createdAt: iso(0),
      updatedAt: iso(20),
    });

    const detailWithTrajectory: WorkItemDetail = {
      ...withServerAllowedActions(makeWorkItemDetail(item)),
      events: [makeTrajectoryEvent(1, "work_item_created", iso(0), { status: "ready" }, item.id)],
      trajectoryEvents: [
        makeTrajectoryEvent(1, "work_item_created", iso(0), { status: "ready" }, item.id),
        makeTrajectoryEvent(
          2,
          "lease_claimed",
          iso(5),
          { actorId: "traj-builder", fencingToken: 2 },
          item.id
        ),
        makeTrajectoryEvent(
          3,
          "work_item_transitioned",
          iso(10),
          { fromStatus: "leased", toStatus: "in_progress", actorId: "traj-builder" },
          item.id
        ),
      ],
    };

    vi.stubGlobal(
      "fetch",
      vi.fn().mockImplementation(() =>
        Promise.resolve(
          new Response(JSON.stringify(detailWithTrajectory), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          })
        )
      )
    );

    const host = mountSolid(() => (
      <TicketDetailView
        idOrKey={item.itemKey}
        canWriteTasks={true}
        canApproveGates={true}
        refreshNonce={0}
        backLabel="Back to board"
        backHref="/"
        onNavigateWorkspace={vi.fn()}
        onNavigateTicket={vi.fn()}
        onTicketLoaded={vi.fn()}
        onMutated={vi.fn()}
      />
    ));

    await vi.waitFor(() => {
      expect(host.textContent).toContain(item.title);
    });

    // State Trajectory and StatechartInspector are not mounted on Overview
    expect(host.querySelector('ol[aria-label="State trajectory"]')).toBeNull();
    expect(host.textContent).not.toContain("Statechart Inspector");

    // Activity tab renders Checkpoint Timeline without State Trajectory or StatechartInspector
    clickDetailTab(host, "Activity");
    expect(host.textContent).toContain("Checkpoint Timeline");
    expect(host.querySelector('ol[aria-label="State trajectory"]')).toBeNull();
    expect(host.textContent).not.toContain("Statechart Inspector");

    // State tab renders State Trajectory and StatechartInspector
    clickDetailTab(host, "State");
    const headings = Array.from(host.querySelectorAll("h2")).map((h) => h.textContent?.trim());
    expect(headings).toContain("State Trajectory");
    const trajList = host.querySelector('ol[aria-label="State trajectory"]');
    expect(trajList?.querySelectorAll(":scope > li")).toHaveLength(3);
    expect(trajList?.textContent).toContain("traj-builder");

    // Fallback to detail.events when trajectoryEvents is omitted
    cleanupAll();
    const fallbackDetail = {
      ...withServerAllowedActions(makeWorkItemDetail(item)),
      events: [
        makeTrajectoryEvent(1, "work_item_created", iso(0), { status: "ready" }, item.id),
        makeTrajectoryEvent(
          2,
          "lease_claimed",
          iso(5),
          { actorId: "fallback-builder", fencingToken: 1 },
          item.id
        ),
      ],
    };
    vi.stubGlobal(
      "fetch",
      vi.fn().mockImplementation(() =>
        Promise.resolve(
          new Response(JSON.stringify(fallbackDetail), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          })
        )
      )
    );

    const fallbackHost = mountSolid(() => (
      <TicketDetailView
        idOrKey={item.itemKey}
        canWriteTasks={true}
        canApproveGates={true}
        refreshNonce={0}
        backLabel="Back to board"
        backHref="/"
        onNavigateWorkspace={vi.fn()}
        onNavigateTicket={vi.fn()}
        onTicketLoaded={vi.fn()}
        onMutated={vi.fn()}
      />
    ));

    await vi.waitFor(() => {
      expect(fallbackHost.textContent).toContain(item.title);
    });

    clickDetailTab(fallbackHost, "State");
    const fallbackList = fallbackHost.querySelector('ol[aria-label="State trajectory"]');
    expect(fallbackList?.textContent).toContain("fallback-builder");
    expect(fallbackList?.textContent).not.toContain("traj-builder");
  });
});

describe("PROJZ-68 token, model, and effort visibility", () => {
  it("TelemetryView renders model/effort worker pills, Model & Effort Breakdown rows and empty state, and per-item model tags", () => {
    const project = makeProject();
    const item = makeWorkItem({ id: "wi-m1", itemKey: "CORE-68", title: "Usage visibility" });
    const baseTelemetry: ProjectTelemetry = {
      projectId: project.id,
      totalWorkItems: 1,
      countsByStatus: makeCountsByStatus({ in_progress: 1 }),
      activeLeases: 1,
      pendingApprovals: 0,
      openPullRequests: 0,
      totals: {
        attemptsUsed: 1,
        fixRoundsUsed: 0,
        turnsUsed: 10,
        costUsdUsed: 0.45,
        runCount: 3,
        inputTokens: 12500,
        outputTokens: 3200,
        cachedTokens: 8000,
        unpricedRunCount: 1,
        costSources: { reported: 2, estimated: 0, unpriced: 1 },
      },
      actorRoleBreakdown: [],
      modelUsageBreakdown: [],
      modelsByWorkItemId: {},
      usageByWorkItemId: {},
      items: [item],
    };

    const emptyHost = mountSolid(() => (
      <TelemetryView
        telemetry={baseTelemetry}
        fallbackItems={[item]}
        projectKey="CORE"
        onSelectWorkItem={vi.fn()}
      />
    ));
    expect(emptyHost.textContent).toContain("Model & Effort Breakdown (0)");
    expect(emptyHost.textContent).toContain("No model usage recorded yet.");

    const richTelemetry: ProjectTelemetry = {
      ...baseTelemetry,
      modelUsageBreakdown: [
        {
          runtime: "agy",
          model: "gemini-2.5-pro",
          effort: "high",
          runCount: 2,
          turnsUsed: 8,
          inputTokens: 10000,
          outputTokens: 2400,
          cachedTokens: 6000,
          costUsdUsed: 0.45,
          unpricedRunCount: 1,
          costSources: { reported: 1, estimated: 0, unpriced: 1 },
        },
        {
          runtime: "claude",
          model: "claude-sonnet-4",
          effort: null,
          runCount: 1,
          turnsUsed: 2,
          inputTokens: 2500,
          outputTokens: 800,
          cachedTokens: 2000,
          costUsdUsed: 0,
          unpricedRunCount: 1,
          costSources: { reported: 0, estimated: 0, unpriced: 1 },
        },
      ],
      modelsByWorkItemId: {
        "wi-m1": [
          { runtime: "agy", model: "gemini-2.5-pro", effort: "high", runCount: 2 },
          { runtime: "claude", model: "claude-sonnet-4", effort: null, runCount: 1 },
        ],
      },
      usageByWorkItemId: {
        "wi-m1": {
          runCount: 3,
          turnsUsed: 10,
          inputTokens: 12500,
          outputTokens: 3200,
          cachedTokens: 8000,
          costUsdUsed: 0.45,
          unpricedRunCount: 1,
          costSources: { reported: 2, estimated: 0, unpriced: 1 },
        },
      },
    };

    const workers: WorkerClientsResponse = {
      projectId: project.id,
      connectedCount: 2,
      idleCount: 1,
      busyCount: 1,
      drainingCount: 0,
      dispatchPaused: false,
      dispatchPausedAt: null,
      dispatchPausedBy: null,
      dispatchPausedReason: null,
      workers: [
        {
          clientId: "wc-agy",
          projectId: project.id,
          clientName: "AGY Builder",
          actorId: "builder-1",
          actorDisplayName: "Builder 1",
          role: "builder",
          reviewFocus: null,
          isAdvisory: false,
          runtime: "agy",
          model: "gemini-2.5-pro",
          effort: "high",
          lane: "ui",
          status: "busy",
          connected: true,
          maxConcurrency: 1,
          activeJobs: [],
          completedCount: 4,
          failedCount: 0,
          lastHeartbeatAt: "2026-01-01T00:05:00.000Z",
          connectedAt: "2026-01-01T00:00:00.000Z",
          disconnectedAt: null,
          hostname: "host-a",
          version: "0.8.0",
        },
        {
          clientId: "wc-codex",
          projectId: project.id,
          clientName: "Codex Reviewer",
          actorId: "reviewer-1",
          actorDisplayName: "Reviewer 1",
          role: "reviewer",
          reviewFocus: "code",
          isAdvisory: false,
          runtime: "codex",
          model: null,
          effort: null,
          lane: null,
          status: "idle",
          connected: true,
          maxConcurrency: 1,
          activeJobs: [],
          completedCount: 1,
          failedCount: 0,
          lastHeartbeatAt: "2026-01-01T00:05:00.000Z",
          connectedAt: "2026-01-01T00:00:00.000Z",
          disconnectedAt: null,
          hostname: "host-b",
          version: "0.8.0",
        },
      ],
    };

    const host = mountSolid(() => (
      <TelemetryView
        telemetry={richTelemetry}
        fallbackItems={[item]}
        workerClients={workers}
        projectKey="CORE"
        onSelectWorkItem={vi.fn()}
      />
    ));

    // Connected worker pills
    expect(host.querySelector('[data-worker-model="gemini-2.5-pro"]')?.textContent).toBe(
      "gemini-2.5-pro"
    );
    expect(host.querySelector('[data-worker-effort="high"]')?.textContent).toBe("high");
    expect(host.querySelectorAll("[data-worker-model]").length).toBe(1);
    expect(host.querySelectorAll("[data-worker-effort]").length).toBe(1);

    // Model & Effort Breakdown table
    const text = host.textContent ?? "";
    expect(text).toContain("Model & Effort Breakdown (2)");
    expect(text).toContain("10k / 2.4k / 6k");
    expect(text).toContain("2.5k / 800 / 2k");
    expect(text).toContain("+1 unpriced");
    expect(text).toContain("Unpriced");

    // Per-item model tags
    expect(host.querySelector('[data-model-tag="agy · gemini-2.5-pro (high)"]')).not.toBeNull();
    expect(host.querySelector('[data-model-tag="claude · claude-sonnet-4"]')).not.toBeNull();
  });

  it("TicketDetailView shows Tokens Used summary, model/effort pills, and per-run usage table including Unpriced and reviewFocus", async () => {
    const item = makeWorkItem({ id: "wi-detail-usage", itemKey: "CORE-70", title: "Usage ticket" });
    const detail: WorkItemDetail = {
      ...withServerAllowedActions(makeWorkItemDetail(item)),
      usageSummary: {
        runCount: 2,
        turnsUsed: 7,
        inputTokens: 15000,
        outputTokens: 3500,
        cachedTokens: 4000,
        costUsdUsed: 0.25,
        unpricedRunCount: 1,
        costSources: { reported: 1, estimated: 0, unpriced: 1 },
      },
      usageEvents: [
        {
          id: "ue-1",
          workItemId: item.id,
          runId: "run-1",
          actorId: "builder-1",
          role: "builder_agent",
          runtime: "agy",
          model: "gemini-2.5-pro",
          effort: "high",
          reviewFocus: null,
          turnsDelta: 5,
          inputTokens: 12000,
          outputTokens: 2500,
          cachedTokens: 4000,
          costUsdDelta: 0.25,
          costSource: "reported",
          source: "daemon",
          createdAt: "2026-04-01T10:00:00.000Z",
        },
        {
          id: "ue-2",
          workItemId: item.id,
          runId: "run-2",
          actorId: "reviewer-sec",
          role: "reviewer_agent",
          runtime: "claude",
          model: "claude-sonnet-4",
          effort: "medium",
          reviewFocus: "security",
          turnsDelta: 2,
          inputTokens: 3000,
          outputTokens: 1000,
          cachedTokens: 0,
          costUsdDelta: 0,
          costSource: "unpriced",
          source: "daemon",
          createdAt: "2026-04-01T10:15:00.000Z",
        },
      ],
    };

    vi.stubGlobal(
      "fetch",
      vi.fn().mockImplementation(() =>
        Promise.resolve(
          new Response(JSON.stringify(detail), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          })
        )
      )
    );

    const host = mountSolid(() => (
      <TicketDetailView
        idOrKey={item.itemKey}
        canWriteTasks={true}
        canApproveGates={true}
        refreshNonce={0}
        backLabel="Back to board"
        backHref="/"
        onNavigateWorkspace={vi.fn()}
        onNavigateTicket={vi.fn()}
        onTicketLoaded={vi.fn()}
        onMutated={vi.fn()}
      />
    ));

    await vi.waitFor(() => {
      expect(host.querySelector('[data-tokens-used="true"]')).not.toBeNull();
    });

    const sidebarTokens = host.querySelector('[data-tokens-used="true"]');
    expect(sidebarTokens).not.toBeNull();
    expect(sidebarTokens?.textContent).toContain("Tokens Used");
    expect(sidebarTokens?.textContent).toContain("15k in / 3.5k out / 4k cached");
    expect(sidebarTokens?.textContent).toContain("2 run(s)");
    expect(sidebarTokens?.textContent).toContain("1 unpriced run(s)");
    expect(
      sidebarTokens?.querySelector('[data-model-tag="agy · gemini-2.5-pro (high)"]')
    ).not.toBeNull();
    expect(
      sidebarTokens?.querySelector('[data-model-tag="claude · claude-sonnet-4 (medium)"]')
    ).not.toBeNull();

    clickDetailTab(host, "Activity");
    expect(host.textContent).toContain("Agent Usage & Runs (2)");
    const usageTable = host.querySelector('table[data-responsive-table="true"]');
    expect(usageTable).not.toBeNull();
    expect(usageTable?.textContent).toContain("builder-1");
    expect(usageTable?.textContent).toContain("reviewer-sec");
    expect(usageTable?.textContent).toContain("12k / 2.5k / 4k");
    expect(usageTable?.textContent).toContain("$0.25");
    expect(usageTable?.textContent).toContain("Unpriced");
    expect(usageTable?.querySelector('[data-review-focus="security"]')?.textContent).toBe(
      "security"
    );
    expect(usageTable?.querySelector('[data-actor-role="reviewer_agent"]')).not.toBeNull();

    // Empty state when usageSummary omitted and usageEvents empty
    cleanupAll();
    const emptyDetail = withServerAllowedActions(makeWorkItemDetail(item));
    vi.stubGlobal(
      "fetch",
      vi.fn().mockImplementation(() =>
        Promise.resolve(
          new Response(JSON.stringify(emptyDetail), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          })
        )
      )
    );
    const emptyHost = mountSolid(() => (
      <TicketDetailView
        idOrKey={item.itemKey}
        canWriteTasks={true}
        canApproveGates={true}
        refreshNonce={0}
        backLabel="Back to board"
        backHref="/"
        onNavigateWorkspace={vi.fn()}
        onNavigateTicket={vi.fn()}
        onTicketLoaded={vi.fn()}
        onMutated={vi.fn()}
      />
    ));
    await vi.waitFor(() => {
      expect(emptyHost.textContent).toContain(item.title);
    });
    expect(emptyHost.querySelector('[data-tokens-used="true"]')).toBeNull();
    clickDetailTab(emptyHost, "Activity");
    expect(emptyHost.textContent).toContain("Agent Usage & Runs (0)");
    expect(emptyHost.textContent).toContain("No agent usage runs recorded yet.");
  });

  it("WorkItemDialog renders compact Tokens Used summary and distinct model/effort pills", async () => {
    const item = makeWorkItem({ id: "wi-dialog-usage", itemKey: "CORE-71", title: "Dialog usage" });
    const detail: WorkItemDetail = {
      ...withServerAllowedActions(makeWorkItemDetail(item)),
      usageSummary: {
        runCount: 2,
        turnsUsed: 6,
        inputTokens: 8200,
        outputTokens: 1100,
        cachedTokens: 2000,
        costUsdUsed: 0.12,
        unpricedRunCount: 0,
        costSources: { reported: 2, estimated: 0, unpriced: 0 },
      },
      usageEvents: [
        {
          id: "ue-d1",
          workItemId: item.id,
          runId: "run-d1",
          actorId: "builder-1",
          role: "builder_agent",
          runtime: "agy",
          model: "gemini-2.5-pro",
          effort: "high",
          reviewFocus: null,
          turnsDelta: 3,
          inputTokens: 4100,
          outputTokens: 550,
          cachedTokens: 1000,
          costUsdDelta: 0.06,
          costSource: "reported",
          source: "daemon",
          createdAt: "2026-04-01T10:00:00.000Z",
        },
        {
          id: "ue-d2",
          workItemId: item.id,
          runId: "run-d2",
          actorId: "builder-1",
          role: "builder_agent",
          runtime: "agy",
          model: "gemini-2.5-pro",
          effort: "high",
          reviewFocus: null,
          turnsDelta: 3,
          inputTokens: 4100,
          outputTokens: 550,
          cachedTokens: 1000,
          costUsdDelta: 0.06,
          costSource: "reported",
          source: "daemon",
          createdAt: "2026-04-01T10:10:00.000Z",
        },
      ],
    };

    vi.stubGlobal(
      "fetch",
      vi.fn().mockImplementation(() =>
        Promise.resolve(
          new Response(JSON.stringify(detail), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          })
        )
      )
    );

    const host = mountSolid(() => (
      <WorkItemDialog
        workItemId={item.id}
        canWriteTasks={true}
        canApproveGates={true}
        refreshNonce={0}
        onClose={vi.fn()}
        onSelectWorkItem={vi.fn()}
        onMutated={vi.fn()}
      />
    ));

    await vi.waitFor(() => {
      expect(host.ownerDocument.body.querySelector('[data-tokens-used="true"]')).not.toBeNull();
    });

    const tokensBlock = host.ownerDocument.body.querySelector('[data-tokens-used="true"]');
    expect(tokensBlock?.textContent).toContain("Tokens Used");
    expect(tokensBlock?.textContent).toContain("8.2k in / 1.1k out / 2k cached");
    expect(tokensBlock?.textContent).toContain("2 run(s)");
    // Deduplicated to a single pill
    expect(tokensBlock?.querySelectorAll("[data-model-tag]").length).toBe(1);
    expect(
      tokensBlock?.querySelector('[data-model-tag="agy · gemini-2.5-pro (high)"]')
    ).not.toBeNull();
  });

  it("BoardView shows compact token summary only for items with non-zero tokens in Kanban and List views", () => {
    const project = makeProject();
    const withTokens = makeWorkItem({
      id: "wi-tok",
      itemKey: "CORE-80",
      title: "Has tokens",
      status: "in_progress",
    });
    const zeroTokens = makeWorkItem({
      id: "wi-zero",
      itemKey: "CORE-81",
      title: "No tokens",
      status: "ready",
    });
    const board: ProjectBoard = {
      project,
      items: [withTokens, zeroTokens],
      countsByStatus: makeCountsByStatus({ in_progress: 1, ready: 1 }),
      verdictsByWorkItemId: {},
      usageByWorkItemId: {
        "wi-tok": {
          runCount: 2,
          turnsUsed: 6,
          inputTokens: 12500,
          outputTokens: 3200,
          cachedTokens: 5000,
          costUsdUsed: 0.4,
          unpricedRunCount: 0,
          costSources: { reported: 2, estimated: 0, unpriced: 0 },
        },
        "wi-zero": {
          runCount: 1,
          turnsUsed: 0,
          inputTokens: 0,
          outputTokens: 0,
          cachedTokens: 0,
          costUsdUsed: 0,
          unpricedRunCount: 1,
          costSources: { reported: 0, estimated: 0, unpriced: 1 },
        },
      },
    };

    const kanbanHost = mountSolid(() => (
      <BoardView
        board={board}
        viewMode="board"
        onViewModeChange={vi.fn()}
        canWriteTasks={true}
        onSelectWorkItem={vi.fn()}
        onOpenNewItem={vi.fn()}
        onMutated={vi.fn()}
      />
    ));
    const kanbanSummaries = kanbanHost.querySelectorAll('[data-token-summary="true"]');
    expect(kanbanSummaries.length).toBe(1);
    expect(kanbanSummaries[0]?.textContent).toContain("12.5k in · 3.2k out · 5k cached");
    expect(kanbanSummaries[0]?.getAttribute("title")).toContain("12,500 in");

    const listHost = mountSolid(() => (
      <BoardView
        board={board}
        viewMode="list"
        onViewModeChange={vi.fn()}
        canWriteTasks={true}
        onSelectWorkItem={vi.fn()}
        onOpenNewItem={vi.fn()}
        onMutated={vi.fn()}
      />
    ));
    const listSummaries = listHost.querySelectorAll('[data-token-summary="true"]');
    expect(listSummaries.length).toBe(1);
    expect(listSummaries[0]?.textContent).toContain("12.5k in · 3.2k out · 5k cached");
    // List view keeps exact 10-column header count
    expect(listHost.querySelectorAll("table thead th").length).toBe(10);
  });
});

describe("PROJZ-70 detail view tabs", () => {
  it("WorkItemDialog defaults to Overview, lazily mounts off-tab content, renders neutral badges, resets on item switch, preserves tab on refresh, and keeps pending gate only on Overview", async () => {
    const itemA = makeWorkItem({
      id: "wi-tab-a",
      itemKey: "CORE-701",
      title: "Tabbed drawer item A",
      status: "awaiting_human_approval",
      specMarkdown: "Drawer spec A",
    });
    const detailA: WorkItemDetail = {
      ...withServerAllowedActions(makeWorkItemDetail(itemA)),
      pullRequests: [
        {
          id: "pr-a1",
          workItemId: itemA.id,
          repoId: "repo-1",
          prNumber: 70,
          prUrl: "/pulls/70",
          branchName: "feat/tabs",
          headSha: "1111222233334444",
          prState: "open",
          ciStatus: "success",
          verificationR2Key: null,
          lastSyncedAt: "2026-04-01T10:00:00.000Z",
        },
      ],
      media: [
        {
          id: "m-a1",
          workItemId: itemA.id,
          actorId: "builder-1",
          label: "Drawer screenshot",
          pairGroup: null,
          pairRole: null,
          r2Key: "media/drawer.png",
          url: "/media/drawer.png",
          contentType: "image/png",
          byteSize: 100,
          sha256: "aaa",
          createdAt: "2026-04-01T10:00:00.000Z",
        },
      ],
      checkpoints: [
        {
          id: "cp-a1",
          workItemId: itemA.id,
          fencingToken: 1,
          actorId: "builder-1",
          summary: "Drawer checkpoint",
          decisions: [],
          filesTouched: [],
          gitBranch: null,
          gitHeadSha: null,
          nextStep: "Verify tabs",
          turnsUsedDelta: 1,
          costUsdDelta: 0.1,
          artifactR2Key: null,
          createdAt: "2026-04-01T10:00:00.000Z",
        },
      ],
      approvalGates: [
        {
          id: "gate-a1",
          workItemId: itemA.id,
          gateType: "trust_boundary",
          reason: "Pending gate in overview only",
          requestedBy: "builder-1",
          status: "pending",
          decidedBy: null,
          decisionNote: null,
          createdAt: "2026-04-01T10:00:00.000Z",
          decidedAt: null,
        },
      ],
    };

    const itemB = makeWorkItem({
      id: "wi-tab-b",
      itemKey: "CORE-702",
      title: "Tabbed drawer item B",
      status: "ready",
      specMarkdown: "Drawer spec B",
    });
    const detailB = withServerAllowedActions(makeWorkItemDetail(itemB));

    vi.stubGlobal(
      "fetch",
      vi.fn().mockImplementation((url: string) => {
        const payload = url.includes("wi-tab-b") ? detailB : detailA;
        return Promise.resolve(
          new Response(JSON.stringify(payload), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          })
        );
      })
    );

    const [workItemId, setWorkItemId] = createSignal<string | null>(itemA.id);
    const [refreshNonce, setRefreshNonce] = createSignal(0);

    mountSolid(() => (
      <WorkItemDialog
        workItemId={workItemId()}
        canWriteTasks={true}
        canApproveGates={true}
        refreshNonce={refreshNonce()}
        onClose={vi.fn()}
        onSelectWorkItem={vi.fn()}
        onMutated={vi.fn()}
      />
    ));

    await vi.waitFor(() => {
      expect(document.body.textContent).toContain("Tabbed drawer item A");
    });

    const tabs = Array.from(document.body.querySelectorAll<HTMLButtonElement>('[role="tab"]'));
    expect(tabs).toHaveLength(5);
    expect(tabs[0]?.getAttribute("aria-selected")).toBe("true");

    // Neutral badge tone on Reviews, Media, Activity
    for (const [label, expectedCount] of [
      ["Reviews", "1"],
      ["Media", "1"],
      ["Activity", "1"],
    ] as const) {
      const tab = tabs.find((el) => (el.textContent ?? "").startsWith(label));
      expect(tab?.textContent?.trim()).toBe(`${label}${expectedCount}`);
      const badge = tab?.querySelector("span.rounded-full");
      expect(badge?.className).toContain("bg-surface-muted");
      expect(badge?.className).not.toContain("bg-status-approval-bg");
    }

    // All 5 panels exist in DOM; off-tab panels are hidden and lazily gated
    const panels = Array.from(document.body.querySelectorAll<HTMLElement>('[role="tabpanel"]'));
    expect(panels).toHaveLength(5);
    expect(panels.filter((p) => !p.hasAttribute("hidden"))).toHaveLength(1);
    expect(document.body.textContent).toContain("Drawer spec A");
    expect(document.body.textContent).toContain("Pending gate in overview only");
    expect(document.body.textContent).not.toContain("Drawer screenshot");
    expect(document.body.textContent).not.toContain("Drawer checkpoint");
    expect(document.body.textContent).not.toContain("Statechart Inspector");

    // Switch through all tabs
    clickDetailTab(document.body, "Reviews");
    expect(document.body.textContent).toContain("feat/tabs");
    expect(document.body.textContent).not.toContain("Pending gate in overview only");

    clickDetailTab(document.body, "Media");
    expect(document.body.textContent).toContain("Drawer screenshot");

    clickDetailTab(document.body, "Activity");
    expect(document.body.textContent).toContain("Drawer checkpoint");
    expect(document.body.textContent).not.toContain("Pending gate in overview only");
    expect(document.body.textContent).not.toContain("Approve Gate");

    // Same-item refresh preserves active tab
    setRefreshNonce(1);
    flush();
    await vi.waitFor(() => {
      const activityTab = Array.from(
        document.body.querySelectorAll<HTMLButtonElement>('[role="tab"]')
      ).find((el) => (el.textContent ?? "").startsWith("Activity"));
      expect(activityTab?.getAttribute("aria-selected")).toBe("true");
    });

    clickDetailTab(document.body, "State");
    expect(document.body.textContent).toContain("Statechart");

    // Switching work item resets tab back to Overview and shows empty states on empty tabs
    setWorkItemId(itemB.id);
    flush();
    await vi.waitFor(() => {
      expect(document.body.textContent).toContain("Tabbed drawer item B");
    });
    const overviewTabB = Array.from(
      document.body.querySelectorAll<HTMLButtonElement>('[role="tab"]')
    ).find((el) => (el.textContent ?? "").trim() === "Overview");
    expect(overviewTabB?.getAttribute("aria-selected")).toBe("true");

    clickDetailTab(document.body, "Reviews");
    expect(document.body.textContent).toContain(
      "No pull requests or review verdicts recorded yet."
    );

    clickDetailTab(document.body, "Media");
    expect(document.body.textContent).toContain("No screenshots or media uploaded yet.");

    clickDetailTab(document.body, "Activity");
    expect(document.body.textContent).toContain("No checkpoints recorded yet.");
  });

  it("TicketDetailView switches all 5 tabs, keeps pending gates on Overview only, Edit Content jumps to Overview, refresh preserves tab, and item switch resets tab", async () => {
    const itemA = makeWorkItem({
      id: "wi-page-a",
      itemKey: "CORE-710",
      title: "Tabbed page item A",
      status: "awaiting_human_approval",
      specMarkdown: "Page spec A",
    });
    const detailA: WorkItemDetail = {
      ...withServerAllowedActions(makeWorkItemDetail(itemA)),
      artifactUris: [{ r2Key: "artifacts/wi-page-a/report.json", uri: "/api/v1/report" }],
      pullRequests: [
        {
          id: "pr-pa1",
          workItemId: itemA.id,
          repoId: "repo-1",
          prNumber: 71,
          prUrl: "/pulls/71",
          branchName: "feat/page-tabs",
          headSha: "aaaabbbbccccdddd",
          prState: "open",
          ciStatus: "success",
          verificationR2Key: null,
          lastSyncedAt: "2026-04-01T10:00:00.000Z",
        },
      ],
      media: [
        {
          id: "m-pa1",
          workItemId: itemA.id,
          actorId: "builder-1",
          label: "Page screenshot",
          pairGroup: null,
          pairRole: null,
          r2Key: "media/page.png",
          url: "/media/page.png",
          contentType: "image/png",
          byteSize: 100,
          sha256: "bbb",
          createdAt: "2026-04-01T10:00:00.000Z",
        },
      ],
      checkpoints: [
        {
          id: "cp-pa1",
          workItemId: itemA.id,
          fencingToken: 1,
          actorId: "builder-1",
          summary: "Page checkpoint",
          decisions: [],
          filesTouched: [],
          gitBranch: null,
          gitHeadSha: null,
          nextStep: "Ship it",
          turnsUsedDelta: 1,
          costUsdDelta: 0.1,
          artifactR2Key: null,
          createdAt: "2026-04-01T10:00:00.000Z",
        },
      ],
      approvalGates: [
        {
          id: "gate-pa-pending",
          workItemId: itemA.id,
          gateType: "trust_boundary",
          reason: "Pending page gate reason",
          requestedBy: "builder-1",
          status: "pending",
          decidedBy: null,
          decisionNote: null,
          createdAt: "2026-04-01T10:00:00.000Z",
          decidedAt: null,
        },
        {
          id: "gate-pa-decided",
          workItemId: itemA.id,
          gateType: "trust_boundary",
          reason: "Previously approved gate",
          requestedBy: "builder-1",
          status: "approved",
          decidedBy: "human-1",
          decisionNote: "LGTM",
          createdAt: "2026-04-01T09:00:00.000Z",
          decidedAt: "2026-04-01T09:30:00.000Z",
        },
      ],
      events: [
        {
          projectId: "proj-1",
          workItemId: itemA.id,
          seq: 1,
          lane: null,
          eventType: "work_item_created",
          source: "system",
          eventLine: "Created CORE-710",
          payload: {},
          createdAt: "2026-04-01T08:00:00.000Z",
        },
      ],
      roleMessages: [],
    };

    const itemB = makeWorkItem({
      id: "wi-page-b",
      itemKey: "CORE-711",
      title: "Tabbed page item B",
      status: "ready",
      specMarkdown: "Page spec B",
    });
    const detailB = withServerAllowedActions(makeWorkItemDetail(itemB));

    vi.stubGlobal(
      "fetch",
      vi.fn().mockImplementation((url: string) => {
        const payload = url.includes("CORE-711") ? detailB : detailA;
        return Promise.resolve(
          new Response(JSON.stringify(payload), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          })
        );
      })
    );

    const [idOrKey, setIdOrKey] = createSignal(itemA.itemKey);
    const [refreshNonce, setRefreshNonce] = createSignal(0);

    const host = mountSolid(() => (
      <TicketDetailView
        idOrKey={idOrKey()}
        canWriteTasks={true}
        canApproveGates={true}
        refreshNonce={refreshNonce()}
        backLabel="Back to board"
        backHref="/"
        onNavigateWorkspace={vi.fn()}
        onNavigateTicket={vi.fn()}
        onTicketLoaded={vi.fn()}
        onMutated={vi.fn()}
      />
    ));

    await vi.waitFor(() => {
      expect(host.textContent).toContain("Tabbed page item A");
    });

    const tabs = Array.from(host.querySelectorAll<HTMLButtonElement>('[role="tab"]'));
    expect(tabs).toHaveLength(5);
    expect(tabs[0]?.getAttribute("aria-selected")).toBe("true");
    // Reviews: 1 PR + 1 verification section = 2
    // Media: 1
    // Activity: 1 checkpoint + 1 decided gate + 1 event = 3 (pending gate excluded)
    expect(tabs[1]?.textContent?.trim()).toBe("Reviews2");
    expect(tabs[2]?.textContent?.trim()).toBe("Media1");
    expect(tabs[3]?.textContent?.trim()).toBe("Activity3");
    for (const idx of [1, 2, 3]) {
      const badge = tabs[idx]?.querySelector("span.rounded-full");
      expect(badge?.className).toContain("bg-surface-muted");
      expect(badge?.className).not.toContain("bg-status-approval-bg");
    }

    // Overview has spec and pending gate, not reviews/media/activity/state
    expect(host.textContent).toContain("Page spec A");
    expect(host.textContent).toContain("Pending page gate reason");
    expect(host.textContent).not.toContain("Page screenshot");
    expect(host.textContent).not.toContain("Page checkpoint");

    clickDetailTab(host, "Reviews");
    expect(host.textContent).toContain("feat/page-tabs");
    expect(host.textContent).toContain("artifacts/wi-page-a/report.json");

    clickDetailTab(host, "Media");
    expect(host.textContent).toContain("Page screenshot");

    clickDetailTab(host, "Activity");
    expect(host.textContent).toContain("Page checkpoint");
    expect(host.textContent).toContain("Decided Gates (1)");
    expect(host.textContent).toContain("Previously approved gate");
    expect(host.textContent).not.toContain("Pending page gate reason");
    expect(host.textContent).not.toContain("Approve Gate");

    // Same-item refresh preserves active tab
    setRefreshNonce(1);
    flush();
    await vi.waitFor(() => {
      const activityTab = Array.from(host.querySelectorAll<HTMLButtonElement>('[role="tab"]')).find(
        (el) => (el.textContent ?? "").startsWith("Activity")
      );
      expect(activityTab?.getAttribute("aria-selected")).toBe("true");
    });

    // Clicking Edit Content switches back to Overview and reveals inline edit form
    const editBtn = findButtonByText(host, "Edit Content");
    expect(editBtn).toBeDefined();
    editBtn?.click();
    flush();
    expect(
      Array.from(host.querySelectorAll<HTMLButtonElement>('[role="tab"]'))[0]?.getAttribute(
        "aria-selected"
      )
    ).toBe("true");
    expect(host.querySelector('form button[type="submit"]')).not.toBeNull();

    // Switching to State tab then switching work item resets to Overview
    clickDetailTab(host, "State");
    expect(host.textContent).toContain("State Trajectory");

    setIdOrKey(itemB.itemKey);
    flush();
    await vi.waitFor(() => {
      expect(host.textContent).toContain("Tabbed page item B");
    });
    expect(
      Array.from(host.querySelectorAll<HTMLButtonElement>('[role="tab"]'))[0]?.getAttribute(
        "aria-selected"
      )
    ).toBe("true");

    clickDetailTab(host, "Reviews");
    expect(host.textContent).toContain(
      "No pull requests, verification packets, or review verdicts recorded yet."
    );
  });

  it("shows Declare blocker only for an enabled lease and records the blocker reason", async () => {
    const futureIso = "2099-01-01T00:00:00.000Z";
    const holder = makeActorUser({
      id: "builder-1",
      displayName: "Lease Holder",
      role: "builder_agent",
      scopes: ["tasks:write"],
    });
    const stranger = makeActorUser({
      id: "human-2",
      displayName: "Someone Else",
      role: "human",
      scopes: ["tasks:write"],
    });

    function leasedItem(overrides?: Partial<WorkItemRecord>) {
      return makeWorkItem({
        id: "wi-block",
        itemKey: "CORE-BLK",
        title: "Lease held feature",
        status: "leased",
        activeLeaseActorId: "builder-1",
        activeFencingToken: 4,
        leaseExpiresAt: futureIso,
        ...overrides,
      });
    }

    function transitionEvent(
      reason: string,
      seq: number,
      toStatus = "blocked",
      cause?: string
    ): ProjectEventRecord {
      return {
        projectId: "proj-1",
        seq,
        lane: null,
        source: "worker",
        workItemId: "wi-block",
        eventType: "work_item_transitioned",
        eventLine: `worker:CORE-BLK status leased->${toStatus}`,
        payload: {
          toStatus,
          reason,
          ...(cause !== undefined ? { cause } : {}),
        },
        createdAt: "2026-01-02T00:00:00.000Z",
      };
    }

    function stubDetail(detail: WorkItemDetail) {
      vi.stubGlobal(
        "fetch",
        vi.fn().mockImplementation(() =>
          Promise.resolve(
            new Response(JSON.stringify(detail), {
              status: 200,
              headers: { "Content-Type": "application/json" },
            })
          )
        )
      );
    }

    async function mountTicket(
      detail: WorkItemDetail,
      options?: { canWriteTasks?: boolean; currentActor?: ReturnType<typeof makeActorUser> | null }
    ) {
      const host = mountSolid(() => (
        <TicketDetailView
          idOrKey={detail.workItem.itemKey}
          currentActor={options?.currentActor}
          canWriteTasks={options?.canWriteTasks ?? true}
          canApproveGates={true}
          refreshNonce={0}
          backLabel="Back"
          backHref="/"
          onNavigateWorkspace={vi.fn()}
          onNavigateTicket={vi.fn()}
          onTicketLoaded={vi.fn()}
          onMutated={vi.fn()}
        />
      ));
      await vi.waitFor(() => {
        expect(host.textContent).toContain(detail.workItem.title);
      });
      return host;
    }

    async function mountDialog(
      detail: WorkItemDetail,
      options?: { canWriteTasks?: boolean; currentActor?: ReturnType<typeof makeActorUser> | null }
    ) {
      mountSolid(() => (
        <WorkItemDialog
          workItemId={detail.workItem.id}
          currentActor={options?.currentActor}
          canWriteTasks={options?.canWriteTasks ?? true}
          canApproveGates={true}
          refreshNonce={0}
          onClose={vi.fn()}
          onSelectWorkItem={vi.fn()}
          onMutated={vi.fn()}
        />
      ));
      await vi.waitFor(() => {
        expect(document.body.textContent).toContain(detail.workItem.title);
      });
      return document.body;
    }

    const ready = withServerAllowedActions(
      makeWorkItemDetail(makeWorkItem({ id: "wi-ready", itemKey: "CORE-RDY", title: "Ready item" }))
    );
    stubDetail(ready);
    const readyTicket = await mountTicket(ready, { currentActor: holder });
    expect(readyTicket.querySelector("[data-declare-blocker]")).toBeNull();
    cleanupAll();
    stubDetail(ready);
    const readyDialog = await mountDialog(ready, { currentActor: holder });
    expect(readyDialog.querySelector("[data-declare-blocker]")).toBeNull();
    cleanupAll();

    const leased = withServerAllowedActions(makeWorkItemDetail(leasedItem()));
    stubDetail(leased);
    const holderTicket = await mountTicket(leased, { currentActor: holder });
    const holderForm = holderTicket.querySelector('[data-declare-blocker="form"]');
    expect(holderForm).not.toBeNull();
    const holderReason = holderForm?.querySelector(
      'textarea[aria-label="Blocker reason"]'
    ) as HTMLTextAreaElement;
    const holderButton = findButtonByText(holderForm ?? holderTicket, "Declare blocker");
    expect(holderReason.disabled).toBe(false);
    expect(holderButton?.disabled).toBe(true);
    setInputValue(holderReason, "   ");
    flush();
    expect(holderButton?.disabled).toBe(true);
    setInputValue(holderReason, "Need a production credential");
    flush();
    expect(holderButton?.disabled).toBe(false);
    cleanupAll();

    stubDetail(leased);
    const holderDialog = await mountDialog(leased, { currentActor: holder });
    const dialogForm = holderDialog.querySelector('[data-declare-blocker="form"]');
    const dialogButton = findButtonByText(dialogForm ?? holderDialog, "Declare blocker");
    const dialogReason = dialogForm?.querySelector(
      'textarea[aria-label="Blocker reason"]'
    ) as HTMLTextAreaElement;
    expect(dialogButton).toBeDefined();
    setInputValue(dialogReason, "Need a production credential");
    flush();
    expect(dialogButton?.disabled).toBe(false);
    cleanupAll();

    stubDetail(leased);
    const strangerTicket = await mountTicket(leased, { currentActor: stranger });
    expect(strangerTicket.textContent).toContain(
      "Only the active lease holder can declare a blocker."
    );
    const strangerReason = strangerTicket.querySelector(
      'textarea[aria-label="Blocker reason"]'
    ) as HTMLTextAreaElement;
    const strangerButton = findButtonByText(strangerTicket, "Declare blocker");
    expect(strangerReason.disabled).toBe(true);
    expect(strangerButton?.disabled).toBe(true);
    cleanupAll();

    stubDetail(leased);
    const omittedTicket = await mountTicket(leased);
    expect(omittedTicket.querySelector('[data-declare-blocker="holder"]')?.textContent).toContain(
      "Only the active lease holder can declare a blocker."
    );
    expect(
      (omittedTicket.querySelector('textarea[aria-label="Blocker reason"]') as HTMLTextAreaElement)
        .disabled
    ).toBe(true);
    cleanupAll();

    stubDetail(leased);
    const readOnlyTicket = await mountTicket(leased, {
      canWriteTasks: false,
      currentActor: holder,
    });
    expect(
      readOnlyTicket.querySelector('[data-declare-blocker="form"] [data-scope-note="tasks:write"]')
    ).not.toBeNull();
    expect(findButtonByText(readOnlyTicket, "Declare blocker")).toBeUndefined();
    cleanupAll();

    stubDetail(leased);
    const readOnlyDialog = await mountDialog(leased, {
      canWriteTasks: false,
      currentActor: holder,
    });
    expect(
      readOnlyDialog.querySelector('[data-declare-blocker="form"] [data-scope-note="tasks:write"]')
    ).not.toBeNull();
    cleanupAll();

    const blocked = withServerAllowedActions(
      makeWorkItemDetail(
        leasedItem({
          status: "blocked",
          title: "Blocked feature",
          activeLeaseActorId: null,
          activeFencingToken: 4,
          leaseExpiresAt: null,
        })
      )
    );
    blocked.events = [
      transitionEvent("Need a production credential", 6, "blocked", DECLARE_BLOCKER_EVENT_CAUSE),
      {
        ...transitionEvent("ignored", 4, "leased"),
        eventType: "work_item_updated",
      },
      transitionEvent("Blocked by 01OLDERBLOCKER", 2),
    ];
    stubDetail(blocked);
    const blockedTicket = await mountTicket(blocked, { currentActor: holder });
    const reasonSection = blockedTicket.querySelector('[data-declare-blocker="reason"]');
    expect(reasonSection?.textContent).toContain("Declared blocker reason");
    expect(reasonSection?.textContent).toContain("Need a production credential");
    expect(blockedTicket.querySelector('[data-declare-blocker="form"]')).toBeNull();
    cleanupAll();

    stubDetail(blocked);
    const blockedDialog = await mountDialog(blocked, { currentActor: holder });
    expect(blockedDialog.querySelector('[data-declare-blocker="reason"]')?.textContent).toContain(
      "Need a production credential"
    );
    expect(blockedDialog.querySelector('[data-declare-blocker="form"]')).toBeNull();
    cleanupAll();

    const blockedWithoutReason = withServerAllowedActions(
      makeWorkItemDetail(
        leasedItem({
          status: "blocked",
          title: "DAG blocked feature",
          activeLeaseActorId: null,
          leaseExpiresAt: null,
        })
      )
    );
    blockedWithoutReason.events = [
      transitionEvent("Blocked by 01MB38KTFME3ECFJD9ZSPV33SM", 3),
      transitionEvent("work_item_updated", 2),
      transitionEvent("Webhook moved the item to blocked", 1),
    ];
    stubDetail(blockedWithoutReason);
    const dagTicket = await mountTicket(blockedWithoutReason, { currentActor: holder });
    expect(dagTicket.textContent).not.toContain("Declared blocker");
    expect(dagTicket.querySelector("[data-declare-blocker]")).toBeNull();
    cleanupAll();

    let current = leased;
    const posted: unknown[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn().mockImplementation((input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.endsWith("/commands") && init?.method === "POST") {
          posted.push(JSON.parse(String(init.body)));
          current = withServerAllowedActions(
            makeWorkItemDetail(
              leasedItem({
                status: "blocked",
                title: "Lease held feature",
                activeLeaseActorId: null,
                leaseExpiresAt: null,
              })
            )
          );
          current.events = [
            transitionEvent(
              "Need a production credential",
              6,
              "blocked",
              DECLARE_BLOCKER_EVENT_CAUSE
            ),
          ];
          return Promise.resolve(
            new Response(
              JSON.stringify({
                command: "declare_blocker",
                workItemId: current.workItem.id,
                status: "blocked",
              }),
              {
                status: 200,
                headers: { "Content-Type": "application/json" },
              }
            )
          );
        }
        return Promise.resolve(
          new Response(JSON.stringify(current), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          })
        );
      })
    );
    const submitTicket = await mountTicket(leased, { currentActor: holder });
    const submitReason = submitTicket.querySelector(
      'textarea[aria-label="Blocker reason"]'
    ) as HTMLTextAreaElement;
    setInputValue(submitReason, "  Need a production credential  ");
    flush();
    findButtonByText(submitTicket, "Declare blocker")?.click();
    await vi.waitFor(() => {
      expect(submitTicket.querySelector('[data-declare-blocker="reason"]')?.textContent).toContain(
        "Need a production credential"
      );
    });
    expect(posted).toEqual([
      {
        type: "declare_blocker",
        fencingToken: 4,
        reason: "Need a production credential",
      },
    ]);
    expect(submitTicket.querySelector('[data-declare-blocker="form"]')).toBeNull();
  });
});

describe("VCS sync health", () => {
  const receivedAt = "2026-03-01T15:04:00.000Z";
  const delivery = {
    provider: "github",
    deliveryId: "delivery-abc-123",
    eventType: "pull_request",
    receivedAt,
  };

  function reconcileItem(overrides?: Record<string, unknown>) {
    return {
      projectId: "proj-1",
      repoId: "repo-1",
      provider: "github",
      owner: "acme",
      repo: "projectz",
      prNumber: 12,
      workItemId: "wi-1",
      itemKey: "CORE-9",
      prState: "open",
      outcome: "skipped",
      reason: "vcs_provider_disabled",
      ...overrides,
    };
  }

  function reconcileResult(overrides?: Record<string, unknown>) {
    return {
      dryRun: true,
      scanned: 1,
      merged: 0,
      closed: 0,
      stillOpen: 0,
      skipped: 1,
      errors: 0,
      items: [reconcileItem()],
      ...overrides,
    };
  }

  async function flushAsync() {
    await new Promise<void>((resolve) => {
      const channel = new MessageChannel();
      channel.port1.onmessage = () => {
        channel.port1.close();
        channel.port2.close();
        resolve();
      };
      channel.port2.postMessage(undefined);
    });
    flush();
  }

  function stubVcsSync(options?: {
    deliveries?: unknown[] | Promise<Response>;
    reconcile?: (init?: RequestInit) => Promise<Response> | Response;
    deliveryError?: string;
  }) {
    const calls: Array<{ url: string; method: string; body: string | null }> = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method ?? "GET").toUpperCase();
      const body = typeof init?.body === "string" ? init.body : null;
      calls.push({ url, method, body });
      if (url.includes("/vcs/webhook-deliveries")) {
        if (options?.deliveries instanceof Promise) {
          return options.deliveries;
        }
        if (options?.deliveryError) {
          return jsonResponse({ error: { code: "INTERNAL", message: options.deliveryError } }, 500);
        }
        return jsonResponse({ deliveries: options?.deliveries ?? [] });
      }
      if (url.includes("/vcs/reconcile-prs")) {
        return options?.reconcile?.(init) ?? jsonResponse(reconcileResult());
      }
      return jsonResponse({});
    });
    vi.stubGlobal("fetch", fetchMock);
    return { calls, fetchMock };
  }

  it("renders the VCS sync section between provider settings and connected repositories", async () => {
    stubSettingsDeliveries();
    const project = makeProject();
    const host = mountSolid(() => (
      <ProjectSettingsView
        project={project}
        vcsSettings={{
          projectId: project.id,
          provider: "github",
          enabled: true,
          config: {
            apiBaseUrl: "https://api.github.com",
            appId: "998877",
            defaultInstallationId: 12345,
          },
          secretsStatus: {
            hasPrivateKey: true,
            hasAccessToken: false,
            hasWebhookSecret: true,
          },
          webhookUrl: "https://control.example/webhooks/projects/proj-1/github",
          updatedAt: "2026-01-01T00:00:00.000Z",
        }}
        vcsProviders={makeVcsProviders()}
        repositories={[]}
        onMutated={vi.fn()}
      />
    ));

    const headings = Array.from(host.querySelectorAll("h2")).map((heading) =>
      heading.textContent?.trim()
    );
    const providerIndex = headings.indexOf("VCS Provider Configuration");
    const syncIndex = headings.indexOf("VCS sync");
    const reposIndex = headings.indexOf("Connected Repositories");
    expect(providerIndex).toBeGreaterThanOrEqual(0);
    expect(syncIndex).toBe(providerIndex + 1);
    expect(reposIndex).toBe(syncIndex + 1);
    const section = host.querySelector('[data-section="vcs-sync"]');
    expect(section?.textContent).toContain("does not update projectz");
    expect(section?.textContent).toContain("up to 50 per run");
    expect(section?.textContent).toContain("accepted deliveries only");
    expect(host.querySelectorAll("form")).toHaveLength(2);
    await vi.waitFor(() => {
      expect(section?.textContent).toContain("No accepted webhook deliveries in the last 30 days.");
    });
  });

  it("shows a loading state until deliveries settle, then an empty or error state", async () => {
    let resolveDeliveries: (response: Response) => void = () => {};
    const pending = new Promise<Response>((resolve) => {
      resolveDeliveries = resolve;
    });
    stubVcsSync({ deliveries: pending });
    const loadingHost = mountSolid(() => (
      <VcsSyncHealthSection projectId="proj-1" providers={makeVcsProviders()} />
    ));
    expect(loadingHost.textContent).toContain("Loading deliveries…");
    expect(loadingHost.textContent).not.toContain("No accepted webhook deliveries");
    resolveDeliveries(jsonResponse({ deliveries: [] }));
    await vi.waitFor(() => {
      expect(loadingHost.textContent).toContain(
        "No accepted webhook deliveries in the last 30 days."
      );
    });
    expect(loadingHost.textContent).not.toContain("Loading deliveries…");

    cleanupAll();
    stubVcsSync({ deliveryError: "Delivery store unavailable" });
    const errorHost = mountSolid(() => (
      <VcsSyncHealthSection projectId="proj-1" providers={makeVcsProviders()} />
    ));
    await vi.waitFor(() => {
      const alert = errorHost.querySelector('[data-section="vcs-sync"] [role="alert"]');
      expect(alert?.textContent).toContain("Delivery store unavailable");
    });
    expect(errorHost.textContent).not.toContain("No accepted webhook deliveries");
  });

  it("renders accepted deliveries and reconcile rows without marking delivery age", async () => {
    const { calls } = stubVcsSync({
      deliveries: [delivery],
      reconcile: () =>
        jsonResponse(
          reconcileResult({
            items: [
              reconcileItem(),
              reconcileItem({
                prNumber: 13,
                workItemId: "missing-work-item",
                itemKey: null,
                outcome: "error",
                reason: undefined,
                error: "provider_timeout",
                prState: null,
              }),
            ],
            scanned: 2,
            errors: 1,
          })
        ),
    });
    const host = mountSolid(() => (
      <VcsSyncHealthSection projectId="proj-1" providers={makeVcsProviders()} />
    ));
    await vi.waitFor(() => {
      expect(host.textContent).toContain(delivery.deliveryId);
    });

    const deliveryTime = host.querySelector("time");
    expect(deliveryTime?.getAttribute("datetime")).toBe(receivedAt);
    expect(deliveryTime?.getAttribute("title")).toBe(receivedAt);
    expect(deliveryTime?.textContent).toBe(formatTimestamp(receivedAt));
    expect(host.textContent).toContain("pull_request");
    expect(host.textContent).toContain("GitHub");
    expect(host.textContent).toContain("Accepted webhook deliveries (1)");
    const deliveryTable = host.querySelectorAll("table")[0];
    expect(deliveryTable?.textContent).not.toContain("Work item");
    expect(deliveryTable?.textContent).not.toContain("healthy");
    expect(deliveryTable?.textContent).not.toContain("unhealthy");

    const getsBefore = calls.filter((call) => call.url.includes("/vcs/webhook-deliveries")).length;
    findButtonByText(host, "Dry run")?.click();
    flush();
    await vi.waitFor(() => {
      expect(host.querySelector('[role="status"]')?.textContent).toContain("Dry run.");
    });
    expect(host.textContent).toContain("acme/projectz#12");
    expect(host.textContent).toContain("Skipped");
    expect(host.textContent).toContain("vcs_provider_disabled");
    expect(host.querySelector('a[href="/tickets/CORE-9"]')?.textContent).toBe("CORE-9");
    expect(host.textContent).toContain("missing-work-item");
    expect(host.textContent).toContain("Error");
    expect(host.textContent).toContain("provider_timeout");
    expect(host.querySelector('a[href="/tickets/missing-work-item"]')).toBeNull();
    expect(calls.filter((call) => call.url.includes("/vcs/webhook-deliveries"))).toHaveLength(
      getsBefore
    );
  });

  it("dry-runs immediately and posts a live reconcile only after confirm", async () => {
    const resolvers: Array<(response: Response) => void> = [];
    const { calls } = stubVcsSync({
      deliveries: [],
      reconcile: () =>
        new Promise<Response>((resolve) => {
          resolvers.push(resolve);
        }),
    });
    const host = mountSolid(() => (
      <VcsSyncHealthSection projectId="proj-1" providers={makeVcsProviders()} />
    ));
    await vi.waitFor(() => {
      expect(host.textContent).toContain("No accepted webhook deliveries in the last 30 days.");
    });

    const dryRun = findButtonByText(host, "Dry run");
    dryRun?.click();
    dryRun?.click();
    flush();
    expect(calls.filter((call) => call.url.includes("/vcs/reconcile-prs"))).toHaveLength(1);
    expect(JSON.parse(calls.find((call) => call.method === "POST")?.body ?? "{}")).toEqual({
      dryRun: true,
      minAgeSeconds: 0,
      limit: 50,
    });
    expect(dryRun?.disabled).toBe(true);
    expect(dryRun?.textContent).toContain("Running dry run");
    expect(findButtonByText(host, "Reconcile now")?.disabled).toBe(true);

    resolvers[0]?.(jsonResponse(reconcileResult({ scanned: 50, items: [], skipped: 0 })));
    await vi.waitFor(() => {
      expect(host.textContent).toContain("This batch stopped at 50 open links.");
    });

    const postsBeforeConfirm = calls.filter((call) => call.method === "POST").length;
    findButtonByText(host, "Reconcile now")?.click();
    flush();
    expect(findButtonByText(host, "Confirm reconcile")).toBeDefined();
    expect(calls.filter((call) => call.method === "POST")).toHaveLength(postsBeforeConfirm);
    findButtonByText(host, "Cancel")?.click();
    flush();
    expect(findButtonByText(host, "Confirm reconcile")).toBeUndefined();
    expect(calls.filter((call) => call.method === "POST")).toHaveLength(postsBeforeConfirm);

    findButtonByText(host, "Reconcile now")?.click();
    flush();
    findButtonByText(host, "Confirm reconcile")?.click();
    flush();
    const posts = calls.filter((call) => call.url.includes("/vcs/reconcile-prs"));
    expect(posts).toHaveLength(2);
    expect(JSON.parse(posts[1]?.body ?? "{}")).toEqual({
      dryRun: false,
      minAgeSeconds: 0,
      limit: 50,
    });
    resolvers[1]?.(
      jsonResponse(reconcileResult({ dryRun: false, scanned: 0, items: [], skipped: 0 }))
    );
    await vi.waitFor(() => {
      expect(host.textContent).toContain("There are no open PR or MR links to reconcile.");
    });
    expect(host.textContent).toContain("Live run.");
    expect(host.textContent).not.toContain("This batch stopped at 50 open links.");
  });

  it("does not call reconcile without projects:write and still refreshes deliveries", async () => {
    const { calls } = stubVcsSync({ deliveries: [delivery] });
    const host = mountSolid(() => (
      <VcsSyncHealthSection
        projectId="proj-1"
        providers={makeVcsProviders()}
        canWriteProjects={false}
      />
    ));
    await vi.waitFor(() => {
      expect(host.textContent).toContain(delivery.deliveryId);
    });

    const dryRun = findButtonByText(host, "Dry run");
    const reconcile = findButtonByText(host, "Reconcile now");
    expect(dryRun?.disabled).toBe(true);
    expect(reconcile?.disabled).toBe(true);
    expect(dryRun?.getAttribute("title")).toBe("Requires projects:write");
    expect(reconcile?.textContent).toContain("Requires projects:write");
    dryRun?.click();
    reconcile?.click();
    flush();
    expect(calls.filter((call) => call.url.includes("/vcs/reconcile-prs"))).toHaveLength(0);

    const getsBefore = calls.filter((call) => call.url.includes("/vcs/webhook-deliveries")).length;
    findButtonByText(host, "Refresh deliveries")?.click();
    flush();
    await vi.waitFor(() => {
      expect(
        calls.filter((call) => call.url.includes("/vcs/webhook-deliveries?limit=20"))
      ).toHaveLength(getsBefore + 1);
    });
  });

  it("resets reconcile result, error, confirming, and running state immediately on project switch", async () => {
    const pending: Array<{
      url: string;
      resolve: (response: Response) => void;
      reject: (reason?: unknown) => void;
    }> = [];
    stubVcsSync({
      deliveries: [],
      reconcile: () => {
        const lastIndex = pending.length;
        return new Promise<Response>((resolve, reject) => {
          pending.push({ url: `req-${lastIndex}`, resolve, reject });
        });
      },
    });
    const [projectId, setProjectId] = createSignal("proj-a");
    const host = mountSolid(() => (
      <VcsSyncHealthSection projectId={projectId()} providers={makeVcsProviders()} />
    ));
    await vi.waitFor(() => {
      expect(host.textContent).toContain("No accepted webhook deliveries in the last 30 days.");
    });

    // 1. reconcileResult resets immediately on project switch.
    findButtonByText(host, "Dry run")?.click();
    flush();
    pending[0]?.resolve(jsonResponse(reconcileResult({ items: [reconcileItem()] })));
    await vi.waitFor(() => {
      expect(host.querySelector('[role="status"]')?.textContent).toContain("Dry run.");
    });
    setProjectId("proj-b");
    flush();
    expect(host.querySelector('[role="status"]')).toBeNull();
    expect(host.textContent).not.toContain("acme/projectz#12");

    // 2. reconcileError resets immediately on project switch.
    findButtonByText(host, "Dry run")?.click();
    flush();
    pending[1]?.resolve(
      jsonResponse({ error: { code: "BAD_GATEWAY", message: "Project B reconcile error" } }, 502)
    );
    await vi.waitFor(() => {
      expect(host.querySelector('[role="alert"]')?.textContent).toContain(
        "Project B reconcile error"
      );
    });
    setProjectId("proj-c");
    flush();
    expect(host.querySelector('[role="alert"]')).toBeNull();

    // 3. confirming resets immediately on project switch.
    findButtonByText(host, "Reconcile now")?.click();
    flush();
    expect(findButtonByText(host, "Confirm reconcile")).toBeDefined();
    setProjectId("proj-d");
    flush();
    expect(findButtonByText(host, "Confirm reconcile")).toBeUndefined();
    expect(findButtonByText(host, "Cancel")).toBeUndefined();
    expect(findButtonByText(host, "Dry run")?.disabled).toBe(false);
    expect(findButtonByText(host, "Reconcile now")?.disabled).toBe(false);

    // 4. running and reconcileInFlight reset immediately while a live reconcile is in flight.
    findButtonByText(host, "Reconcile now")?.click();
    flush();
    findButtonByText(host, "Confirm reconcile")?.click();
    flush();
    expect(findButtonByText(host, "Reconciling…")?.disabled).toBe(true);
    setProjectId("proj-e");
    flush();
    const dryRunAfter = findButtonByText(host, "Dry run");
    const reconcileAfter = findButtonByText(host, "Reconcile now");
    expect(dryRunAfter?.disabled).toBe(false);
    expect(reconcileAfter?.disabled).toBe(false);
    // Confirming is interactive again right away without waiting for proj-d to settle.
    reconcileAfter?.click();
    flush();
    expect(findButtonByText(host, "Confirm reconcile")).toBeDefined();
  });

  it("ignores late-resolving and late-rejecting reconcile responses after A -> B and concurrent B", async () => {
    const deferreds: Array<{
      resolve: (response: Response) => void;
      reject: (reason?: unknown) => void;
    }> = [];
    stubVcsSync({
      deliveries: [],
      reconcile: () =>
        new Promise<Response>((resolve, reject) => {
          deferreds.push({ resolve, reject });
        }),
    });
    const [projectId, setProjectId] = createSignal("proj-a");
    const host = mountSolid(() => (
      <VcsSyncHealthSection projectId={projectId()} providers={makeVcsProviders()} />
    ));
    await vi.waitFor(() => {
      expect(host.textContent).toContain("No accepted webhook deliveries in the last 30 days.");
    });

    // Late resolve after A -> B while B has its own reconcile in flight.
    findButtonByText(host, "Dry run")?.click();
    flush();
    setProjectId("proj-b");
    flush();
    const dryRunB = findButtonByText(host, "Dry run");
    expect(dryRunB?.disabled).toBe(false);
    expect(dryRunB?.getAttribute("aria-disabled")).toBeNull();
    expect(dryRunB?.hasAttribute("data-pending")).toBe(false);
    dryRunB?.click();
    flush();
    expect(deferreds).toHaveLength(2);
    expect(findButtonByText(host, "Running dry run…")?.disabled).toBe(true);

    deferreds[0]?.resolve(
      jsonResponse(
        reconcileResult({
          items: [reconcileItem({ itemKey: "STALE-A" })],
        })
      )
    );
    await flushAsync();
    expect(host.textContent).not.toContain("STALE-A");
    expect(host.querySelector('[role="status"]')).toBeNull();
    // B's active reconcile remains in flight.
    expect(findButtonByText(host, "Running dry run…")?.disabled).toBe(true);

    deferreds[1]?.resolve(
      jsonResponse(
        reconcileResult({
          items: [reconcileItem({ itemKey: "FRESH-B" })],
        })
      )
    );
    await vi.waitFor(() => {
      expect(host.textContent).toContain("FRESH-B");
    });
    expect(findButtonByText(host, "Dry run")?.disabled).toBe(false);

    // Late reject after B -> C while C has its own reconcile in flight.
    findButtonByText(host, "Dry run")?.click();
    flush();
    setProjectId("proj-c");
    flush();
    findButtonByText(host, "Dry run")?.click();
    flush();
    expect(deferreds).toHaveLength(4);
    expect(findButtonByText(host, "Running dry run…")?.disabled).toBe(true);

    deferreds[2]?.reject(new Error("Stale B failure"));
    await flushAsync();
    expect(host.querySelector('[role="alert"]')).toBeNull();
    expect(findButtonByText(host, "Running dry run…")?.disabled).toBe(true);

    deferreds[3]?.resolve(
      jsonResponse(
        reconcileResult({
          items: [reconcileItem({ itemKey: "FRESH-C" })],
        })
      )
    );
    await vi.waitFor(() => {
      expect(host.textContent).toContain("FRESH-C");
    });
    expect(findButtonByText(host, "Dry run")?.disabled).toBe(false);
  });

  it("ignores stale reconcile responses on A -> B -> A and after unmount", async () => {
    const deferreds: Array<{
      resolve: (response: Response) => void;
      reject: (reason?: unknown) => void;
    }> = [];
    stubVcsSync({
      deliveries: [],
      reconcile: () =>
        new Promise<Response>((resolve, reject) => {
          deferreds.push({ resolve, reject });
        }),
    });
    const [projectId, setProjectId] = createSignal("proj-a");
    const host = mountSolid(() => (
      <VcsSyncHealthSection projectId={projectId()} providers={makeVcsProviders()} />
    ));
    await vi.waitFor(() => {
      expect(host.textContent).toContain("No accepted webhook deliveries in the last 30 days.");
    });

    // A -> B -> A with late resolve from original A request.
    findButtonByText(host, "Dry run")?.click();
    flush();
    setProjectId("proj-b");
    flush();
    setProjectId("proj-a");
    flush();
    deferreds[0]?.resolve(
      jsonResponse(reconcileResult({ items: [reconcileItem({ itemKey: "STALE-A1" })] }))
    );
    await flushAsync();
    expect(host.textContent).not.toContain("STALE-A1");
    expect(host.querySelector('[role="status"]')).toBeNull();
    expect(findButtonByText(host, "Dry run")?.disabled).toBe(false);

    // A -> B -> A with late reject from original A request.
    findButtonByText(host, "Dry run")?.click();
    flush();
    setProjectId("proj-b");
    flush();
    setProjectId("proj-a");
    flush();
    deferreds[1]?.reject(new Error("stale-a2-error"));
    await flushAsync();
    expect(host.querySelector('[role="alert"]')).toBeNull();
    expect(findButtonByText(host, "Dry run")?.disabled).toBe(false);

    // Post-unmount resolve and reject settle cleanly without writing to disposed signals.
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    findButtonByText(host, "Dry run")?.click();
    flush();
    cleanupAll();
    deferreds[2]?.resolve(
      jsonResponse(reconcileResult({ items: [reconcileItem({ itemKey: "AFTER-UNMOUNT" })] }))
    );
    await flushAsync();
    expect(warnSpy).not.toHaveBeenCalled();
    expect(errorSpy).not.toHaveBeenCalled();

    const host2 = mountSolid(() => (
      <VcsSyncHealthSection projectId="proj-a" providers={makeVcsProviders()} />
    ));
    await vi.waitFor(() => {
      expect(host2.textContent).toContain("No accepted webhook deliveries in the last 30 days.");
    });
    findButtonByText(host2, "Dry run")?.click();
    flush();
    cleanupAll();
    deferreds[3]?.reject(new Error("after-unmount-error"));
    await flushAsync();
    expect(warnSpy).not.toHaveBeenCalled();
    expect(errorSpy).not.toHaveBeenCalled();
  });

  it("preserves reconcileResult and reconcileError when clicking Refresh deliveries", async () => {
    let shouldFail = false;
    const { calls } = stubVcsSync({
      deliveries: [],
      reconcile: () =>
        shouldFail
          ? jsonResponse({ error: { code: "BAD_GATEWAY", message: "Upstream error" } }, 502)
          : jsonResponse(reconcileResult({ items: [reconcileItem({ itemKey: "KEEP-1" })] })),
    });
    const host = mountSolid(() => (
      <VcsSyncHealthSection projectId="proj-1" providers={makeVcsProviders()} />
    ));
    await vi.waitFor(() => {
      expect(host.textContent).toContain("No accepted webhook deliveries in the last 30 days.");
    });

    findButtonByText(host, "Dry run")?.click();
    flush();
    await vi.waitFor(() => {
      expect(host.textContent).toContain("KEEP-1");
    });

    const getsBeforeResultRefresh = calls.filter((call) =>
      call.url.includes("/vcs/webhook-deliveries?limit=20")
    ).length;
    findButtonByText(host, "Refresh deliveries")?.click();
    flush();
    await vi.waitFor(() => {
      expect(
        calls.filter((call) => call.url.includes("/vcs/webhook-deliveries?limit=20"))
      ).toHaveLength(getsBeforeResultRefresh + 1);
    });
    expect(host.textContent).toContain("KEEP-1");
    expect(host.querySelector('[role="status"]')?.textContent).toContain("Dry run.");

    shouldFail = true;
    findButtonByText(host, "Dry run")?.click();
    flush();
    await vi.waitFor(() => {
      expect(host.querySelector('[role="alert"]')?.textContent).toContain("Upstream error");
    });

    const getsBeforeErrorRefresh = calls.filter((call) =>
      call.url.includes("/vcs/webhook-deliveries?limit=20")
    ).length;
    findButtonByText(host, "Refresh deliveries")?.click();
    flush();
    await vi.waitFor(() => {
      expect(
        calls.filter((call) => call.url.includes("/vcs/webhook-deliveries?limit=20"))
      ).toHaveLength(getsBeforeErrorRefresh + 1);
    });
    expect(host.querySelector('[role="alert"]')?.textContent).toContain("Upstream error");
    expect(host.textContent).toContain("KEEP-1");
  });
});

describe("PROJZ-112 command endpoint payloads", () => {
  it("InboxView emits approve_spec and reset_quarantine commands", async () => {
    const specItem = makeWorkItem({
      id: "wi-spec-1",
      itemKey: "CORE-20",
      title: "Spec awaiting approval",
      status: "awaiting_spec_approval",
      specMarkdown: "## Plan\nShip it.",
      acceptanceCriteria: ["Passes checks"],
    });
    const quarantinedItem = makeWorkItem({
      id: "wi-q-1",
      itemKey: "CORE-21",
      title: "Quarantined item",
      status: "quarantined",
      budget: {
        maxAttempts: 3,
        maxFixRounds: 2,
        maxAgentTurns: 10,
        maxCostUsd: 5,
      },
      attemptsUsed: 3,
      fixRoundsUsed: 0,
      turnsUsed: 10,
      costUsdUsed: 1.5,
    });
    const inbox: ProjectInbox = {
      projectId: "proj-1",
      pendingGates: [],
      quarantinedItems: [quarantinedItem],
      awaitingSpecApprovalItems: [specItem],
      verdictsByWorkItemId: {},
    };
    const posted: Array<{ url: string; body: Record<string, unknown> }> = [];

    vi.stubGlobal(
      "fetch",
      vi.fn().mockImplementation((input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = (init?.method ?? "GET").toUpperCase();
        if (method === "POST" && url.endsWith("/commands")) {
          const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
          posted.push({ url, body });
          if (body.type === "approve_spec") {
            return Promise.resolve(
              jsonResponse({
                command: "approve_spec",
                workItemId: specItem.id,
                status: "ready",
                workItem: { ...specItem, status: "ready" },
                permalink: `http://localhost/tickets/${specItem.itemKey}`,
              })
            );
          }
          if (body.type === "reset_quarantine") {
            return Promise.resolve(
              jsonResponse({
                command: "reset_quarantine",
                workItemId: quarantinedItem.id,
                status: "ready",
                budget: { ...quarantinedItem.budget, maxAttempts: 4 },
              })
            );
          }
        }
        return Promise.resolve(jsonResponse(makeWorkItemDetail(specItem)));
      })
    );

    const onMutated = vi.fn();
    const host = mountSolid(() => (
      <InboxView
        inbox={inbox}
        refreshNonce={0}
        canApproveGates={true}
        canDecideSpecs={true}
        onSelectWorkItem={vi.fn()}
        onMutated={onMutated}
      />
    ));
    flush();

    const approveSpecBtn = await vi.waitFor(() => {
      const btn = findButtonByText(host, "Approve spec");
      expect(btn).toBeDefined();
      return btn as HTMLButtonElement;
    });
    approveSpecBtn.click();
    await vi.waitFor(() => {
      expect(onMutated).toHaveBeenCalledWith(`Approved spec for ${specItem.itemKey}`);
    });

    selectInboxOption(host, quarantinedItem.itemKey);
    const resetBtn = findButtonByText(host, "Reset Quarantine Budget");
    expect(resetBtn).toBeDefined();
    resetBtn?.click();
    await vi.waitFor(() => {
      expect(onMutated).toHaveBeenCalledWith(
        `Reset quarantine budget and requeued ${quarantinedItem.itemKey}`
      );
    });

    expect(posted).toEqual([
      { url: `/api/v1/work-items/${specItem.id}/commands`, body: { type: "approve_spec" } },
      {
        url: `/api/v1/work-items/${quarantinedItem.id}/commands`,
        body: { type: "reset_quarantine", budgetOverride: { maxAttempts: 5 } },
      },
    ]);
  });

  it("DagView emits add_dependency and remove_dependency commands", async () => {
    const dag: ProjectDag = {
      projectId: "proj-1",
      nodes: [
        {
          id: "wi-1",
          itemKey: "CORE-1",
          title: "Blocker item",
          status: "ready",
          priority: 1,
          type: "feature",
        },
        {
          id: "wi-2",
          itemKey: "CORE-2",
          title: "Blocked item",
          status: "blocked",
          priority: 1,
          type: "feature",
        },
        {
          id: "wi-3",
          itemKey: "CORE-3",
          title: "Third item",
          status: "ready",
          priority: 2,
          type: "feature",
        },
      ],
      edges: [{ blockerId: "wi-1", blockedId: "wi-2" }],
      metrics: {
        layers: { "wi-1": 0, "wi-2": 1, "wi-3": 0 },
        criticalPathIds: ["wi-1", "wi-2"],
        unlockImpact: { "wi-1": 1, "wi-2": 0, "wi-3": 0 },
      },
    };
    const posted: Array<{ url: string; body: Record<string, unknown> }> = [];

    vi.stubGlobal(
      "fetch",
      vi.fn().mockImplementation((input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        posted.push({ url, body });
        if (body.type === "add_dependency") {
          return Promise.resolve(
            jsonResponse({
              command: "add_dependency",
              workItemId: "wi-3",
              added: true,
              blockedStatus: "blocked",
            })
          );
        }
        return Promise.resolve(
          jsonResponse({
            command: "remove_dependency",
            workItemId: "wi-2",
            removed: true,
            unlocked: true,
            status: "ready",
          })
        );
      })
    );

    const onMutated = vi.fn();
    const host = mountSolid(() => (
      <DagView dag={dag} canWriteTasks={true} onSelectWorkItem={vi.fn()} onMutated={onMutated} />
    ));
    flush();

    const removeBtn = host.querySelector(
      'button[aria-label="Remove blocker CORE-1 from CORE-2"]'
    ) as HTMLButtonElement | null;
    expect(removeBtn).not.toBeNull();
    removeBtn?.click();
    await vi.waitFor(() => {
      expect(onMutated).toHaveBeenCalledWith("Removed dependency CORE-1 -> CORE-2");
    });

    const selectOption = async (labelText: string, optionText: string) => {
      const label = Array.from(host.querySelectorAll("label")).find(
        (el) => (el.textContent ?? "").trim() === labelText
      );
      const triggerId = label?.getAttribute("for");
      const trigger = triggerId ? document.getElementById(triggerId) : null;
      expect(trigger).not.toBeNull();
      const triggerEl = trigger as HTMLElement;
      triggerEl.click();
      flush();
      const option = await vi.waitFor(() => {
        const controlledId = triggerEl.getAttribute("aria-controls");
        const listbox = controlledId ? document.getElementById(controlledId) : null;
        const container =
          listbox ?? Array.from(document.body.querySelectorAll('[role="listbox"]')).at(-1) ?? null;
        expect(container).not.toBeNull();
        const found = Array.from((container as Element).querySelectorAll('[role="option"]')).find(
          (el) => (el.textContent ?? "").includes(optionText)
        );
        expect(found).toBeDefined();
        return found as HTMLElement;
      });
      option.click();
      flush();
      await vi.waitFor(() => {
        expect(triggerEl.textContent ?? "").toContain(optionText);
      });
    };

    await selectOption("Blocker (must finish first)", "CORE-1");
    await selectOption("Blocked Item", "CORE-3");
    const addBtn = findButtonByText(host, "Add Dependency");
    expect(addBtn).toBeDefined();
    addBtn?.click();
    await vi.waitFor(() => {
      expect(onMutated).toHaveBeenCalledWith("Added dependency CORE-1 -> CORE-3");
    });

    expect(posted).toEqual([
      {
        url: "/api/v1/work-items/wi-2/commands",
        body: { type: "remove_dependency", blockerId: "wi-1" },
      },
      {
        url: "/api/v1/work-items/wi-3/commands",
        body: { type: "add_dependency", blockerId: "wi-1" },
      },
    ]);
  });
});

describe("Merge PR UI components", () => {
  const basePr: NonNullable<WorkItemMergeEligibility["pr"]> = {
    id: "pr-1",
    repoId: "repo-1",
    provider: "github",
    owner: "acme",
    repo: "projectz",
    branchName: "feat/projz-118",
    defaultBranch: "main",
    prNumber: 42,
    prUrl: "https://github.com/acme/projectz/pull/42",
    headSha: "abcdef1234567890",
    ciStatus: "success",
    lastSyncedAt: "2026-01-01T00:00:00.000Z",
    autoMergeEnabled: false,
  };
  const baseEligibility: WorkItemMergeEligibility = {
    eligible: true,
    reasons: [],
    pr: basePr,
    vcsProvider: "github",
    vcsEnabled: true,
    defaultMergeMethod: "SQUASH",
  };

  it("renders TicketMergePrSection only when eligible and enforces approvals:decide note", () => {
    const onRequestMerge = vi.fn();
    const ineligibleHost = mountSolid(() => (
      <TicketMergePrSection
        eligibility={{ ...baseEligibility, eligible: false, reasons: ["ci_not_success"] }}
        canApproveGates={true}
        actionBusy={false}
        onRequestMerge={onRequestMerge}
      />
    ));
    flush();
    expect(ineligibleHost.textContent?.trim()).toBe("");

    const nullHost = mountSolid(() => (
      <TicketMergePrSection
        eligibility={null}
        canApproveGates={true}
        actionBusy={false}
        onRequestMerge={onRequestMerge}
      />
    ));
    flush();
    expect(nullHost.textContent?.trim()).toBe("");

    const eligibleHost = mountSolid(() => (
      <TicketMergePrSection
        eligibility={baseEligibility}
        canApproveGates={true}
        actionBusy={false}
        variant="card"
        onRequestMerge={onRequestMerge}
      />
    ));
    flush();
    expect(eligibleHost.textContent).toContain("Ready to Merge");
    expect(eligibleHost.textContent).toContain("PR #42");
    expect(eligibleHost.textContent).toContain("acme/projectz");
    expect(eligibleHost.textContent).toContain("feat/projz-118 → main");
    expect(eligibleHost.textContent).toContain("abcdef12");
    expect(eligibleHost.textContent).toContain("SQUASH");
    const link = eligibleHost.querySelector("a");
    expect(link?.getAttribute("href")).toBe("https://github.com/acme/projectz/pull/42");
    const mergeBtn = eligibleHost.querySelector(
      'button[data-action="merge-pr"]'
    ) as HTMLButtonElement | null;
    expect(mergeBtn).not.toBeNull();
    mergeBtn?.click();
    expect(onRequestMerge).toHaveBeenCalledTimes(1);

    const readOnlyHost = mountSolid(() => (
      <TicketMergePrSection
        eligibility={{
          ...baseEligibility,
          pr: {
            ...basePr,
            prUrl: "javascript:alert(1)",
          },
        }}
        canApproveGates={false}
        actionBusy={false}
        variant="inline"
        onRequestMerge={onRequestMerge}
      />
    ));
    flush();
    expect(readOnlyHost.querySelector('a[href^="javascript:"]')).toBeNull();
    expect(readOnlyHost.querySelector('button[data-action="merge-pr"]')).toBeNull();
    const scopeNote = readOnlyHost.querySelector('[data-scope-note="approvals:decide"]');
    expect(scopeNote?.getAttribute("role")).toBe("status");
    expect(scopeNote?.textContent).toContain("approvals:decide");
  });

  it("renders MergePrConfirmDialog details, confirms when idle, and disables actions while pending", () => {
    const onConfirm = vi.fn();
    const onOpenChange = vi.fn();
    const gitlabEligibility: WorkItemMergeEligibility = {
      ...baseEligibility,
      vcsProvider: "gitlab",
      defaultMergeMethod: "REBASE",
      pr: {
        ...basePr,
        provider: "gitlab",
        prNumber: 7,
        prUrl: "https://gitlab.com/acme/projectz/-/merge_requests/7",
      },
    };

    const [pending, setPending] = createSignal(false);
    mountSolid(() => (
      <MergePrConfirmDialog
        open={true}
        itemKey="CORE-118"
        eligibility={gitlabEligibility}
        pending={pending()}
        onOpenChange={onOpenChange}
        onConfirm={onConfirm}
      />
    ));
    flush();

    expect(document.body.textContent).toContain("MR !7");
    expect(document.body.textContent).toContain("acme/projectz");
    expect(document.body.textContent).toContain("feat/projz-118 → main");
    expect(document.body.textContent).toContain("abcdef12");
    expect(document.body.textContent).toContain("REBASE");

    const confirmBtn = findButtonByText(document.body, "Confirm Merge");
    expect(confirmBtn).toBeDefined();
    expect(confirmBtn?.disabled).toBe(false);
    confirmBtn?.click();
    expect(onConfirm).toHaveBeenCalledTimes(1);

    setPending(true);
    flush();
    const mergingBtn = findButtonByText(document.body, "Merging…");
    const cancelBtn = findButtonByText(document.body, "Cancel");
    expect(mergingBtn?.disabled).toBe(true);
    expect(cancelBtn?.disabled).toBe(true);
    mergingBtn?.click();
    expect(onConfirm).toHaveBeenCalledTimes(1);
    cancelBtn?.click();
    expect(onOpenChange).not.toHaveBeenCalled();
  });

  it("renders inline Merge PR action only on the matching eligible PR row in TicketPullRequestsAndReviews", () => {
    const pullRequests: WorkItemDetail["pullRequests"] = [
      {
        id: "pr-1",
        workItemId: "wi-1",
        repoId: "repo-1",
        prNumber: 42,
        prUrl: "https://github.com/acme/projectz/pull/42",
        branchName: "feat/projz-118",
        headSha: "abcdef1234567890",
        prState: "open",
        ciStatus: "success",
        verificationR2Key: null,
        lastSyncedAt: "2026-01-01T00:00:00.000Z",
      },
      {
        id: "pr-2",
        workItemId: "wi-1",
        repoId: "repo-1",
        prNumber: 42,
        prUrl: "https://github.com/acme/projectz/pull/42",
        branchName: "feat/projz-118",
        headSha: "0000000011111111",
        prState: "closed",
        ciStatus: "failure",
        verificationR2Key: null,
        lastSyncedAt: "2025-12-31T00:00:00.000Z",
      },
    ];
    const onRequestMerge = vi.fn();

    const eligibleHost = mountSolid(() => (
      <TicketPullRequestsAndReviews
        pullRequests={pullRequests}
        targetRepo={null}
        reviewVerdicts={[]}
        reviewFindings={[]}
        lastReviewedSha={null}
        findingsByVerdictId={new Map()}
        ungroupedFindings={[]}
        mergeEligibility={baseEligibility}
        canApproveGates={true}
        actionBusy={false}
        onRequestMerge={onRequestMerge}
      />
    ));
    flush();

    const inlineBtns = eligibleHost.querySelectorAll('button[data-action="merge-pr-inline"]');
    expect(inlineBtns).toHaveLength(1);
    (inlineBtns[0] as HTMLButtonElement).click();
    expect(onRequestMerge).toHaveBeenCalledTimes(1);

    const readOnlyHost = mountSolid(() => (
      <TicketPullRequestsAndReviews
        pullRequests={pullRequests}
        targetRepo={null}
        reviewVerdicts={[]}
        reviewFindings={[]}
        lastReviewedSha={null}
        findingsByVerdictId={new Map()}
        ungroupedFindings={[]}
        mergeEligibility={baseEligibility}
        canApproveGates={false}
        actionBusy={false}
        onRequestMerge={onRequestMerge}
      />
    ));
    flush();

    expect(readOnlyHost.querySelectorAll('button[data-action="merge-pr-inline"]')).toHaveLength(0);
    expect(readOnlyHost.querySelectorAll('[data-scope-note="approvals:decide"]')).toHaveLength(1);

    const ineligibleHost = mountSolid(() => (
      <TicketPullRequestsAndReviews
        pullRequests={pullRequests}
        targetRepo={null}
        reviewVerdicts={[]}
        reviewFindings={[]}
        lastReviewedSha={null}
        findingsByVerdictId={new Map()}
        ungroupedFindings={[]}
        mergeEligibility={{ ...baseEligibility, eligible: false, reasons: ["blocking_review"] }}
        canApproveGates={true}
        actionBusy={false}
        onRequestMerge={onRequestMerge}
      />
    ));
    flush();

    expect(ineligibleHost.querySelectorAll('button[data-action="merge-pr-inline"]')).toHaveLength(
      0
    );
    expect(ineligibleHost.querySelectorAll('[data-scope-note="approvals:decide"]')).toHaveLength(0);
  });
});

describe("PROJZ-119 work item ordering", () => {
  it("BoardView supports Kanban Order by selector, persists to storage, overrides terminal tone rank, and shows desktop timestamps", async () => {
    window.localStorage.removeItem(BOARD_ORDER_STORAGE_KEY);
    const project = makeProject();
    const items: WorkItemRecord[] = [
      makeWorkItem({
        id: "wi-done-p0",
        itemKey: "CORE-1",
        status: "done",
        priority: 0,
        updatedAt: "2026-02-02T10:00:00.000Z",
      }),
      makeWorkItem({
        id: "wi-quar-p3",
        itemKey: "CORE-2",
        status: "quarantined",
        priority: 3,
        updatedAt: "2026-02-01T10:00:00.000Z",
      }),
      makeWorkItem({
        id: "wi-cancel-p2",
        itemKey: "CORE-3",
        status: "canceled",
        priority: 2,
        updatedAt: "2026-02-05T10:00:00.000Z",
      }),
    ];
    const board: ProjectBoard = {
      project,
      countsByStatus: makeCountsByStatus({ done: 1, quarantined: 1, canceled: 1 }),
      items,
      verdictsByWorkItemId: {},
      usageByWorkItemId: {},
    };

    const selectBoardOrder = async (host: HTMLElement, optionLabel: string) => {
      const trigger = host.querySelector('[aria-label="Order by"]') as HTMLElement | null;
      expect(trigger).not.toBeNull();
      trigger?.click();
      flush();
      const option = await vi.waitFor(() => {
        const found = Array.from(document.body.querySelectorAll('[role="option"]')).find((el) =>
          (el.textContent ?? "").includes(optionLabel)
        );
        expect(found).toBeDefined();
        return found as HTMLElement;
      });
      option.click();
      flush();
    };

    const terminalKeys = (host: HTMLElement) =>
      Array.from(host.querySelectorAll('[data-column-id="terminal"] li[data-item-key]')).map((el) =>
        el.getAttribute("data-item-key")
      );

    const boardHost = mountSolid(() => (
      <BoardView
        board={board}
        viewMode="board"
        onViewModeChange={vi.fn()}
        canWriteTasks={true}
        onSelectWorkItem={vi.fn()}
        onOpenNewItem={vi.fn()}
        onMutated={vi.fn()}
      />
    ));

    // Default priority-asc keeps terminal tone rank (quarantined before done before canceled)
    expect(terminalKeys(boardHost)).toEqual(["CORE-2", "CORE-1", "CORE-3"]);
    expect(boardHost.querySelectorAll('[data-card-updated="true"]')).toHaveLength(0);

    await selectBoardOrder(boardHost, "Priority (P4 → P0)");
    expect(terminalKeys(boardHost)).toEqual(["CORE-2", "CORE-3", "CORE-1"]);
    expect(window.localStorage.getItem(BOARD_ORDER_STORAGE_KEY)).toBe("priority-desc");
    expect(boardHost.querySelectorAll('[data-card-updated="true"]')).toHaveLength(0);

    await selectBoardOrder(boardHost, "Updated (Newest)");
    expect(terminalKeys(boardHost)).toEqual(["CORE-3", "CORE-1", "CORE-2"]);
    expect(window.localStorage.getItem(BOARD_ORDER_STORAGE_KEY)).toBe("updatedAt-desc");
    const updatedBadges = Array.from(boardHost.querySelectorAll('[data-card-updated="true"]'));
    expect(updatedBadges).toHaveLength(3);
    expect(updatedBadges[0]?.textContent).toContain(formatTimestamp("2026-02-05T10:00:00.000Z"));
    expect(updatedBadges[0]?.classList.contains("hidden")).toBe(true);
    expect(updatedBadges[0]?.classList.contains("sm:block")).toBe(true);

    // Hidden in list mode
    cleanupAll();
    const listHost = mountSolid(() => (
      <BoardView
        board={board}
        viewMode="list"
        onViewModeChange={vi.fn()}
        canWriteTasks={true}
        onSelectWorkItem={vi.fn()}
        onOpenNewItem={vi.fn()}
        onMutated={vi.fn()}
      />
    ));
    expect(listHost.querySelector('[aria-label="Order by"]')).toBeNull();
    window.localStorage.removeItem(BOARD_ORDER_STORAGE_KEY);
  });

  it("BoardView List view includes sortable Updated column defaulting to newest first", async () => {
    const project = makeProject();
    const items: WorkItemRecord[] = [
      makeWorkItem({
        id: "wi-old",
        itemKey: "CORE-1",
        status: "ready",
        updatedAt: "2026-02-01T10:00:00.000Z",
      }),
      makeWorkItem({
        id: "wi-new",
        itemKey: "CORE-2",
        status: "ready",
        updatedAt: "2026-02-05T10:00:00.000Z",
      }),
      makeWorkItem({
        id: "wi-mid",
        itemKey: "CORE-3",
        status: "ready",
        updatedAt: "2026-02-03T10:00:00.000Z",
      }),
    ];
    const board: ProjectBoard = {
      project,
      countsByStatus: makeCountsByStatus({ ready: 3 }),
      items,
      verdictsByWorkItemId: {},
      usageByWorkItemId: {},
    };

    const listHost = mountSolid(() => (
      <BoardView
        board={board}
        viewMode="list"
        onViewModeChange={vi.fn()}
        canWriteTasks={true}
        onSelectWorkItem={vi.fn()}
        onOpenNewItem={vi.fn()}
        onMutated={vi.fn()}
      />
    ));

    const rowKeys = () =>
      Array.from(listHost.querySelectorAll('tbody tr th[scope="row"]')).map((el) =>
        (el.textContent ?? "").trim()
      );

    const thead = listHost.querySelector("thead");
    expect(thead).not.toBeNull();
    const updatedHeaderBtn = thead ? findButtonByText(thead, "Updated") : undefined;
    expect(updatedHeaderBtn).toBeDefined();
    updatedHeaderBtn?.click();
    flush();

    expect(updatedHeaderBtn?.closest("th")?.getAttribute("aria-sort")).toBe("descending");
    expect(rowKeys()).toEqual(["CORE-2", "CORE-3", "CORE-1"]);
    expect(listHost.querySelector('tbody tr td[data-label="Updated"]')?.textContent).toBe(
      formatTimestamp("2026-02-05T10:00:00.000Z")
    );

    updatedHeaderBtn?.click();
    flush();
    expect(updatedHeaderBtn?.closest("th")?.getAttribute("aria-sort")).toBe("ascending");
    expect(rowKeys()).toEqual(["CORE-1", "CORE-3", "CORE-2"]);

    // Mobile sort select includes Updated and defaults to desc when switched from another column
    const priorityHeaderBtn = thead ? findButtonByText(thead, "Priority") : undefined;
    priorityHeaderBtn?.click();
    flush();
    const mobileSort = listHost.querySelector('[aria-label="Sort work items by"]') as HTMLElement;
    mobileSort.click();
    flush();
    const updatedOption = await vi.waitFor(() => {
      const found = Array.from(document.body.querySelectorAll('[role="option"]')).find((el) =>
        (el.textContent ?? "").includes("Updated")
      );
      expect(found).toBeDefined();
      return found as HTMLElement;
    });
    updatedOption.click();
    flush();
    expect(rowKeys()).toEqual(["CORE-2", "CORE-3", "CORE-1"]);
  });

  it("InboxView supports Order by selector across all 5 modes, persists selection, renders P0 and timestamps, and preserves selected item", async () => {
    window.localStorage.removeItem(INBOX_ORDER_STORAGE_KEY);
    const project = makeProject();
    const inbox: ProjectInbox = {
      projectId: project.id,
      pendingGates: [
        {
          id: "g-1",
          workItemId: "wi-p4",
          itemKey: "CORE-1",
          workItemTitle: "Low priority newest",
          workItemPriority: 4,
          workItemUpdatedAt: "2026-02-05T12:00:00.000Z",
          gateType: "trust_boundary",
          status: "pending",
          reason: "Gate 1",
          requestedBy: "builder-1",
          decidedBy: null,
          decisionNote: null,
          createdAt: "2026-02-01T12:00:00.000Z",
          decidedAt: null,
        },
        {
          id: "g-2",
          workItemId: "wi-p0",
          itemKey: "CORE-2",
          workItemTitle: "Critical priority mid",
          workItemPriority: 0,
          workItemUpdatedAt: "2026-02-03T12:00:00.000Z",
          gateType: "production_action",
          status: "pending",
          reason: "Gate 2",
          requestedBy: "builder-1",
          decidedBy: null,
          decisionNote: null,
          createdAt: "2026-02-02T12:00:00.000Z",
          decidedAt: null,
        },
      ],
      awaitingSpecApprovalItems: [
        makeWorkItem({
          id: "wi-spec",
          itemKey: "CORE-3",
          title: "Spec oldest",
          status: "awaiting_spec_approval",
          priority: 2,
          updatedAt: "2026-02-01T12:00:00.000Z",
        }),
      ],
      quarantinedItems: [],
      verdictsByWorkItemId: {},
    };

    const fetchSpy = vi.fn(() => Promise.reject(new Error("Unexpected fetch")));
    vi.stubGlobal("fetch", fetchSpy);

    const host = mountSolid(() => (
      <InboxView
        inbox={inbox}
        refreshNonce={-1}
        onSelectWorkItem={vi.fn()}
        onMutated={vi.fn()}
      />
    ));

    const selectInboxOrder = async (label: string) => {
      const trigger = host.querySelector('[aria-label="Order by"]') as HTMLElement | null;
      expect(trigger).not.toBeNull();
      trigger?.click();
      flush();
      const option = await vi.waitFor(() => {
        const found = Array.from(document.body.querySelectorAll('[role="option"]')).find((el) =>
          (el.textContent ?? "").includes(label)
        );
        expect(found).toBeDefined();
        return found as HTMLElement;
      });
      option.click();
      flush();
    };

    const optionTexts = () => inboxOptions(host).map((el) => el.textContent ?? "");

    // Default order preserves insertion order and renders P0 badge + timestamp
    expect(optionTexts().map((text) => text.match(/CORE-\d+/)?.[0])).toEqual([
      "CORE-1",
      "CORE-2",
      "CORE-3",
    ]);
    expect(inboxOptions(host)[1]?.querySelector('[data-priority="0"]')).not.toBeNull();
    expect(inboxOptions(host)[1]?.querySelector('[data-inbox-updated="true"]')?.textContent).toContain(
      formatTimestamp("2026-02-03T12:00:00.000Z")
    );

    // Explicitly select CORE-2 and verify reordering preserves it as selected
    inboxOptions(host)[1]?.click();
    flush();
    expect(inboxOptions(host)[1]?.getAttribute("aria-selected")).toBe("true");

    await selectInboxOrder("Priority (P0 → P4)");
    expect(optionTexts().map((text) => text.match(/CORE-\d+/)?.[0])).toEqual([
      "CORE-2",
      "CORE-3",
      "CORE-1",
    ]);
    expect(window.localStorage.getItem(INBOX_ORDER_STORAGE_KEY)).toBe("priority-asc");
    expect(inboxOptions(host)[0]?.getAttribute("aria-selected")).toBe("true");
    expect(inboxOptions(host)[0]?.textContent).toContain("CORE-2");

    await selectInboxOrder("Priority (P4 → P0)");
    expect(optionTexts().map((text) => text.match(/CORE-\d+/)?.[0])).toEqual([
      "CORE-1",
      "CORE-3",
      "CORE-2",
    ]);

    await selectInboxOrder("Updated (Newest)");
    expect(optionTexts().map((text) => text.match(/CORE-\d+/)?.[0])).toEqual([
      "CORE-1",
      "CORE-2",
      "CORE-3",
    ]);

    await selectInboxOrder("Updated (Oldest)");
    expect(optionTexts().map((text) => text.match(/CORE-\d+/)?.[0])).toEqual([
      "CORE-3",
      "CORE-2",
      "CORE-1",
    ]);
    expect(window.localStorage.getItem(INBOX_ORDER_STORAGE_KEY)).toBe("updatedAt-asc");
    expect(inboxOptions(host)[1]?.getAttribute("aria-selected")).toBe("true");
    expect(inboxOptions(host)[1]?.textContent).toContain("CORE-2");
    expect(fetchSpy).not.toHaveBeenCalled();

    window.localStorage.removeItem(INBOX_ORDER_STORAGE_KEY);
  });

  it("InboxView preserves default first-row selection when Order by changes before clicking a row", async () => {
    window.localStorage.removeItem(INBOX_ORDER_STORAGE_KEY);
    try {
      const project = makeProject();
      const inbox: ProjectInbox = {
        projectId: project.id,
        pendingGates: [
          {
            id: "g-1",
            workItemId: "wi-p4",
            itemKey: "CORE-1",
            workItemTitle: "Low priority newest",
            workItemPriority: 4,
            workItemUpdatedAt: "2026-02-05T12:00:00.000Z",
            gateType: "trust_boundary",
            status: "pending",
            reason: "Gate 1",
            requestedBy: "builder-1",
            decidedBy: null,
            decisionNote: null,
            createdAt: "2026-02-01T12:00:00.000Z",
            decidedAt: null,
          },
          {
            id: "g-2",
            workItemId: "wi-p0",
            itemKey: "CORE-2",
            workItemTitle: "Critical priority mid",
            workItemPriority: 0,
            workItemUpdatedAt: "2026-02-03T12:00:00.000Z",
            gateType: "production_action",
            status: "pending",
            reason: "Gate 2",
            requestedBy: "builder-1",
            decidedBy: null,
            decisionNote: null,
            createdAt: "2026-02-02T12:00:00.000Z",
            decidedAt: null,
          },
        ],
        awaitingSpecApprovalItems: [],
        quarantinedItems: [],
        verdictsByWorkItemId: {},
      };

      const host = mountSolid(() => (
        <InboxView
          inbox={inbox}
          refreshNonce={-1}
          onSelectWorkItem={vi.fn()}
          onMutated={vi.fn()}
        />
      ));

      const readingPane = () => host.querySelector('[data-inbox-pane="reading"]');

      expect(inboxOptions(host)[0]?.textContent).toContain("CORE-1");
      expect(inboxOptions(host)[0]?.getAttribute("aria-selected")).toBe("true");
      expect(readingPane()?.textContent).toContain("CORE-1");

      const trigger = host.querySelector('[aria-label="Order by"]') as HTMLElement | null;
      expect(trigger).not.toBeNull();
      trigger?.click();
      flush();
      const option = await vi.waitFor(() => {
        const found = Array.from(document.body.querySelectorAll('[role="option"]')).find((el) =>
          (el.textContent ?? "").includes("Priority (P0 → P4)")
        );
        expect(found).toBeDefined();
        return found as HTMLElement;
      });
      option.click();
      flush();

      expect(inboxOptions(host)[0]?.textContent).toContain("CORE-2");
      expect(inboxOptions(host)[1]?.textContent).toContain("CORE-1");
      expect(inboxOptions(host)[1]?.getAttribute("aria-selected")).toBe("true");
      expect(readingPane()?.textContent).toContain("CORE-1");
    } finally {
      window.localStorage.removeItem(INBOX_ORDER_STORAGE_KEY);
    }
  });
});

describe("PROJZ-128 selected-item inbox loading", () => {
  it("InboxView loads detail and verification packet only for the selected item with 30 queued items", async () => {
    const project = makeProject();
    const pendingGates: ProjectInbox["pendingGates"] = Array.from({ length: 30 }, (_, i) => ({
      id: `gate-${i + 1}`,
      workItemId: `wi-${i + 1}`,
      itemKey: `CORE-${i + 1}`,
      workItemTitle: `Queued item ${i + 1}`,
      workItemPriority: i % 5,
      workItemUpdatedAt: `2026-02-${String((i % 28) + 1).padStart(2, "0")}T12:00:00.000Z`,
      gateType: "trust_boundary",
      status: "pending",
      reason: `Reason ${i + 1}`,
      requestedBy: "builder-1",
      decidedBy: null,
      decisionNote: null,
      decidedAt: null,
      createdAt: `2026-02-${String((i % 28) + 1).padStart(2, "0")}T10:00:00.000Z`,
    }));

    const detailRequests: string[] = [];
    const packetRequests: string[] = [];

    vi.stubGlobal(
      "fetch",
      vi.fn().mockImplementation((input: string | URL) => {
        const url = String(input);
        if (url.includes("/api/v1/work-items/")) {
          detailRequests.push(url);
          const id = url.split("/api/v1/work-items/")[1] ?? "";
          const num = Number(id.replace("wi-", ""));
          const item = makeWorkItem({
            id,
            itemKey: `CORE-${num}`,
            title: `Queued item ${num}`,
            status: "awaiting_human_approval",
            priority: (num - 1) % 5,
          });
          const detail = makeWorkItemDetail(item, project);
          detail.pullRequests = [
            {
              id: `pr-${num}`,
              workItemId: id,
              repoId: "repo-1",
              prNumber: num,
              prUrl: `https://example.com/org/repo/pull/${num}`,
              branchName: `feat/item-${num}`,
              headSha: "1234567890abcdef",
              prState: "open",
              ciStatus: "success",
              verificationR2Key: `verification-${num}`,
              lastSyncedAt: "2026-02-01T00:00:00.000Z",
            },
          ];
          return Promise.resolve(
            new Response(JSON.stringify(detail), {
              status: 200,
              headers: { "Content-Type": "application/json" },
            })
          );
        }
        if (url.includes("/api/v1/artifacts/")) {
          packetRequests.push(url);
          const key = url.split("/api/v1/artifacts/")[1] ?? "";
          const num = Number(key.replace("verification-", ""));
          return Promise.resolve(
            new Response(
              JSON.stringify({
                workItemId: `wi-${num}`,
                itemKey: `CORE-${num}`,
                actorId: "builder-1",
                fencingToken: 1,
                summary: `Packet summary for ${key}`,
                diffSummary: "1 file changed",
                filesChanged: ["src/auth.ts"],
                testsRun: [{ command: "npm test", passed: true, exitCode: 0 }],
                createdAt: "2026-02-01T00:00:00.000Z",
              }),
              { status: 200, headers: { "Content-Type": "application/json" } }
            )
          );
        }
        return Promise.reject(new Error(`Unexpected fetch URL: ${url}`));
      })
    );

    const inbox: ProjectInbox = {
      projectId: project.id,
      trustBoundaryGlobs: [],
      pendingGates,
      awaitingSpecApprovalItems: [],
      quarantinedItems: [],
      verdictsByWorkItemId: {},
    };

    const host = mountSolid(() => (
      <InboxView inbox={inbox} refreshNonce={0} onSelectWorkItem={vi.fn()} onMutated={vi.fn()} />
    ));

    await vi.waitFor(() => {
      expect(host.textContent).toContain("Packet summary for verification-1");
    });

    expect(detailRequests).toEqual(["/api/v1/work-items/wi-1"]);
    expect(packetRequests).toEqual(["/api/v1/artifacts/verification-1"]);
  });

  it("keeps existing details visible during live refresh of the same item and updates when settled", async () => {
    const project = makeProject();
    const item = makeWorkItem({
      id: "wi-1",
      itemKey: "CORE-1",
      title: "Refreshable item",
      status: "awaiting_human_approval",
    });
    const detail1 = makeWorkItemDetail(item, project);
    detail1.pullRequests = [
      {
        id: "pr-1",
        workItemId: "wi-1",
        repoId: "repo-1",
        prNumber: 1,
        prUrl: "https://example.com/org/repo/pull/1",
        branchName: "feat/initial-branch",
        headSha: "1111111122222222",
        prState: "open",
        ciStatus: "success",
        verificationR2Key: null,
        lastSyncedAt: "2026-02-01T00:00:00.000Z",
      },
    ];
    const detail2 = makeWorkItemDetail(item, project);
    detail2.pullRequests = [
      {
        id: "pr-1",
        workItemId: "wi-1",
        repoId: "repo-1",
        prNumber: 1,
        prUrl: "https://example.com/org/repo/pull/1",
        branchName: "feat/refreshed-branch",
        headSha: "3333333344444444",
        prState: "open",
        ciStatus: "success",
        verificationR2Key: null,
        lastSyncedAt: "2026-02-02T00:00:00.000Z",
      },
    ];

    let resolveSecond!: (response: Response) => void;
    let callCount = 0;
    const requestedUrls: string[] = [];

    vi.stubGlobal(
      "fetch",
      vi.fn().mockImplementation((input: string | URL) => {
        const url = String(input);
        requestedUrls.push(url);
        callCount += 1;
        if (callCount === 1) {
          return Promise.resolve(
            new Response(JSON.stringify(detail1), {
              status: 200,
              headers: { "Content-Type": "application/json" },
            })
          );
        }
        return new Promise<Response>((resolve) => {
          resolveSecond = resolve;
        });
      })
    );

    const inbox: ProjectInbox = {
      projectId: project.id,
      trustBoundaryGlobs: [],
      pendingGates: [
        {
          id: "gate-1",
          workItemId: "wi-1",
          itemKey: "CORE-1",
          workItemTitle: "Refreshable item",
          workItemPriority: 1,
          workItemUpdatedAt: "2026-02-01T00:00:00.000Z",
          gateType: "trust_boundary",
          status: "pending",
          reason: "Touches auth",
          requestedBy: "builder-1",
          decidedBy: null,
          decisionNote: null,
          decidedAt: null,
          createdAt: "2026-02-01T00:00:00.000Z",
        },
        {
          id: "gate-2",
          workItemId: "wi-2",
          itemKey: "CORE-2",
          workItemTitle: "Other queued item",
          workItemPriority: 2,
          workItemUpdatedAt: "2026-02-01T00:00:00.000Z",
          gateType: "trust_boundary",
          status: "pending",
          reason: "Touches db",
          requestedBy: "builder-1",
          decidedBy: null,
          decisionNote: null,
          decidedAt: null,
          createdAt: "2026-02-01T00:00:00.000Z",
        },
      ],
      awaitingSpecApprovalItems: [],
      quarantinedItems: [],
      verdictsByWorkItemId: {},
    };

    const [nonce, setNonce] = createSignal(0);
    const host = mountSolid(() => (
      <InboxView
        inbox={inbox}
        refreshNonce={nonce()}
        onSelectWorkItem={vi.fn()}
        onMutated={vi.fn()}
      />
    ));

    const readingPane = () => host.querySelector('[data-inbox-pane="reading"]') as HTMLElement;

    await vi.waitFor(() => {
      expect(readingPane().textContent).toContain("feat/initial-branch");
      expect(readingPane().textContent).toContain("No R2 verification packet attached to this gate.");
    });
    expect(requestedUrls).toEqual(["/api/v1/work-items/wi-1"]);

    setNonce(1);
    flush();

    await vi.waitFor(() => {
      expect(callCount).toBe(2);
    });
    // Details and no-packet copy stay visible (no blanking or flicker) while refresh is pending.
    expect(readingPane().getAttribute("aria-busy")).toBe("true");
    expect(readingPane().querySelector('[data-inbox-loading="true"]')).toBeNull();
    expect(readingPane().textContent).toContain("feat/initial-branch");
    expect(readingPane().textContent).toContain("No R2 verification packet attached to this gate.");

    resolveSecond(
      new Response(JSON.stringify(detail2), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      })
    );

    await vi.waitFor(() => {
      expect(readingPane().textContent).toContain("feat/refreshed-branch");
    });
    expect(readingPane().getAttribute("aria-busy")).toBeNull();
    expect(requestedUrls).toEqual(["/api/v1/work-items/wi-1", "/api/v1/work-items/wi-1"]);
  });

  it("aborts previous in-flight detail and packet requests when switching rows and ignores late responses", async () => {
    const project = makeProject();
    const item1 = makeWorkItem({
      id: "wi-1",
      itemKey: "CORE-1",
      title: "First item",
      status: "awaiting_human_approval",
    });
    const item2 = makeWorkItem({
      id: "wi-2",
      itemKey: "CORE-2",
      title: "Second item",
      status: "awaiting_human_approval",
    });
    const item3 = makeWorkItem({
      id: "wi-3",
      itemKey: "CORE-3",
      title: "Third item",
      status: "awaiting_human_approval",
    });
    const detail1 = makeWorkItemDetail(item1, project);
    detail1.pullRequests = [
      {
        id: "pr-1",
        workItemId: "wi-1",
        repoId: "repo-1",
        prNumber: 1,
        prUrl: "https://example.com/org/repo/pull/1",
        branchName: "feat/stale-item-1",
        headSha: "1111111122222222",
        prState: "open",
        ciStatus: "success",
        verificationR2Key: null,
        lastSyncedAt: "2026-02-01T00:00:00.000Z",
      },
    ];
    const detail2 = makeWorkItemDetail(item2, project);
    detail2.pullRequests = [
      {
        id: "pr-2",
        workItemId: "wi-2",
        repoId: "repo-1",
        prNumber: 2,
        prUrl: "https://example.com/org/repo/pull/2",
        branchName: "feat/item-2-branch",
        headSha: "2222222233333333",
        prState: "open",
        ciStatus: "success",
        verificationR2Key: "verification-2",
        lastSyncedAt: "2026-02-01T00:00:00.000Z",
      },
    ];
    const detail3 = makeWorkItemDetail(item3, project);
    detail3.pullRequests = [
      {
        id: "pr-3",
        workItemId: "wi-3",
        repoId: "repo-1",
        prNumber: 3,
        prUrl: "https://example.com/org/repo/pull/3",
        branchName: "feat/item-3-branch",
        headSha: "3333333344444444",
        prState: "open",
        ciStatus: "success",
        verificationR2Key: null,
        lastSyncedAt: "2026-02-01T00:00:00.000Z",
      },
    ];

    let resolveItem1!: (response: Response) => void;
    let item1Signal: AbortSignal | undefined;
    let item2PacketSignal: AbortSignal | undefined;
    let resolveItem2Packet!: (response: Response) => void;

    vi.stubGlobal(
      "fetch",
      vi.fn().mockImplementation((input: string | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.endsWith("/api/v1/work-items/wi-1")) {
          item1Signal = init?.signal ?? undefined;
          // Intentionally ignore AbortSignal to prove late responses are dropped.
          return new Promise<Response>((resolve) => {
            resolveItem1 = resolve;
          });
        }
        if (url.endsWith("/api/v1/work-items/wi-2")) {
          return Promise.resolve(
            new Response(JSON.stringify(detail2), {
              status: 200,
              headers: { "Content-Type": "application/json" },
            })
          );
        }
        if (url.endsWith("/api/v1/artifacts/verification-2")) {
          item2PacketSignal = init?.signal ?? undefined;
          return new Promise<Response>((resolve) => {
            resolveItem2Packet = resolve;
          });
        }
        if (url.endsWith("/api/v1/work-items/wi-3")) {
          return Promise.resolve(
            new Response(JSON.stringify(detail3), {
              status: 200,
              headers: { "Content-Type": "application/json" },
            })
          );
        }
        return Promise.reject(new Error(`Unexpected fetch URL: ${url}`));
      })
    );

    const inbox: ProjectInbox = {
      projectId: project.id,
      trustBoundaryGlobs: [],
      pendingGates: [item1, item2, item3].map((item, i) => ({
        id: `gate-${i + 1}`,
        workItemId: item.id,
        itemKey: item.itemKey,
        workItemTitle: item.title,
        workItemPriority: i,
        workItemUpdatedAt: "2026-02-01T00:00:00.000Z",
        gateType: "trust_boundary",
        status: "pending",
        reason: `Reason ${i + 1}`,
        requestedBy: "builder-1",
        decidedBy: null,
        decisionNote: null,
        decidedAt: null,
        createdAt: "2026-02-01T00:00:00.000Z",
      })),
      awaitingSpecApprovalItems: [],
      quarantinedItems: [],
      verdictsByWorkItemId: {},
    };

    const host = mountSolid(() => (
      <InboxView inbox={inbox} refreshNonce={0} onSelectWorkItem={vi.fn()} onMutated={vi.fn()} />
    ));

    const readingPane = () => host.querySelector('[data-inbox-pane="reading"]') as HTMLElement;

    await vi.waitFor(() => {
      expect(item1Signal).toBeDefined();
    });
    expect(readingPane().getAttribute("aria-busy")).toBe("true");
    expect(readingPane().querySelector('[data-inbox-loading="true"]')).not.toBeNull();
    expect(readingPane().textContent).not.toContain(
      "No R2 verification packet attached to this gate."
    );

    // Switch to CORE-2 while CORE-1 detail request is still in flight.
    selectInboxOption(host, "CORE-2");
    await vi.waitFor(() => {
      expect(item2PacketSignal).toBeDefined();
    });
    expect(item1Signal?.aborted).toBe(true);

    // Late response for CORE-1 must never appear under CORE-2.
    resolveItem1(
      new Response(JSON.stringify(detail1), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      })
    );
    await Promise.resolve();
    await Promise.resolve();
    expect(readingPane().textContent).not.toContain("feat/stale-item-1");

    // Switch to CORE-3 while CORE-2 packet request is still in flight.
    selectInboxOption(host, "CORE-3");
    await vi.waitFor(() => {
      expect(readingPane().textContent).toContain("feat/item-3-branch");
    });
    expect(item2PacketSignal?.aborted).toBe(true);
    expect(readingPane().querySelector('[role="alert"]')).toBeNull();

    // Late packet response for CORE-2 must never overwrite CORE-3.
    resolveItem2Packet(
      new Response(
        JSON.stringify({
          workItemId: "wi-2",
          itemKey: "CORE-2",
          actorId: "builder-1",
          fencingToken: 1,
          summary: "Stale packet from CORE-2",
          diffSummary: "1 file changed",
          filesChanged: ["src/a.ts"],
          testsRun: [{ command: "npm test", passed: true, exitCode: 0 }],
          createdAt: "2026-02-01T00:00:00.000Z",
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      )
    );
    await Promise.resolve();
    await Promise.resolve();
    expect(readingPane().textContent).toContain("feat/item-3-branch");
    expect(readingPane().textContent).not.toContain("Stale packet from CORE-2");
  });

  it("never flashes stale details or accepts late responses across projects with overlapping work item IDs", async () => {
    const projA = makeProject({ id: "proj-a", key: "ALP" });
    const projB = makeProject({ id: "proj-b", key: "BET" });
    const itemA = makeWorkItem({
      id: "wi-shared",
      projectId: projA.id,
      itemKey: "ALP-1",
      title: "Alpha item",
      status: "awaiting_human_approval",
    });
    const itemB = makeWorkItem({
      id: "wi-shared",
      projectId: projB.id,
      itemKey: "BET-1",
      title: "Beta item",
      status: "awaiting_human_approval",
    });
    const detailA = makeWorkItemDetail(itemA, projA);
    detailA.pullRequests = [
      {
        id: "pr-a",
        workItemId: "wi-shared",
        repoId: "repo-a",
        prNumber: 1,
        prUrl: "https://example.com/org/a/pull/1",
        branchName: "feat/alpha-only",
        headSha: "aaaaaaaa11111111",
        prState: "open",
        ciStatus: "success",
        verificationR2Key: null,
        lastSyncedAt: "2026-02-01T00:00:00.000Z",
      },
    ];
    const detailB = makeWorkItemDetail(itemB, projB);
    detailB.pullRequests = [
      {
        id: "pr-b",
        workItemId: "wi-shared",
        repoId: "repo-b",
        prNumber: 2,
        prUrl: "https://example.com/org/b/pull/2",
        branchName: "feat/beta-only",
        headSha: "bbbbbbbb22222222",
        prState: "open",
        ciStatus: "success",
        verificationR2Key: null,
        lastSyncedAt: "2026-02-01T00:00:00.000Z",
      },
    ];

    let call = 0;
    let resolveB!: (response: Response) => void;
    vi.stubGlobal(
      "fetch",
      vi.fn().mockImplementation(() => {
        call += 1;
        if (call === 1) {
          return Promise.resolve(
            new Response(JSON.stringify(detailA), {
              status: 200,
              headers: { "Content-Type": "application/json" },
            })
          );
        }
        return new Promise<Response>((resolve) => {
          resolveB = resolve;
        });
      })
    );

    const makeInbox = (proj: ProjectRecord, item: WorkItemRecord): ProjectInbox => ({
      projectId: proj.id,
      trustBoundaryGlobs: [],
      pendingGates: [
        {
          id: `gate-${proj.id}`,
          workItemId: item.id,
          itemKey: item.itemKey,
          workItemTitle: item.title,
          workItemPriority: 1,
          workItemUpdatedAt: "2026-02-01T00:00:00.000Z",
          gateType: "trust_boundary",
          status: "pending",
          reason: `Reason for ${proj.id}`,
          requestedBy: "builder-1",
          decidedBy: null,
          decisionNote: null,
          decidedAt: null,
          createdAt: "2026-02-01T00:00:00.000Z",
        },
      ],
      awaitingSpecApprovalItems: [],
      quarantinedItems: [],
      verdictsByWorkItemId: {},
    });

    const [inbox, setInbox] = createSignal<ProjectInbox>(makeInbox(projA, itemA));
    const host = mountSolid(() => (
      <InboxView inbox={inbox()} refreshNonce={0} onSelectWorkItem={vi.fn()} onMutated={vi.fn()} />
    ));

    const readingPane = () => host.querySelector('[data-inbox-pane="reading"]') as HTMLElement;
    await vi.waitFor(() => {
      expect(readingPane().textContent).toContain("feat/alpha-only");
    });

    setInbox(makeInbox(projB, itemB));
    flush();

    expect(readingPane().textContent).not.toContain("feat/alpha-only");
    expect(readingPane().getAttribute("aria-busy")).toBe("true");
    expect(readingPane().querySelector('[data-inbox-loading="true"]')).not.toBeNull();

    resolveB(
      new Response(JSON.stringify(detailB), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      })
    );
    await vi.waitFor(() => {
      expect(readingPane().textContent).toContain("feat/beta-only");
    });
    expect(readingPane().textContent).not.toContain("feat/alpha-only");
  });
});
