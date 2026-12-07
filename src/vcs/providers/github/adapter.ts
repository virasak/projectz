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
  createClient({ integration, fetchImpl, allowLocalHttp, installationId }) {
    const hasAppCreds = Boolean(
      integration.config.appId?.trim() && integration.secrets.privateKeyPem?.trim()
    );
    const hasPat = Boolean(integration.secrets.accessToken?.trim());
    if (!hasAppCreds && !hasPat) {
      return null;
    }
    if (
      installationId !== undefined &&
      !hasPat &&
      installationId <= 0 &&
      (integration.config.defaultInstallationId ?? 0) <= 0
    ) {
      return null;
    }
    return new GitHubClient({
      appId: integration.config.appId,
      privateKeyPem: integration.secrets.privateKeyPem,
      accessToken: integration.secrets.accessToken,
      apiBaseUrl: integration.config.apiBaseUrl,
      defaultInstallationId: integration.config.defaultInstallationId,
      fetchImpl,
      allowLocalHttp,
    });
  },
};
