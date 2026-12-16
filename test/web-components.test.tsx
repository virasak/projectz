import type { JSX } from "@solidjs/web";
import { render } from "@solidjs/web";
import { useActor } from "@xstate/solid";
import { flush } from "solid-js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createMachine } from "xstate";
import {
  ACTOR_ROLE_METADATA,
  type ActorRecord,
  type AuthenticatedActor,
  type ProjectBoard,
  type ProjectRecord,
  type ProjectRepositoryRecord,
  type ProjectTelemetry,
  type ProjectVcsSettings,
  type VcsProviderMetadata,
  type WorkerClientsResponse,
  type WorkItemRecord,
  type WorkItemStatus,
} from "../web/src/api";
import { MarkdownView } from "../web/src/components/MarkdownView";
import { NewProjectDialog } from "../web/src/components/NewProjectDialog";
import { AdminTokensView } from "../web/src/views/AdminTokensView";
import { BoardView } from "../web/src/views/BoardView";
import { ProjectSettingsView } from "../web/src/views/ProjectSettingsView";
import { TelemetryView } from "../web/src/views/TelemetryView";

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
  vi.restoreAllMocks();
});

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

    const copyStatusEl = host.querySelector('.copy-feedback-status[role="status"]');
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
    expect(noneHost.querySelector('.status-banner[data-tone="warning"]')).not.toBeNull();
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
