import type { ResolvedProjectVcsConfig, VcsProviderAdapter } from "../../types";
import { GiteaClient } from "./client";
import { createGiteaWebhookVerifier } from "./webhook";

type GiteaIntegrationConfig = Extract<
  ResolvedProjectVcsConfig,
  { provider: "gitea" | "forgejo" }
>;

function createGiteaProviderAdapter<TProvider extends "gitea" | "forgejo">(opts: {
  id: TProvider;
  displayName: string;
  description: string;
}): VcsProviderAdapter<TProvider> {
  return {
    id: opts.id,
    metadata: {
      id: opts.id,
      displayName: opts.displayName,
      description: opts.description,
      supportsWebhooks: true,
      supportsPrComments: true,
      supportsAutoMerge: true,
    },
    verifyAndParseWebhook: createGiteaWebhookVerifier(opts.id),
    createClient({
      integration,
      fetchImpl,
      allowLocalHttp,
    }: {
      integration: GiteaIntegrationConfig;
      fetchImpl?: typeof fetch;
      allowLocalHttp?: boolean;
    }) {
      const accessToken = integration.secrets.accessToken?.trim();
      if (!accessToken) {
        return null;
      }
      return new GiteaClient({
        provider: opts.id,
        accessToken,
        apiBaseUrl: integration.config.apiBaseUrl,
        mergeMethod: integration.config.mergeMethod,
        fetchImpl,
        allowLocalHttp,
      });
    },
  };
}

/** Gitea VCS provider adapter for webhook verification and REST actions. */
export const giteaVcsAdapter: VcsProviderAdapter<"gitea"> = createGiteaProviderAdapter({
  id: "gitea",
  displayName: "Gitea",
  description:
    "Receive pull request, review, and commit status webhooks from Gitea and post tracking comments or enable auto-merge via API token.",
});

/** Forgejo VCS provider adapter for webhook verification and REST actions. */
export const forgejoVcsAdapter: VcsProviderAdapter<"forgejo"> = createGiteaProviderAdapter({
  id: "forgejo",
  displayName: "Forgejo",
  description:
    "Receive pull request, review, and commit status webhooks from Forgejo and post tracking comments or enable auto-merge via API token.",
});
