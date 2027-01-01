import type { VcsQueueMessage } from "../domain/types";

export const VCS_PROVIDER_IDS = ["none", "github", "gitlab", "gitea", "forgejo"] as const;

export type VcsProviderId = (typeof VCS_PROVIDER_IDS)[number];

export type ActiveVcsProviderId = Exclude<VcsProviderId, "none">;

export type VcsMergeMethod = "MERGE" | "SQUASH" | "REBASE";

export interface VcsConnectionTestResult {
  ok: boolean;
  provider: ActiveVcsProviderId;
  apiBaseUrl: string;
  account: string | null;
  message: string;
  statusCode?: number;
}

export interface VcsProviderMetadata {
  id: VcsProviderId;
  displayName: string;
  description: string;
  supportsWebhooks: boolean;
  supportsPrComments: boolean;
  supportsAutoMerge: boolean;
}

export interface GitHubProjectConfig {
  apiBaseUrl: string;
  appId: string | null;
  defaultInstallationId: number | null;
}

export interface GitLabProjectConfig {
  apiBaseUrl: string;
  mergeMethod: VcsMergeMethod;
}

export interface GiteaProjectConfig {
  apiBaseUrl: string;
  mergeMethod: VcsMergeMethod;
}

export interface GiteaResolvedProjectVcsConfig {
  projectId: string;
  provider: "gitea" | "forgejo";
  enabled: boolean;
  config: GiteaProjectConfig;
  secrets: {
    accessToken: string | null;
    webhookSecret: string | null;
  };
  updatedAt: string | null;
}

export interface ResolvedProjectVcsConfigMap {
  github: {
    projectId: string;
    provider: "github";
    enabled: boolean;
    config: GitHubProjectConfig;
    secrets: {
      privateKeyPem: string | null;
      accessToken: string | null;
      webhookSecret: string | null;
    };
    updatedAt: string | null;
  };
  gitlab: {
    projectId: string;
    provider: "gitlab";
    enabled: boolean;
    config: GitLabProjectConfig;
    secrets: {
      accessToken: string | null;
      webhookSecret: string | null;
    };
    updatedAt: string | null;
  };
  gitea: GiteaResolvedProjectVcsConfig;
  forgejo: GiteaResolvedProjectVcsConfig;
}

export type ResolvedProjectVcsConfig =
  | {
      projectId: string;
      provider: "none";
      enabled: false;
      updatedAt: string | null;
    }
  | ResolvedProjectVcsConfigMap["github"]
  | ResolvedProjectVcsConfigMap["gitlab"]
  | GiteaResolvedProjectVcsConfig;

export type ProjectVcsSettingsView =
  | {
      projectId: string;
      provider: "none";
      enabled: false;
      webhookUrl: null;
      config: Record<string, never>;
      secretsStatus: Record<string, never>;
      updatedAt: string | null;
    }
  | {
      projectId: string;
      provider: "github";
      enabled: boolean;
      webhookUrl: string;
      config: GitHubProjectConfig;
      secretsStatus: {
        hasPrivateKey: boolean;
        hasAccessToken: boolean;
        hasWebhookSecret: boolean;
      };
      updatedAt: string | null;
    }
  | {
      projectId: string;
      provider: "gitlab";
      enabled: boolean;
      webhookUrl: string;
      config: GitLabProjectConfig;
      secretsStatus: {
        hasAccessToken: boolean;
        hasWebhookSecret: boolean;
      };
      updatedAt: string | null;
    }
  | {
      projectId: string;
      provider: "gitea" | "forgejo";
      enabled: boolean;
      webhookUrl: string;
      config: GiteaProjectConfig;
      secretsStatus: {
        hasAccessToken: boolean;
        hasWebhookSecret: boolean;
      };
      updatedAt: string | null;
    };

export type UpdateProjectVcsSettingsInput =
  | {
      provider: "none";
    }
  | {
      provider: "github";
      enabled: boolean;
      config?: {
        apiBaseUrl?: string;
        appId?: string | null;
        defaultInstallationId?: number | null;
      };
      secrets?: {
        privateKeyPem?: string | null;
        accessToken?: string | null;
        webhookSecret?: string | null;
      };
      generateWebhookSecret?: boolean;
    }
  | {
      provider: "gitlab";
      enabled: boolean;
      config?: {
        apiBaseUrl?: string;
        mergeMethod?: VcsMergeMethod;
      };
      secrets?: {
        accessToken?: string | null;
        webhookSecret?: string | null;
      };
      generateWebhookSecret?: boolean;
    }
  | {
      provider: "gitea" | "forgejo";
      enabled: boolean;
      config?: {
        apiBaseUrl?: string;
        mergeMethod?: VcsMergeMethod;
      };
      secrets?: {
        accessToken?: string | null;
        webhookSecret?: string | null;
      };
      generateWebhookSecret?: boolean;
    };

export interface VcsPullRequestSnapshot {
  prNumber: number;
  state: "open" | "closed" | "merged";
  merged: boolean;
  mergedAt: string | null;
  headSha: string;
  branchName: string;
  prUrl: string;
}

export interface VcsClient {
  getPullRequest(opts: {
    owner: string;
    repo: string;
    prNumber: number;
    installationId?: number;
  }): Promise<VcsPullRequestSnapshot>;
  upsertPrComment(opts: {
    owner: string;
    repo: string;
    prNumber: number;
    body: string;
    installationId?: number;
  }): Promise<{ id: number | string; htmlUrl: string; updated: boolean }>;
  enablePullRequestAutoMerge(opts: {
    owner: string;
    repo: string;
    prNumber: number;
    mergeMethod?: VcsMergeMethod;
    installationId?: number;
  }): Promise<{ pullRequestId: string; enabledAt: string | null }>;
  mergePullRequest(opts: {
    owner: string;
    repo: string;
    prNumber: number;
    headSha?: string;
    mergeMethod?: VcsMergeMethod;
    installationId?: number;
  }): Promise<{ merged: boolean; sha: string | null }>;
  testConnection(): Promise<VcsConnectionTestResult>;
}

export type VcsWebhookVerifyResult =
  | {
      ok: true;
      deliveryId: string;
      eventType: string;
      message: VcsQueueMessage | null;
    }
  | {
      ok: false;
      status: 400 | 401;
      code: "BAD_REQUEST" | "UNAUTHORIZED";
      message: string;
      issues?: unknown;
    };

export interface VcsProviderAdapter<
  TProvider extends ActiveVcsProviderId = ActiveVcsProviderId,
> {
  readonly id: TProvider;
  readonly metadata: VcsProviderMetadata;
  verifyAndParseWebhook(opts: {
    request: Request;
    rawBody: ArrayBuffer;
    projectId: string;
    integration: ResolvedProjectVcsConfigMap[TProvider];
  }): Promise<VcsWebhookVerifyResult>;
  createClient(opts: {
    integration: ResolvedProjectVcsConfigMap[TProvider];
    fetchImpl?: typeof fetch;
    allowLocalHttp?: boolean;
    installationId?: number;
  }): VcsClient | null;
}
