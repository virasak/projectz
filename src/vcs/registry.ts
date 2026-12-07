import { forgejoVcsAdapter, giteaVcsAdapter } from "./providers/gitea/adapter";
import { githubVcsAdapter } from "./providers/github/adapter";
import { gitlabVcsAdapter } from "./providers/gitlab/adapter";
import type {
  ActiveVcsProviderId,
  ResolvedProjectVcsConfig,
  VcsClient,
  VcsProviderAdapter,
  VcsProviderMetadata,
  VcsWebhookVerifyResult,
} from "./types";

export type AnyVcsProviderAdapter = {
  [K in ActiveVcsProviderId]: VcsProviderAdapter<K>;
}[ActiveVcsProviderId];

const NONE_PROVIDER_METADATA: VcsProviderMetadata = {
  id: "none",
  displayName: "None (Disabled)",
  description: "Disable external VCS webhook ingestion and PR synchronization for this project.",
  supportsWebhooks: false,
  supportsPrComments: false,
  supportsAutoMerge: false,
};

const VCS_ADAPTERS: { [K in ActiveVcsProviderId]: VcsProviderAdapter<K> } = {
  github: githubVcsAdapter,
  gitlab: gitlabVcsAdapter,
  gitea: giteaVcsAdapter,
  forgejo: forgejoVcsAdapter,
};

/** Type guard checking whether a string identifies a registered active VCS provider. */
export function isActiveVcsProviderId(provider: string): provider is ActiveVcsProviderId {
  return Object.hasOwn(VCS_ADAPTERS, provider);
}

/** Returns metadata for all selectable VCS providers, including the disabled 'none' option. */
export function listVcsProviderMetadata(): VcsProviderMetadata[] {
  return [
    NONE_PROVIDER_METADATA,
    ...Object.values(VCS_ADAPTERS).map((adapter) => adapter.metadata),
  ];
}

/** Resolves the VCS provider adapter for an active provider ID, or returns null. */
export function getVcsProviderAdapter<TProvider extends ActiveVcsProviderId>(
  provider: TProvider
): VcsProviderAdapter<TProvider>;
export function getVcsProviderAdapter(provider: string): AnyVcsProviderAdapter | null;
export function getVcsProviderAdapter(provider: string): AnyVcsProviderAdapter | null {
  if (!isActiveVcsProviderId(provider)) {
    return null;
  }
  return VCS_ADAPTERS[provider];
}

/** Verifies and parses an inbound VCS webhook using the provider-matched adapter. */
export async function verifyVcsWebhook(opts: {
  provider: ActiveVcsProviderId;
  request: Request;
  rawBody: ArrayBuffer;
  projectId: string;
  integration: ResolvedProjectVcsConfig;
}): Promise<VcsWebhookVerifyResult | null> {
  const { integration } = opts;
  if (
    integration.provider === "none" ||
    !integration.enabled ||
    integration.provider !== opts.provider
  ) {
    return null;
  }
  const common = {
    request: opts.request,
    rawBody: opts.rawBody,
    projectId: opts.projectId,
  };
  switch (integration.provider) {
    case "github":
      return VCS_ADAPTERS.github.verifyAndParseWebhook({ ...common, integration });
    case "gitlab":
      return VCS_ADAPTERS.gitlab.verifyAndParseWebhook({ ...common, integration });
    case "gitea":
      return VCS_ADAPTERS.gitea.verifyAndParseWebhook({ ...common, integration });
    case "forgejo":
      return VCS_ADAPTERS.forgejo.verifyAndParseWebhook({ ...common, integration });
    default: {
      const _exhaustive: never = integration;
      return _exhaustive;
    }
  }
}

/** Creates an outbound VCS client for a resolved project VCS integration, or returns null. */
export function createVcsClient(opts: {
  integration: ResolvedProjectVcsConfig;
  fetchImpl?: typeof fetch;
  allowLocalHttp?: boolean;
  installationId?: number;
}): VcsClient | null {
  const { integration, fetchImpl, allowLocalHttp, installationId } = opts;
  const common = { fetchImpl, allowLocalHttp, installationId };
  switch (integration.provider) {
    case "none":
      return null;
    case "github":
      return VCS_ADAPTERS.github.createClient({ ...common, integration });
    case "gitlab":
      return VCS_ADAPTERS.gitlab.createClient({ ...common, integration });
    case "gitea":
      return VCS_ADAPTERS.gitea.createClient({ ...common, integration });
    case "forgejo":
      return VCS_ADAPTERS.forgejo.createClient({ ...common, integration });
    default: {
      const _exhaustive: never = integration;
      return _exhaustive;
    }
  }
}
