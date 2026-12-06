import { validateVcsApiBaseUrl } from "../../url";

export const DEFAULT_GITLAB_API_BASE_URL = "https://gitlab.com/api/v4";

/** Validates and normalizes a GitLab API base URL, ensuring a trailing `/api/v4` path. */
export function validateGitLabApiBaseUrl(
  rawUrl: string,
  options: { allowLocalHttp: boolean }
): string {
  return validateVcsApiBaseUrl(rawUrl, {
    providerLabel: "GitLab",
    allowLocalHttp: options.allowLocalHttp,
    mode: "gitlab",
  });
}
