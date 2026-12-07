import { forgejoVcsAdapter, giteaVcsAdapter } from "./providers/gitea/adapter";
import { githubVcsAdapter } from "./providers/github/adapter";
import { gitlabVcsAdapter } from "./providers/gitlab/adapter";
import type {
  ActiveVcsProviderId,
  VcsProviderAdapter,
  VcsProviderMetadata,
} from "./types";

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
export function getVcsProviderAdapter(provider: string): VcsProviderAdapter | null {
  if (!isActiveVcsProviderId(provider)) {
    return null;
  }
  return VCS_ADAPTERS[provider] as unknown as VcsProviderAdapter;
}
