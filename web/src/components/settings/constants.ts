import {
  type ActiveVcsProviderId,
  formatProviderDisplayName,
  type ProjectVcsSettings,
  type VcsMergeMethod,
  type VcsProviderId,
  type VcsProviderMetadata,
} from "../../api";
import type { SelectOption } from "../ui/Select";

export const DEFAULT_GITHUB_API_BASE_URL = "https://api.github.com";
export const DEFAULT_GITLAB_API_BASE_URL = "https://gitlab.com/api/v4";
export const DEFAULT_GITEA_API_BASE_URL = "https://gitea.com/api/v1";
export const DEFAULT_FORGEJO_API_BASE_URL = "https://codeberg.org/api/v1";

export const DEFAULT_API_BASE_URLS: Record<ActiveVcsProviderId, string> = {
  github: DEFAULT_GITHUB_API_BASE_URL,
  gitlab: DEFAULT_GITLAB_API_BASE_URL,
  gitea: DEFAULT_GITEA_API_BASE_URL,
  forgejo: DEFAULT_FORGEJO_API_BASE_URL,
};

export const DEFAULT_VCS_PROVIDERS: readonly VcsProviderMetadata[] = [
  {
    id: "none",
    displayName: "None (Disabled)",
    description: "Disable external VCS webhook ingestion and PR synchronization for this project.",
    supportsWebhooks: false,
    supportsPrComments: false,
    supportsAutoMerge: false,
  },
  {
    id: "github",
    displayName: "GitHub",
    description:
      "Receive pull request, review, and check webhooks from GitHub and post tracking comments or enable auto-merge via a GitHub App.",
    supportsWebhooks: true,
    supportsPrComments: true,
    supportsAutoMerge: true,
  },
  {
    id: "gitlab",
    displayName: "GitLab",
    description:
      "Receive merge request, pipeline, and note webhooks from GitLab and post tracking comments or enable auto-merge via a GitLab access token.",
    supportsWebhooks: true,
    supportsPrComments: true,
    supportsAutoMerge: true,
  },
  {
    id: "gitea",
    displayName: "Gitea",
    description:
      "Receive pull request, review, and commit status webhooks from Gitea and post tracking comments or enable auto-merge via API token.",
    supportsWebhooks: true,
    supportsPrComments: true,
    supportsAutoMerge: true,
  },
  {
    id: "forgejo",
    displayName: "Forgejo",
    description:
      "Receive pull request, review, and commit status webhooks from Forgejo and post tracking comments or enable auto-merge via API token.",
    supportsWebhooks: true,
    supportsPrComments: true,
    supportsAutoMerge: true,
  },
];

export const MERGE_METHOD_OPTIONS: readonly SelectOption[] = [
  { value: "SQUASH", label: "Squash & Merge (SQUASH)" },
  { value: "MERGE", label: "Merge Commit (MERGE)" },
  { value: "REBASE", label: "Rebase (REBASE)" },
];

export const WEBHOOK_EVENT_HINTS: Record<ActiveVcsProviderId, readonly string[]> = {
  github: ["pull_request", "check_run", "check_suite", "pull_request_review", "issue_comment"],
  gitlab: ["Merge request events", "Pipeline events", "Comments"],
  gitea: ["Pull request", "Pull request review", "Issue comment", "Commit status"],
  forgejo: ["Pull request", "Pull request review", "Issue comment", "Commit status"],
};

