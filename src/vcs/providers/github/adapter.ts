import type { VcsProviderAdapter } from "../../types";
import { GitHubClient } from "./client";
import { verifyAndParseGitHubWebhook } from "./webhook";

/** GitHub App VCS provider adapter for webhook verification and REST/GraphQL actions. */
export const githubVcsAdapter: VcsProviderAdapter<"github"> = {
  id: "github",
  metadata: {
    id: "github",
    displayName: "GitHub",
    description:
      "Receive pull request, review, and check webhooks from GitHub and post tracking comments or enable auto-merge via a GitHub App.",
    supportsWebhooks: true,
    supportsPrComments: true,
    supportsAutoMerge: true,
  },
  verifyAndParseWebhook: verifyAndParseGitHubWebhook,
  createClient({ integration, fetchImpl, allowLocalHttp }) {
    const appId = integration.config.appId?.trim();
    const privateKeyPem = integration.secrets.privateKeyPem?.trim();
    if (!appId || !privateKeyPem) {
      return null;
    }
    return new GitHubClient({
      appId,
      privateKeyPem,
      apiBaseUrl: integration.config.apiBaseUrl,
      defaultInstallationId: integration.config.defaultInstallationId,
      fetchImpl,
      allowLocalHttp,
    });
  },
};
