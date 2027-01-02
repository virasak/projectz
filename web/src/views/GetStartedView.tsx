import { createMemo, createSignal, createUniqueId, For, Show } from "solid-js";
import {
  type ActiveVcsProviderId,
  formatProviderDisplayName,
  type ProjectBoard,
  type ProjectRecord,
  type ProjectRepositoryRecord,
  type ProjectVcsSettings,
  type WorkerClientsResponse,
} from "../api";
import { NewWorkItemMenu } from "../components/NewWorkItemMenu";
import type { CreateWorkItemDialogMode } from "../components/QuickWorkItemDialog";
import { resolveWebhookUrl } from "../components/settings/constants";
import {
  BANNER_TONE_CLASSES,
  getProviderPillClass,
  PILL_BASE,
  PILL_NEUTRAL,
} from "../components/StatusBadge";
import { Button } from "../components/ui/Button";
import { cx } from "../components/ui/classes";
import {
  AlertCircle,
  ArrowRight,
  BookOpen,
  Check,
  CheckCircle2,
  ChevronDown,
  Copy,
  Cpu,
  ExternalLink,
  Laptop,
  Rocket,
  Settings,
  Shield,
  Terminal,
} from "../components/ui/icons";
import { createCopyFeedback } from "../lib/clipboard";
import {
  buildOnboardingCommands,
  buildRemoteMcpConfigJson,
  computeOnboardingProgress,
  resolveOrigin,
} from "../lib/onboardingProgress";
import type { ActiveTab } from "../machines/workspaceMachine";
import { buildAdminPath, buildDevicePath, buildManualPath, isPlainLeftClick } from "../router";

export interface GetStartedViewProps {
  project: ProjectRecord;
  repositories: readonly ProjectRepositoryRecord[];
  vcsSettings: ProjectVcsSettings | null;
  workerClients: WorkerClientsResponse | null;
  board: ProjectBoard | null;
  canWriteProjects: boolean;
  canWriteTasks: boolean;
  origin?: string;
  onNavigateTab: (tab: ActiveTab) => void;
  onOpenNewItem: (mode: Exclude<CreateWorkItemDialogMode, null>) => void;
  onNavigateAdmin: () => void;
  onNavigateDevice: () => void;
}

function CopyableCodeBlock(props: {
  label: string;
  value: string;
  copyAriaLabel: string;
  resetKey: string;
  multiline?: boolean;
}) {
  const feedback = createCopyFeedback({ resetKey: () => `${props.resetKey}:${props.value}` });

  return (
    <div class="flex min-w-0 flex-col gap-1.5">
      <div class="flex flex-wrap items-center justify-between gap-2">
        <span class="text-xs font-medium text-text-secondary">{props.label}</span>
        <Button
          size="sm"
          variant="ghost"
          aria-label={props.copyAriaLabel}
          class="h-7 px-2 text-xs"
          onClick={() => {
            void feedback.copy(props.value);
          }}
        >
          <Show
            when={feedback.state() === "copied"}
            fallback={<Copy class="size-3.5 shrink-0" aria-hidden="true" />}
          >
            <Check class="size-3.5 shrink-0 text-status-done-fg" aria-hidden="true" />
          </Show>
          <span>
            {feedback.state() === "copied"
              ? "Copied"
              : feedback.state() === "failed"
                ? "Copy failed"
                : "Copy"}
          </span>
        </Button>
      </div>
      <Show
        when={props.multiline}
        fallback={
          <div class="overflow-x-auto rounded-lg border border-border-subtle bg-surface-muted px-3 py-2 font-mono text-xs text-text-primary">
            <code class="whitespace-pre">{props.value}</code>
          </div>
        }
      >
        <pre class="m-0 overflow-x-auto rounded-lg border border-border-subtle bg-surface-muted p-3 font-mono text-xs leading-relaxed text-text-primary">
          <code>{props.value}</code>
        </pre>
      </Show>
      <span class="sr-only" role="status" aria-live="polite">
        {feedback.status()}
      </span>
    </div>
  );
}

