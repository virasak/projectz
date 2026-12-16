import type { JSX } from "@solidjs/web";
import { render } from "@solidjs/web";
import { useActor } from "@xstate/solid";
import { createRoot, createSignal, flush } from "solid-js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createMachine } from "xstate";
import {
  ACTOR_ROLE_METADATA,
  type ActorRecord,
  type AuthenticatedActor,
  type ProjectBoard,
  type ProjectDag,
  type ProjectInbox,
  type ProjectRecord,
  type ProjectRepositoryRecord,
  type ProjectTelemetry,
  type ProjectVcsSettings,
  type VcsProviderMetadata,
  type WorkerClientsResponse,
  type WorkItemDetail,
  type WorkItemRecord,
  type WorkItemStatus,
} from "../web/src/api";
import { ActorTokenDialog } from "../web/src/components/ActorTokenDialog";
import { MarkdownView } from "../web/src/components/MarkdownView";
import { NewProjectDialog } from "../web/src/components/NewProjectDialog";
import { NewWorkItemDialog } from "../web/src/components/NewWorkItemDialog";
import {
  TokenRevealDialog,
  type RevealedActorToken,
} from "../web/src/components/TokenRevealDialog";
import { WorkItemDialog } from "../web/src/components/WorkItemDialog";
import { createNowClock } from "../web/src/lib/clock";
import { createKeyedStore } from "../web/src/lib/stores";
import { AdminTokensView } from "../web/src/views/AdminTokensView";
import { BoardView } from "../web/src/views/BoardView";
import { DagView } from "../web/src/views/DagView";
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

function makeCountsByStatus(
  overrides?: Partial<Record<WorkItemStatus, number>>
): Record<WorkItemStatus, number> {
  return {
    backlog: 0,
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
    createdBy: "human-1",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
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
    media: [],
    artifactUris: [],
    events: [],
    roleMessages: [],
    lastReviewedSha: null,
    openBlockers: [],
    permalink: `http://localhost/tickets/${workItem.itemKey}`,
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
      },
      activeLeases: 0,
      pendingApprovals: 0,
      openPullRequests: 0,
      actorRoleBreakdown: [],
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
          workers: [],
        }}
        projectKey="CORE"
        onSelectWorkItem={vi.fn()}
      />
    ));

    const emptyText = emptyHost.textContent ?? "";
    expect(emptyText).toContain("Connected Workers");
    expect(emptyText).toContain("Connected Worker Clients");
    expect(emptyText).toContain("0 idle · 0 busy · 0 draining · 0 builder · 0 reviewer");
    expect(emptyText).toContain(
      "0 connected (0 idle · 0 busy · 0 draining) · 0 builder · 0 reviewer"
    );
    expect(emptyText).toContain(
      "npm run worker -- --url <origin> --project CORE --token <BUILDER_TOKEN>"
    );
    expect(emptyText).toContain(
      "npm run reviewer -- --url <origin> --project CORE --token <REVIEWER_TOKEN> --focus code"
    );

    const populatedClients: WorkerClientsResponse = {
      projectId: project.id,
      connectedCount: 3,
      idleCount: 1,
      busyCount: 1,
      drainingCount: 1,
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
          clientId: "wc-4",
          projectId: project.id,
          clientName: "Offline Builder",
          actorId: "builder-3",
          actorDisplayName: "Builder Agent 3",
          role: "builder",
          reviewFocus: null,
          isAdvisory: false,
          runtime: "custom",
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
    expect(popHtml).toContain('data-worker-status="disconnected"');
    expect(popHtml).toContain('datetime="2026-01-01T00:05:00.000Z"');
  });
});

describe("ProjectSettingsView", () => {
  it("renders VCS config, secret controls, auto-merge toggles, and none-provider warning", () => {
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
      new Response(JSON.stringify({ workItem: createdItem }), {
        status: 201,
        headers: { "Content-Type": "application/json" },
      })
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

    const reqInit = fetchMock.mock.calls[0]?.[1] as RequestInit | undefined;
    expect(reqInit).toBeDefined();
    const bodyJson = JSON.parse(String(reqInit?.body ?? "{}")) as {
      title: string;
      blockerIds: string[];
    };
    expect(bodyJson.title).toBe("Implement new dashboard");
    expect(bodyJson.blockerIds).toEqual(["wi-10"]);
    expect(titleInput.value).toBe("");
    expect(specTextarea.value).toBe("");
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
    };

    const host = mountSolid(() => (
      <InboxView inbox={inbox} refreshNonce={-1} onSelectWorkItem={vi.fn()} onMutated={vi.fn()} />
    ));

    const noteInputs = host.querySelectorAll(
      'input[placeholder="Optional approval or change-request rationale"]'
    );
    expect(noteInputs.length).toBe(2);
    setInputValue(noteInputs[0] as HTMLInputElement, "Note for gate 1");
    setInputValue(noteInputs[1] as HTMLInputElement, "Note for gate 2");
    flush();
    expect((noteInputs[0] as HTMLInputElement).value).toBe("Note for gate 1");
    expect((noteInputs[1] as HTMLInputElement).value).toBe("Note for gate 2");

    const numberInputs = host.querySelectorAll('input[type="number"]');
    expect(numberInputs.length).toBe(2);
    setInputValue(numberInputs[0] as HTMLInputElement, "120");
    setInputValue(numberInputs[1] as HTMLInputElement, "15.50");
    flush();
    expect((numberInputs[0] as HTMLInputElement).value).toBe("120");
    expect((numberInputs[1] as HTMLInputElement).value).toBe("15.50");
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
      media: [],
      artifactUris: [],
      events: [],
      roleMessages: [],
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
    expect(
      document.body.querySelector('[aria-label="Specification view mode"]')
    ).toBeNull();
  });
});