export function generateHexSecret(byteLength = 32): string {
  const bytes = new Uint8Array(byteLength);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

export function resolveWebhookUrl(
  projectId: string,
  selectedProvider: VcsProviderId,
  vcsSettings: ProjectVcsSettings
): string {
  const effectiveProvider: ActiveVcsProviderId =
    selectedProvider === "none" ? "github" : selectedProvider;
  const fallbackPath = `/webhooks/projects/${encodeURIComponent(projectId)}/${encodeURIComponent(effectiveProvider)}`;
  const raw =
    selectedProvider !== "none" &&
    vcsSettings.provider === selectedProvider &&
    vcsSettings.webhookUrl
      ? vcsSettings.webhookUrl
      : fallbackPath;
  if (raw.startsWith("http://") || raw.startsWith("https://")) {
    return raw;
  }
  if (typeof window !== "undefined") {
    const normalizedPath = raw.startsWith("/") ? raw : `/${raw}`;
    return `${window.location.origin}${normalizedPath}`;
  }
  return raw;
}

export function validateApiBaseUrlInput(
  rawUrl: string,
  provider: ActiveVcsProviderId
): string | null {
  const displayName = formatProviderDisplayName(provider);
  const trimmed = rawUrl.trim();
  if (trimmed.length === 0) {
    return `Enter a ${displayName} API base URL (for example, ${DEFAULT_API_BASE_URLS[provider]}).`;
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return "Enter a valid URL starting with https:// (or http://localhost).";
  }
  const isHttps = parsed.protocol === "https:";
  const isLocalHttp =
    parsed.protocol === "http:" &&
    (parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1");
  if (!isHttps && !isLocalHttp) {
    return `${displayName} API base URL must use https:// (or http:// for localhost/127.0.0.1).`;
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    return `${displayName} API base URL must not include credentials, query parameters, or fragments.`;
  }
  if (parsed.pathname.split("/").some((segment) => segment === "..")) {
    return `${displayName} API base URL must not contain path traversal segments.`;
  }
  if (
    provider === "github" &&
    parsed.pathname !== "" &&
    parsed.pathname !== "/" &&
    parsed.pathname !== "/api/v3" &&
    parsed.pathname !== "/api/v3/"
  ) {
    return "GitHub API base URL pathname must be '/' or '/api/v3'.";
  }
  return null;
}

export function parseNonNegativeIntInput(
  rawValue: string,
  options: { emptyAsNull: boolean; fieldLabel: string }
): { value: number | null; error: string | null } {
  const trimmed = rawValue.trim();
  if (trimmed.length === 0) {
    return options.emptyAsNull ? { value: null, error: null } : { value: 0, error: null };
  }
  if (!/^\d+$/.test(trimmed)) {
    return {
      value: null,
      error: `${options.fieldLabel} must be a non-negative integer.`,
    };
  }
  const parsed = Number.parseInt(trimmed, 10);
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    return {
      value: null,
      error: `${options.fieldLabel} must be a non-negative integer.`,
    };
  }
  return { value: parsed, error: null };
}

export function getProviderDisplayName(
  providerId: string,
  providers: readonly VcsProviderMetadata[]
): string {
  return providers.find((item) => item.id === providerId)?.displayName ?? providerId;
}

export function formatUpdatedAt(iso: string): string {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) {
    return iso;
  }
  return new Intl.DateTimeFormat(undefined, {
    dateStyle: "medium",
    timeStyle: "short",
  }).format(ms);
}

export function isActiveProviderId(value: string): value is ActiveVcsProviderId {
  return value === "github" || value === "gitlab" || value === "gitea" || value === "forgejo";
}

export function isVcsMergeMethod(value: string): value is VcsMergeMethod {
  return value === "MERGE" || value === "SQUASH" || value === "REBASE";
}

export function resolveDefaultRepoProvider(
  selectedProvider: VcsProviderId,
  vcsSettings: ProjectVcsSettings
): ActiveVcsProviderId {
  if (selectedProvider !== "none") {
    return selectedProvider;
  }
  if (vcsSettings.provider !== "none") {
    return vcsSettings.provider;
  }
  return "github";
}

export function getInitialProviderFields(
  provider: VcsProviderId,
  vcsSettings: ProjectVcsSettings
): {
  enabled: boolean;
  apiBaseUrl: string;
  appId: string;
  defaultInstallationId: string;
  mergeMethod: VcsMergeMethod;
} {
  if (provider === "none") {
    return {
      enabled: true,
      apiBaseUrl: DEFAULT_GITHUB_API_BASE_URL,
      appId: "",
      defaultInstallationId: "",
      mergeMethod: "SQUASH",
    };
  }

  if (vcsSettings.provider === provider) {
    if (vcsSettings.provider === "github") {
      return {
        enabled: vcsSettings.enabled,
        apiBaseUrl: vcsSettings.config.apiBaseUrl || DEFAULT_GITHUB_API_BASE_URL,
        appId: vcsSettings.config.appId ?? "",
        defaultInstallationId:
          vcsSettings.config.defaultInstallationId !== null
            ? String(vcsSettings.config.defaultInstallationId)
            : "",
        mergeMethod: "SQUASH",
      };
    }
    return {
      enabled: vcsSettings.enabled,
      apiBaseUrl: vcsSettings.config.apiBaseUrl || DEFAULT_API_BASE_URLS[vcsSettings.provider],
      appId: "",
      defaultInstallationId: "",
      mergeMethod: vcsSettings.config.mergeMethod,
    };
  }

  return {
    enabled: true,
    apiBaseUrl: DEFAULT_API_BASE_URLS[provider],
    appId: "",
    defaultInstallationId: "",
    mergeMethod: "SQUASH",
  };
}
