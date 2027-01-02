import type {
  ProjectBoard,
  ProjectRecord,
  ProjectRepositoryRecord,
  ProjectVcsSettings,
  WorkerClientsResponse,
} from "../api";
import { countConnectedWorkersByRole } from "./workerCounts";

export const CLI_INSTALL_COMMAND =
  "curl -fsSL https://raw.githubusercontent.com/virasak/projectz/main/scripts/install.sh | bash";

export const FALLBACK_ORIGIN = "https://projectz.virasak.com";

export type OnboardingStepId =
  | "project-created"
  | "repo-linked"
  | "vcs-enabled"
  | "agent-connected"
  | "first-item";

export interface OnboardingStepState {
  readonly id: OnboardingStepId;
  readonly number: number;
  readonly title: string;
  readonly completed: boolean;
}

export interface OnboardingWorkerStats {
  readonly connectedCount: number;
  readonly connectedBuilders: number;
  readonly connectedReviewers: number;
  readonly connectedTriage: number;
  readonly idleCount: number;
  readonly busyCount: number;
  readonly drainingCount: number;
}

export interface OnboardingProgressInput {
  readonly project: ProjectRecord | null;
  readonly repositories: readonly ProjectRepositoryRecord[];
  readonly vcsSettings: ProjectVcsSettings | null;
  readonly workerClients: WorkerClientsResponse | null;
  readonly board: ProjectBoard | null;
}

export interface OnboardingProgress {
  readonly completedCount: number;
  readonly totalCount: number;
  readonly badgeLabel: string;
  readonly isComplete: boolean;
  readonly steps: readonly OnboardingStepState[];
  readonly workerStats: OnboardingWorkerStats;
}

export interface OnboardingCommands {
  readonly origin: string;
  readonly installCli: string;
  readonly onboardSkill: string;
  readonly onboardShowConfig: string;
  readonly configureMcp: string;
  readonly smokeMcp: string;
  readonly workerSetup: string;
  readonly reviewerSetup: string;
  readonly triageSetup: string;
}

export function resolveOrigin(explicitOrigin?: string): string {
  const candidate =
    explicitOrigin !== undefined
      ? explicitOrigin
      : typeof window !== "undefined" && typeof window.location?.origin === "string"
        ? window.location.origin
        : "";
  const trimmed = candidate.trim().replace(/\/+$/, "");
  if (trimmed.length === 0 || trimmed === "null") {
    return FALLBACK_ORIGIN;
  }
  return trimmed;
}

export function buildOnboardingCommands(origin: string, projectKey: string): OnboardingCommands {
  const safeOrigin = resolveOrigin(origin);
  const safeKey = projectKey.trim() || "<PROJECT_KEY>";
  return {
    origin: safeOrigin,
    installCli: CLI_INSTALL_COMMAND,
    onboardSkill: "/projectz-onboard",
    onboardShowConfig: "projectz-onboard show-config",
    configureMcp: "projectz-onboard configure-mcp --harness all",
    smokeMcp: "projectz-onboard smoke-mcp --harness all",
    workerSetup: `projectz-builder setup --url ${safeOrigin} --project ${safeKey}`,
    reviewerSetup: `projectz-reviewer setup --url ${safeOrigin} --project ${safeKey}`,
    triageSetup: `projectz-triage setup --url ${safeOrigin} --project ${safeKey}`,
  };
}

export function buildRemoteMcpConfigJson(origin: string): string {
  const safeOrigin = resolveOrigin(origin);
  const endpoint = `${safeOrigin}/mcp`;
  return JSON.stringify(
    {
      mcpServers: {
        "projectz-triage": {
          type: "http",
          url: endpoint,
          headers: {
            Authorization: "Bearer <TRIAGE_TOKEN>",
          },
        },
        "projectz-builder": {
          type: "http",
          url: endpoint,
          headers: {
            Authorization: "Bearer <BUILDER_TOKEN>",
          },
        },
        "projectz-reviewer": {
          type: "http",
          url: endpoint,
          headers: {
            Authorization: "Bearer <REVIEWER_TOKEN>",
          },
        },
      },
    },
    null,
    2
  );
}

export function computeOnboardingProgress(input: OnboardingProgressInput): OnboardingProgress {
  const wc = input.workerClients;
  const connectedCount = wc?.connectedCount ?? 0;
  const roleCounts = countConnectedWorkersByRole(wc?.workers ?? []);
  const workerStats: OnboardingWorkerStats = {
    connectedCount,
    connectedBuilders: roleCounts.builder,
    connectedReviewers: roleCounts.reviewer,
    connectedTriage: roleCounts.triage,
    idleCount: wc?.idleCount ?? 0,
    busyCount: wc?.busyCount ?? 0,
    drainingCount: wc?.drainingCount ?? 0,
  };

  const steps: OnboardingStepState[] = [
    {
      id: "project-created",
      number: 1,
      title: "Project created",
      completed: input.project !== null,
    },
    {
      id: "repo-linked",
      number: 2,
      title: "Repository linked",
      completed: input.repositories.length > 0,
    },
    {
      id: "vcs-enabled",
      number: 3,
      title: "VCS integration enabled",
      completed:
        input.vcsSettings !== null &&
        input.vcsSettings.provider !== "none" &&
        input.vcsSettings.enabled,
    },
    {
      id: "agent-connected",
      number: 4,
      title: "Agent daemon connected",
      completed: connectedCount > 0,
    },
    {
      id: "first-item",
      number: 5,
      title: "First work item created",
      completed: (input.board?.items.length ?? 0) > 0,
    },
  ];

  const completedCount = steps.filter((step) => step.completed).length;
  const totalCount = steps.length;
  return {
    completedCount,
    totalCount,
    badgeLabel: `${completedCount}/${totalCount}`,
    isComplete: completedCount === totalCount,
    steps,
    workerStats,
  };
}
