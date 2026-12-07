import type { VcsProviderAdapter } from "../../types";
import { GitLabClient } from "./client";
import { verifyAndParseGitLabWebhook } from "./webhook";

/** GitLab VCS provider adapter for webhook verification and REST API actions. */
export const gitlabVcsAdapter: VcsProviderAdapter<"gitlab"> = {
  id: "gitlab",
  metadata: {
    id: "gitlab",
    displayName: "GitLab",
    description:
      "Receive merge request, pipeline, and note webhooks from GitLab and post tracking comments or enable auto-merge via a GitLab access token.",
    supportsWebhooks: true,
    supportsPrComments: true,
    supportsAutoMerge: true,
  },
  verifyAndParseWebhook: verifyAndParseGitLabWebhook,
  createClient({ integration, fetchImpl, allowLocalHttp }) {
    const accessToken = integration.secrets.accessToken?.trim();
    if (!accessToken) {
      return null;
    }
    return new GitLabClient({
      accessToken,
      apiBaseUrl: integration.config.apiBaseUrl,
      mergeMethod: integration.config.mergeMethod,
      fetchImpl,
      allowLocalHttp,
    });
  },
};