function StepStatusBadge(props: { completed: boolean }) {
  return (
    <span
      class={cx(
        PILL_BASE,
        props.completed
          ? "bg-status-done-bg text-status-done-fg"
          : "border border-border-subtle bg-surface-muted text-text-secondary"
      )}
      data-step-complete={String(props.completed)}
    >
      <Show when={props.completed}>
        <CheckCircle2 class="size-3.5 shrink-0" aria-hidden="true" />
      </Show>
      <span>{props.completed ? "Complete" : "Pending"}</span>
    </span>
  );
}

function StepNumberCircle(props: { number: number; completed: boolean }) {
  return (
    <span
      aria-hidden="true"
      class={cx(
        "inline-flex size-7 shrink-0 items-center justify-center rounded-full text-xs font-semibold tabular-nums",
        props.completed
          ? "bg-status-done-bg text-status-done-fg ring-1 ring-status-done-fg/25"
          : "bg-accent-soft text-accent ring-1 ring-accent/25"
      )}
    >
      <Show when={props.completed} fallback={props.number}>
        <Check class="size-3.5 shrink-0" />
      </Show>
    </span>
  );
}

/** Guided project onboarding checklist backed by live workspace state. */
export function GetStartedView(props: GetStartedViewProps) {
  const pageHeadingId = createUniqueId();
  const mcpPanelId = createUniqueId();
  const [mcpExpanded, setMcpExpanded] = createSignal(false);

  const origin = createMemo(() => resolveOrigin(props.origin));
  const progress = createMemo(() =>
    computeOnboardingProgress({
      project: props.project,
      repositories: props.repositories,
      vcsSettings: props.vcsSettings,
      workerClients: props.workerClients,
      board: props.board,
    })
  );
  const commands = createMemo(() => buildOnboardingCommands(origin(), props.project.key));
  const remoteMcpJson = createMemo(() => buildRemoteMcpConfigJson(origin()));
  const webhookUrl = createMemo(() =>
    props.vcsSettings
      ? resolveWebhookUrl(props.project.id, props.vcsSettings.provider, props.vcsSettings)
      : null
  );
  const toActiveProvider = (provider: ProjectVcsSettings["provider"]): ActiveVcsProviderId | null =>
    provider === "none" ? null : provider;
  const projectIdCopy = createCopyFeedback({ resetKey: () => props.project.id });
  const stepById = (id: string) => progress().steps.find((s) => s.id === id);

  const progressPercent = () =>
    progress().totalCount > 0
      ? Math.round((progress().completedCount / progress().totalCount) * 100)
      : 0;

  return (
    <section aria-labelledby={pageHeadingId} class="flex flex-col gap-5">
      <div class="flex flex-col gap-4 rounded-xl border border-border-subtle bg-surface p-5 shadow-2xs sm:p-6">
        <div class="flex flex-wrap items-start justify-between gap-3">
          <div class="flex min-w-0 items-start gap-3">
            <span
              class="inline-flex size-10 shrink-0 items-center justify-center rounded-lg bg-accent-soft text-accent"
              aria-hidden="true"
            >
              <Rocket class="size-5" />
            </span>
            <div class="min-w-0">
              <div class="flex flex-wrap items-center gap-2">
                <h1
                  id={pageHeadingId}
                  class="m-0 text-xl font-semibold tracking-tight text-text-primary"
                >
                  Get Started
                </h1>
                <span class={cx(PILL_NEUTRAL, "font-mono")}>{props.project.key}</span>
              </div>
              <p class="mt-0.5 mb-0 text-sm text-text-secondary">
                Complete these 5 setup steps to onboard{" "}
                <strong class="font-medium text-text-primary">{props.project.name}</strong> with
                live repositories, webhooks, agent daemons, and your first work item.
              </p>
            </div>
          </div>

          <div class="flex flex-wrap items-center gap-2">
            <a
              href={buildManualPath()}
              target="_blank"
              rel="noopener noreferrer"
              data-touch-target="true"
              class="inline-flex h-8 items-center gap-1.5 rounded-md border border-border-subtle bg-surface-muted px-2.5 text-xs font-medium text-text-primary no-underline transition-colors hover:border-border-strong hover:bg-surface focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring"
            >
              <BookOpen class="size-3.5 shrink-0" aria-hidden="true" />
              <span>Visual Manual</span>
              <ExternalLink class="size-3 shrink-0 opacity-70" aria-hidden="true" />
              <span class="sr-only"> (opens in a new tab)</span>
            </a>
            <span
              class={cx(
                PILL_BASE,
                "px-3 py-1 text-xs font-semibold tabular-nums",
                progress().isComplete
                  ? "bg-status-done-bg text-status-done-fg"
                  : "bg-accent-soft text-accent"
              )}
              data-onboarding-progress={progress().badgeLabel}
            >
              {progress().badgeLabel} complete
            </span>
          </div>
        </div>

        <div class="flex flex-col gap-1.5">
          <div class="flex items-center justify-between text-xs text-text-secondary">
            <span>Onboarding progress</span>
            <span class="font-mono tabular-nums">{progressPercent()}%</span>
          </div>
          <div
            role="progressbar"
            aria-label="Project onboarding progress"
            aria-valuemin={0}
            aria-valuemax={progress().totalCount}
            aria-valuenow={progress().completedCount}
            class="h-2 w-full overflow-hidden rounded-full bg-surface-muted"
          >
            <div
              class={cx(
                "h-full rounded-full transition-[width] duration-300",
                progress().isComplete ? "bg-status-done-fg" : "bg-accent-solid"
              )}
              style={{ width: `${progressPercent()}%` }}
            />
          </div>
        </div>
      </div>

      <ol class="m-0 flex list-none flex-col gap-4 p-0">
        {/* Step 1: Project created */}
        <li class="flex flex-col gap-4 rounded-xl border border-border-subtle bg-surface p-5 shadow-2xs">
          <div class="flex flex-wrap items-start justify-between gap-3">
            <div class="flex min-w-0 items-center gap-3">
              <StepNumberCircle
                number={1}
                completed={stepById("project-created")?.completed ?? false}
              />
              <div class="min-w-0">
                <h2 class="m-0 text-base font-semibold text-text-primary">Project created</h2>
                <p class="mt-0.5 mb-0 text-xs text-text-secondary">
                  Workspace identity, trust boundaries, and default execution guardrails.
                </p>
              </div>
            </div>
            <StepStatusBadge completed={stepById("project-created")?.completed ?? false} />
          </div>

          <div class="grid min-w-0 gap-3 sm:grid-cols-2 lg:grid-cols-4">
            <div class="min-w-0 rounded-lg border border-border-subtle bg-surface-muted/60 p-3">
              <div class="text-[11px] font-medium uppercase tracking-wide text-text-muted">
                Project Key
              </div>
              <div class="mt-1 font-mono text-sm font-semibold text-text-primary">
                {props.project.key}
              </div>
            </div>

            <div class="min-w-0 rounded-lg border border-border-subtle bg-surface-muted/60 p-3 sm:col-span-2">
              <div class="flex items-center justify-between gap-2">
                <span class="text-[11px] font-medium uppercase tracking-wide text-text-muted">
                  Project ID
                </span>
                <Button
                  size="sm"
                  variant="ghost"
                  aria-label="Copy project ID"
                  class="h-6 px-2 text-xs"
                  onClick={() => {
                    void projectIdCopy.copy(props.project.id);
                  }}
                >
                  <Show
                    when={projectIdCopy.state() === "copied"}
                    fallback={<Copy class="size-3 shrink-0" aria-hidden="true" />}
                  >
                    <Check class="size-3 shrink-0 text-status-done-fg" aria-hidden="true" />
                  </Show>
                  <span>{projectIdCopy.state() === "copied" ? "Copied" : "Copy"}</span>
                </Button>
              </div>
              <div class="mt-1 truncate font-mono text-xs text-text-primary">
                {props.project.id}
              </div>
              <span class="sr-only" role="status" aria-live="polite">
                {projectIdCopy.status()}
              </span>
            </div>

            <div class="min-w-0 rounded-lg border border-border-subtle bg-surface-muted/60 p-3">
              <div class="text-[11px] font-medium uppercase tracking-wide text-text-muted">
                Default Budget
              </div>
              <div class="mt-1 flex flex-col gap-0.5 font-mono text-xs text-text-primary tabular-nums">
                <span>
                  {props.project.defaultBudget.maxAttempts} attempts ·{" "}
                  {props.project.defaultBudget.maxFixRounds} fixes
                </span>
                <span>
                  {props.project.defaultBudget.maxAgentTurns} turns · $
                  {props.project.defaultBudget.maxCostUsd.toFixed(2)}
                </span>
              </div>
            </div>
          </div>

          <div class="flex flex-wrap items-center gap-2 text-xs text-text-secondary">
            <span class="font-medium text-text-primary">Trust boundary globs:</span>
            <Show
              when={props.project.trustBoundaryGlobs.length > 0}
              fallback={<span class="text-text-muted">None configured</span>}
            >
              <For each={props.project.trustBoundaryGlobs}>
                {(glob) => <span class={cx(PILL_NEUTRAL, "font-mono")}>{glob}</span>}
              </For>
            </Show>
          </div>
        </li>

        {/* Step 2: Repository linked */}
        <li class="flex flex-col gap-4 rounded-xl border border-border-subtle bg-surface p-5 shadow-2xs">
          <div class="flex flex-wrap items-start justify-between gap-3">
            <div class="flex min-w-0 items-center gap-3">
              <StepNumberCircle
                number={2}
                completed={stepById("repo-linked")?.completed ?? false}
              />
              <div class="min-w-0">
                <h2 class="m-0 text-base font-semibold text-text-primary">Repository linked</h2>
                <p class="mt-0.5 mb-0 text-xs text-text-secondary">
                  Attach at least one GitHub, GitLab, Gitea, or Forgejo repository to track PRs and
                  MRs.
                </p>
              </div>
            </div>
            <StepStatusBadge completed={stepById("repo-linked")?.completed ?? false} />
          </div>

          <Show
            when={props.repositories.length > 0}
            fallback={
              <p class="m-0 text-sm text-text-secondary">
                No repositories are linked to <span class="font-mono">{props.project.key}</span>{" "}
                yet.
              </p>
            }
          >
            <div class="flex flex-col gap-2">
              <div class="text-xs font-medium text-text-secondary">
                {props.repositories.length}{" "}
                {props.repositories.length === 1 ? "repository" : "repositories"} linked:
              </div>
              <div class="flex flex-wrap gap-2">
                <For each={props.repositories}>
                  {(repo) => (
                    <span class="inline-flex items-center gap-1.5 rounded-md border border-border-subtle bg-surface-muted px-2.5 py-1 text-xs text-text-primary">
                      <span class={cx(PILL_BASE, getProviderPillClass(repo.provider), "px-1.5")}>
                        {formatProviderDisplayName(repo.provider)}
                      </span>
                      <span class="font-mono">
                        {repo.owner}/{repo.repo}
                      </span>
                    </span>
                  )}
                </For>
              </div>
            </div>
          </Show>

          <Show when={!props.canWriteProjects}>
            <div
              class={cx(
                "flex items-center gap-2 rounded-lg border px-3 py-2 text-xs",
                BANNER_TONE_CLASSES.info
              )}
              data-scope-note="projects:write"
            >
              <AlertCircle class="size-3.5 shrink-0" aria-hidden="true" />
              <span>
                Your actor lacks <code class="font-mono">projects:write</code> scope. An
                administrator must link or modify repositories in Settings.
              </span>
            </div>
          </Show>

          <div class="flex flex-wrap items-center gap-2">
            <Button
              size="sm"
              variant={stepById("repo-linked")?.completed ? "default" : "primary"}
              onClick={() => props.onNavigateTab("settings")}
            >
              <Settings class="size-3.5 shrink-0" aria-hidden="true" />
              <span>{stepById("repo-linked")?.completed ? "Manage in Settings" : "Link Repository"}</span>
            </Button>
          </div>
        </li>

        {/* Step 3: VCS integration enabled */}
        <li class="flex flex-col gap-4 rounded-xl border border-border-subtle bg-surface p-5 shadow-2xs">
          <div class="flex flex-wrap items-start justify-between gap-3">
            <div class="flex min-w-0 items-center gap-3">
              <StepNumberCircle
                number={3}
                completed={stepById("vcs-enabled")?.completed ?? false}
              />
              <div class="min-w-0">
                <h2 class="m-0 text-base font-semibold text-text-primary">
                  VCS integration enabled
                </h2>
                <p class="mt-0.5 mb-0 text-xs text-text-secondary">
                  Configure provider credentials and point webhooks at your project ingress URL to
                  reconcile PR/MR merges and CI checks automatically.
                </p>
              </div>
            </div>
            <StepStatusBadge completed={stepById("vcs-enabled")?.completed ?? false} />
          </div>

          <Show
            when={props.vcsSettings}
            fallback={
              <p class="m-0 text-xs text-text-muted">Loading VCS integration settings…</p>
            }
          >
            {(vcs) => (
              <div class="flex flex-col gap-3">
                <div class="flex flex-wrap items-center gap-2 text-sm text-text-secondary">
                  <span>Active provider:</span>
                  <Show
                    when={toActiveProvider(vcs().provider)}
                    fallback={<span class={PILL_NEUTRAL}>None (disabled)</span>}
                  >
                    {(activeProvider) => (
                      <>
                        <span class={cx(PILL_BASE, getProviderPillClass(activeProvider()))}>
                          {formatProviderDisplayName(activeProvider())}
                        </span>
                        <span class={PILL_NEUTRAL}>
                          {vcs().enabled ? "Enabled" : "Saved (disabled)"}
                        </span>
                      </>
                    )}
                  </Show>
                </div>

                <Show when={webhookUrl()}>
                  {(url) => (
                    <CopyableCodeBlock
                      label="Project webhook ingress URL"
                      value={url()}
                      copyAriaLabel="Copy webhook URL"
                      resetKey={props.project.id}
                    />
                  )}
                </Show>
              </div>
            )}
          </Show>

          <Show when={!props.canWriteProjects}>
            <div
              class={cx(
                "flex items-center gap-2 rounded-lg border px-3 py-2 text-xs",
                BANNER_TONE_CLASSES.info
              )}
              data-scope-note="projects:write"
            >
              <AlertCircle class="size-3.5 shrink-0" aria-hidden="true" />
              <span>
                Your actor lacks <code class="font-mono">projects:write</code> scope. An
                administrator must enable VCS webhooks and secrets in Settings.
              </span>
            </div>
          </Show>

          <div class="flex flex-wrap items-center gap-2">
            <Button
              size="sm"
              variant={stepById("vcs-enabled")?.completed ? "default" : "primary"}
              onClick={() => props.onNavigateTab("settings")}
            >
              <Settings class="size-3.5 shrink-0" aria-hidden="true" />
              <span>{stepById("vcs-enabled")?.completed ? "Manage VCS Settings" : "Configure VCS"}</span>
            </Button>
          </div>
        </li>

        {/* Step 4: Agent daemon connected */}
        <li class="flex flex-col gap-4 rounded-xl border border-border-subtle bg-surface p-5 shadow-2xs">
          <div class="flex flex-wrap items-start justify-between gap-3">
            <div class="flex min-w-0 items-center gap-3">
              <StepNumberCircle
                number={4}
                completed={stepById("agent-connected")?.completed ?? false}
              />
              <div class="min-w-0">
                <h2 class="m-0 text-base font-semibold text-text-primary">
                  Agent daemon connected
                </h2>
                <p class="mt-0.5 mb-0 text-xs text-text-secondary">
                  Install the <code class="font-mono">projectz</code> CLIs, pair builder, reviewer,
                  and triage daemons, and run harness MCP smoke.
                </p>
              </div>
            </div>
            <StepStatusBadge completed={stepById("agent-connected")?.completed ?? false} />
          </div>

          <div
            class="flex flex-wrap items-center gap-2 rounded-lg border border-border-subtle bg-surface-muted/60 px-3 py-2 text-xs"
            data-worker-breakdown="true"
          >
            <Cpu class="size-4 shrink-0 text-text-muted" aria-hidden="true" />
            <span class="font-medium text-text-primary tabular-nums">
              {progress().workerStats.connectedCount} connected
            </span>
            <span class={PILL_NEUTRAL}>
              {progress().workerStats.connectedBuilders} builder
              {progress().workerStats.connectedBuilders === 1 ? "" : "s"}
            </span>
            <span class={PILL_NEUTRAL}>
              {progress().workerStats.connectedReviewers} reviewer
              {progress().workerStats.connectedReviewers === 1 ? "" : "s"}
            </span>
            <span class={PILL_NEUTRAL}>{progress().workerStats.connectedTriage} triage</span>
            <span class={PILL_NEUTRAL}>{progress().workerStats.idleCount} idle</span>
            <span class={PILL_NEUTRAL}>{progress().workerStats.busyCount} busy</span>
          </div>

          <p class="m-0 text-xs leading-relaxed text-text-secondary" data-agent-badge-note="true">
            This badge turns complete when any builder, reviewer, or triage daemon is connected. Harness
            MCP is checked on the machine that runs the agent.{" "}
            <code class="font-mono">projectz-onboard smoke-mcp --harness all</code> must exit 0
            before <code class="font-mono">projectz-triage</code> is ready.
          </p>

          <div class="flex min-w-0 flex-col gap-3">
            <CopyableCodeBlock
              label="1. Install CLIs & portable skills (GitHub Releases)"
              value={commands().installCli}
              copyAriaLabel="Copy CLI install command"
              resetKey={props.project.id}
            />

            <div class="grid min-w-0 grid-cols-1 gap-3 md:grid-cols-2">
              <CopyableCodeBlock
                label="2. Guided repository onboarding skill"
                value={commands().onboardSkill}
                copyAriaLabel="Copy /projectz-onboard command"
                resetKey={props.project.id}
              />
              <CopyableCodeBlock
                label="3. Verify auto-resolved repo config"
                value={commands().onboardShowConfig}
                copyAriaLabel="Copy projectz-onboard show-config command"
                resetKey={props.project.id}
              />
            </div>

            <div class="grid min-w-0 grid-cols-1 gap-3 md:grid-cols-2">
              <CopyableCodeBlock
                label="4. Configure per-role harness MCP"
                value={commands().configureMcp}
                copyAriaLabel="Copy configure-mcp command"
                resetKey={props.project.id}
              />
              <CopyableCodeBlock
                label="5. Smoke per-role harness MCP"
                value={commands().smokeMcp}
                copyAriaLabel="Copy smoke-mcp command"
                resetKey={props.project.id}
              />
            </div>

            <div class="grid min-w-0 grid-cols-1 gap-3 md:grid-cols-2">
              <CopyableCodeBlock
                label="6. Pair builder daemon (Ed25519 device approval)"
                value={commands().workerSetup}
                copyAriaLabel="Copy worker setup command"
                resetKey={props.project.id}
              />
              <CopyableCodeBlock
                label="7. Pair reviewer daemon (separate actor identity)"
                value={commands().reviewerSetup}
                copyAriaLabel="Copy reviewer setup command"
                resetKey={props.project.id}
              />
              <CopyableCodeBlock
                label="8. Pair triage daemon (Ed25519 device approval)"
                value={commands().triageSetup}
                copyAriaLabel="Copy triage setup command"
                resetKey={props.project.id}
              />
            </div>
          </div>

          <div class="rounded-lg border border-border-subtle bg-surface-muted/40">
            <button
              type="button"
              aria-expanded={mcpExpanded() ? "true" : "false"}
              aria-controls={mcpPanelId}
              class="flex w-full cursor-pointer items-center justify-between gap-2 rounded-lg px-3.5 py-2.5 text-left text-xs font-semibold text-text-primary transition-colors hover:bg-surface-muted focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring"
              onClick={() => setMcpExpanded((prev) => !prev)}
            >
              <span class="inline-flex items-center gap-2">
                <Terminal class="size-3.5 shrink-0 text-text-secondary" aria-hidden="true" />
                <span>Remote MCP &amp; manual tokens</span>
              </span>
              <ChevronDown
                class={cx(
                  "size-4 shrink-0 text-text-secondary transition-transform duration-150",
                  mcpExpanded() ? "rotate-180" : ""
                )}
                aria-hidden="true"
              />
            </button>

            <Show when={mcpExpanded()}>
              <div
                id={mcpPanelId}
                class="flex flex-col gap-3 border-t border-border-subtle px-3.5 py-3"
              >
                <p class="m-0 text-xs leading-relaxed text-text-secondary">
                  Always configure <strong class="font-medium text-text-primary">separate</strong>{" "}
                  actors and Bearer tokens for triage, builder, and reviewer roles. Non-human actors
                  cannot review work items they built (
                  <code class="font-mono">403 ACTOR_SEPARATION_VIOLATION</code>). Never commit real
                  tokens into your repository — store them in{" "}
                  <code class="font-mono">~/.config/projectz/&lt;slug&gt;-tokens.json</code>.
                </p>

                <CopyableCodeBlock
                  label={`Remote MCP configuration (${origin()}/mcp)`}
                  value={remoteMcpJson()}
                  copyAriaLabel="Copy Remote MCP JSON snippet"
                  resetKey={props.project.id}
                  multiline
                />

                <div class="flex flex-wrap items-center gap-2">
                  <a
                    href={buildAdminPath()}
                    data-touch-target="true"
                    class="inline-flex h-8 items-center gap-1.5 rounded-md border border-border-subtle bg-surface px-2.5 text-xs font-medium text-text-primary no-underline transition-colors hover:border-border-strong hover:bg-surface-muted focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring"
                    onClick={(event) => {
                      if (!isPlainLeftClick(event)) {
                        return;
                      }
                      event.preventDefault();
                      props.onNavigateAdmin();
                    }}
                  >
                    <Shield class="size-3.5 shrink-0" aria-hidden="true" />
                    <span>Manage Role Tokens (/admin)</span>
                  </a>
                  <a
                    href={buildDevicePath()}
                    data-touch-target="true"
                    class="inline-flex h-8 items-center gap-1.5 rounded-md border border-border-subtle bg-surface px-2.5 text-xs font-medium text-text-primary no-underline transition-colors hover:border-border-strong hover:bg-surface-muted focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring"
                    onClick={(event) => {
                      if (!isPlainLeftClick(event)) {
                        return;
                      }
                      event.preventDefault();
                      props.onNavigateDevice();
                    }}
                  >
                    <Laptop class="size-3.5 shrink-0" aria-hidden="true" />
                    <span>Approve Worker Device (/device)</span>
                  </a>
                </div>
              </div>
            </Show>
          </div>
        </li>

        {/* Step 5: First work item created */}
        <li class="flex flex-col gap-4 rounded-xl border border-border-subtle bg-surface p-5 shadow-2xs">
          <div class="flex flex-wrap items-start justify-between gap-3">
            <div class="flex min-w-0 items-center gap-3">
              <StepNumberCircle
                number={5}
                completed={stepById("first-item")?.completed ?? false}
              />
              <div class="min-w-0">
                <h2 class="m-0 text-base font-semibold text-text-primary">
                  First work item created
                </h2>
                <p class="mt-0.5 mb-0 text-xs text-text-secondary">
                  Create a scoped work item with acceptance criteria so your connected builder can
                  claim it and open a PR.
                </p>
              </div>
            </div>
            <StepStatusBadge completed={stepById("first-item")?.completed ?? false} />
          </div>

          <Show
            when={(props.board?.items.length ?? 0) > 0}
            fallback={
              <p class="m-0 text-sm text-text-secondary">
                No work items exist in <span class="font-mono">{props.project.key}</span> yet.
              </p>
            }
          >
            <p class="m-0 text-sm text-text-secondary">
              <strong class="font-medium text-text-primary tabular-nums">
                {props.board?.items.length ?? 0}
              </strong>{" "}
              {(props.board?.items.length ?? 0) === 1 ? "work item" : "work items"} tracked on the
              Execution Board.
            </p>
          </Show>

          <div class="flex flex-wrap items-center gap-2">
            <Show
              when={props.canWriteTasks}
              fallback={
                <Button size="sm" onClick={() => props.onNavigateTab("board")}>
                  <ArrowRight class="size-3.5 shrink-0" aria-hidden="true" />
                  <span>Go to Board</span>
                </Button>
              }
            >
              <NewWorkItemMenu
                size="sm"
                variant={stepById("first-item")?.completed ? "default" : "primary"}
                onSelectMode={(mode) => props.onOpenNewItem(mode)}
              />
              <Show when={stepById("first-item")?.completed}>
                <Button size="sm" variant="ghost" onClick={() => props.onNavigateTab("board")}>
                  <ArrowRight class="size-3.5 shrink-0" aria-hidden="true" />
                  <span>Open Board</span>
                </Button>
              </Show>
            </Show>
          </div>
        </li>
      </ol>
    </section>
  );
}
