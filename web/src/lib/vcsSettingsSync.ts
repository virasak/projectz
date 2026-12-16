import type { ProjectVcsSettings } from "../api";

/** Builds a stable sync key reflecting all persisted VCS settings and secret flags. */
export function buildVcsSyncKey(projectId: string, vcsSettings: ProjectVcsSettings): string {
  switch (vcsSettings.provider) {
    case "none":
      return `${projectId}|none|${vcsSettings.updatedAt ?? ""}`;
    case "github":
      return [
        projectId,
        "github",
        String(vcsSettings.enabled),
        vcsSettings.config.apiBaseUrl,
        vcsSettings.config.appId ?? "",
        String(vcsSettings.config.defaultInstallationId ?? ""),
        String(vcsSettings.secretsStatus.hasPrivateKey),
        String(vcsSettings.secretsStatus.hasAccessToken),
        String(vcsSettings.secretsStatus.hasWebhookSecret),
        vcsSettings.updatedAt ?? "",
      ].join("|");
    case "gitlab":
    case "gitea":
    case "forgejo":
      return [
        projectId,
        vcsSettings.provider,
        String(vcsSettings.enabled),
        vcsSettings.config.apiBaseUrl,
        vcsSettings.config.mergeMethod,
        String(vcsSettings.secretsStatus.hasAccessToken),
        String(vcsSettings.secretsStatus.hasWebhookSecret),
        vcsSettings.updatedAt ?? "",
      ].join("|");
    default: {
      const _exhaustive: never = vcsSettings;
      return _exhaustive;
    }
  }
}
