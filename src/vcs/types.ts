import type { VcsQueueMessage } from "../domain/types";

export const VCS_PROVIDER_IDS = ["none", "github"] as const;

export type VcsProviderId = (typeof VCS_PROVIDER_IDS)[number];

export type ActiveVcsProviderId = Exclude<VcsProviderId, "none">;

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

export type ResolvedProjectVcsConfig =
  | {
      projectId: string;
      provider: "none";
      enabled: false;
      updatedAt: string | null;
    }
  | {
      projectId: string;
      provider: "github";
      enabled: boolean;
      config: GitHubProjectConfig;
      secrets: {
        privateKeyPem: string | null;
        webhookSecret: string | null;
      };
      updatedAt: string | null;
    };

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
        webhookSecret?: string | null;
      };
    };

export interface VcsClient {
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
    mergeMethod?: "MERGE" | "SQUASH" | "REBASE";
    installationId?: number;
  }): Promise<{ pullRequestId: string; enabledAt: string | null }>;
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
    integration: Extract<ResolvedProjectVcsConfig, { provider: TProvider }>;
  }): Promise<VcsWebhookVerifyResult>;
  createClient(opts: {
    integration: Extract<ResolvedProjectVcsConfig, { provider: TProvider }>;
    fetchImpl?: typeof fetch;
    allowLocalHttp?: boolean;
  }): VcsClient | null;
}
