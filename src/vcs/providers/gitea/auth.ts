import { validateVcsApiBaseUrl } from "../../url";

export const DEFAULT_GITEA_API_BASE_URL = "https://gitea.com/api/v1";
export const DEFAULT_FORGEJO_API_BASE_URL = "https://codeberg.org/api/v1";

/** Validates and normalizes a Gitea or Forgejo API base URL, enforcing `/api/v1` and SSRF checks. */
export function validateGiteaApiBaseUrl(
  rawUrl: string,
  options: { allowLocalHttp: boolean; providerLabel?: string }
): string {
  return validateVcsApiBaseUrl(rawUrl, {
    providerLabel: options.providerLabel ?? "Gitea",
    allowLocalHttp: options.allowLocalHttp,
    mode: "gitea",
  });
}
