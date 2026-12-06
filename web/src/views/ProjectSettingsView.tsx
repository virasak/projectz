import { useEffect, useId, useMemo, useRef, useState, type FormEvent } from "react";
import {
  createProjectRepository,
  deleteProjectRepository,
  updateProjectRepository,
  updateProjectVcsSettings,
  type ProjectRecord,
  type ProjectRepositoryRecord,
  type ProjectVcsSettings,
  type UpdateProjectVcsSettingsPayload,
  type VcsProviderId,
  type VcsProviderMetadata,
} from "../api";
import { Button } from "../components/ui/Button";
import {
  CheckboxRow,
  Field,
  FieldDescription,
  FieldError,
  FieldLabel,
  TextArea,
  TextInput,
} from "../components/ui/Field";
import { toast } from "../components/ui/Toast";
import { copyTextToClipboard } from "../lib/clipboard";

export interface ProjectSettingsViewProps {
  project: ProjectRecord;
  vcsSettings: ProjectVcsSettings;
  vcsProviders: readonly VcsProviderMetadata[];
  repositories: readonly ProjectRepositoryRecord[];
  onMutated: (message: string) => Promise<void> | void;
  initialSelectedProvider?: VcsProviderId;
}

const DEFAULT_GITHUB_API_BASE_URL = "https://api.github.com";

const DEFAULT_VCS_PROVIDERS: readonly VcsProviderMetadata[] = [
  {
    id: "none",
    displayName: "None (Disabled)",
    description:
      "Disable external VCS webhook ingestion and PR synchronization for this project.",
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
];

function generateHexSecret(byteLength = 32): string {
  const bytes = new Uint8Array(byteLength);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

function resolveWebhookUrl(projectId: string, vcsSettings: ProjectVcsSettings): string {
  const fallbackPath = `/webhooks/projects/${encodeURIComponent(projectId)}/github`;
  const raw =
    vcsSettings.provider === "github" && vcsSettings.webhookUrl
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

function validateApiBaseUrlInput(rawUrl: string): string | null {
  const trimmed = rawUrl.trim();
  if (trimmed.length === 0) {
    return "Enter a GitHub API base URL (for example, https://api.github.com).";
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
    return "GitHub API base URL must use https:// (or http:// for localhost/127.0.0.1).";
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    return "GitHub API base URL must not include credentials, query parameters, or fragments.";
  }
  return null;
}

function parseNonNegativeIntInput(
  rawValue: string,
  options: { emptyAsNull: boolean; fieldLabel: string }
): { value: number | null; error: string | null } {
  const trimmed = rawValue.trim();
  if (trimmed.length === 0) {
    return options.emptyAsNull
      ? { value: null, error: null }
      : { value: 0, error: null };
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
        String(vcsSettings.secretsStatus.hasWebhookSecret),
        vcsSettings.updatedAt ?? "",
      ].join("|");
    default: {
      const _exhaustive: never = vcsSettings;
      return _exhaustive;
    }
  }
}

function getProviderDisplayName(
  providerId: string,
  providers: readonly VcsProviderMetadata[]
): string {
  return providers.find((item) => item.id === providerId)?.displayName ?? providerId;
}

function formatUpdatedAt(iso: string): string {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) {
    return iso;
  }
  return new Intl.DateTimeFormat(undefined, {
    dateStyle: "medium",
    timeStyle: "short",
  }).format(ms);
}

/** Per-project settings view for configuring VCS integration and managing connected repositories. */
export function ProjectSettingsView({
  project,
  vcsSettings,
  vcsProviders,
  repositories,
  onMutated,
  initialSelectedProvider,
}: ProjectSettingsViewProps) {
  const pageHeadingId = useId();
  const vcsHeadingId = useId();
  const repoSectionHeadingId = useId();
  const reposCaptionId = useId();
  const addRepoHeadingId = useId();
  const webhookInputId = useId();
  const webhookHelpId = useId();
  const webhookSecretInputId = useId();
  const webhookSecretHelpId = useId();
  const privateKeyInputId = useId();

  const providers = vcsProviders.length > 0 ? vcsProviders : DEFAULT_VCS_PROVIDERS;
  const serverSyncKey = useMemo(
    () => buildVcsSyncKey(project.id, vcsSettings),
    [project.id, vcsSettings]
  );

  const [selectedProvider, setSelectedProvider] = useState<VcsProviderId>(
    initialSelectedProvider ?? vcsSettings.provider
  );
  const [githubEnabled, setGithubEnabled] = useState<boolean>(
    vcsSettings.provider === "github" ? vcsSettings.enabled : true
  );
  const [appId, setAppId] = useState<string>(
    vcsSettings.provider === "github" ? (vcsSettings.config.appId ?? "") : ""
  );
  const [apiBaseUrl, setApiBaseUrl] = useState<string>(
    vcsSettings.provider === "github"
      ? vcsSettings.config.apiBaseUrl || DEFAULT_GITHUB_API_BASE_URL
      : DEFAULT_GITHUB_API_BASE_URL
  );
  const [defaultInstallationId, setDefaultInstallationId] = useState<string>(
    vcsSettings.provider === "github" && vcsSettings.config.defaultInstallationId !== null
      ? String(vcsSettings.config.defaultInstallationId)
      : ""
  );

  const [webhookSecretInput, setWebhookSecretInput] = useState("");
  const [showWebhookSecret, setShowWebhookSecret] = useState(false);
  const [clearWebhookSecret, setClearWebhookSecret] = useState(false);

  const [privateKeyInput, setPrivateKeyInput] = useState("");
  const [clearPrivateKey, setClearPrivateKey] = useState(false);

  const [apiBaseUrlTouched, setApiBaseUrlTouched] = useState(false);
  const [defaultInstallTouched, setDefaultInstallTouched] = useState(false);
  const [vcsError, setVcsError] = useState<string | null>(null);
  const [savingVcs, setSavingVcs] = useState(false);

  const [copyStatus, setCopyStatus] = useState("");
  const [copyState, setCopyState] = useState<"idle" | "copied" | "failed">("idle");
  const copyTimerRef = useRef<number | null>(null);
  const lastCopyAnnouncementRef = useRef("");

  const [repoError, setRepoError] = useState<string | null>(null);
  const [busyRepoId, setBusyRepoId] = useState<string | null>(null);
  const [confirmRemoveRepoId, setConfirmRemoveRepoId] = useState<string | null>(null);

  const [owner, setOwner] = useState("");
  const [repoName, setRepoName] = useState("");
  const [defaultBranch, setDefaultBranch] = useState("main");
  const [repoInstallationId, setRepoInstallationId] = useState("0");
  const [autoMergeEnabled, setAutoMergeEnabled] = useState(false);
  const [ownerTouched, setOwnerTouched] = useState(false);
  const [repoTouched, setRepoTouched] = useState(false);
  const [branchTouched, setBranchTouched] = useState(false);
  const [repoInstallTouched, setRepoInstallTouched] = useState(false);
  const [addRepoError, setAddRepoError] = useState<string | null>(null);
  const [addingRepo, setAddingRepo] = useState(false);

  const apiBaseUrlInputRef = useRef<HTMLInputElement>(null);
  const defaultInstallInputRef = useRef<HTMLInputElement>(null);
  const ownerInputRef = useRef<HTMLInputElement>(null);
  const repoInputRef = useRef<HTMLInputElement>(null);
  const branchInputRef = useRef<HTMLInputElement>(null);
  const repoInstallInputRef = useRef<HTMLInputElement>(null);
  const removeButtonRefs = useRef(new Map<string, HTMLButtonElement>());
  const confirmRemoveButtonRefs = useRef(new Map<string, HTMLButtonElement>());
  const pendingRepoFocusRef = useRef<{
    repoId: string;
    target: "confirm" | "remove";
  } | null>(null);
  const prevSyncKeyRef = useRef(serverSyncKey);
  const prevProjectIdRef = useRef(project.id);

  useEffect(() => {
    if (prevSyncKeyRef.current === serverSyncKey) {
      return;
    }
    prevSyncKeyRef.current = serverSyncKey;
    setSelectedProvider(vcsSettings.provider);
    if (vcsSettings.provider === "github") {
      setGithubEnabled(vcsSettings.enabled);
      setAppId(vcsSettings.config.appId ?? "");
      setApiBaseUrl(vcsSettings.config.apiBaseUrl || DEFAULT_GITHUB_API_BASE_URL);
      setDefaultInstallationId(
        vcsSettings.config.defaultInstallationId !== null
          ? String(vcsSettings.config.defaultInstallationId)
          : ""
      );
    } else {
      setGithubEnabled(true);
      setAppId("");
      setApiBaseUrl(DEFAULT_GITHUB_API_BASE_URL);
      setDefaultInstallationId("");
    }
    setWebhookSecretInput("");
    setShowWebhookSecret(false);
    setClearWebhookSecret(false);
    setPrivateKeyInput("");
    setClearPrivateKey(false);
    setApiBaseUrlTouched(false);
    setDefaultInstallTouched(false);
    setVcsError(null);
  }, [serverSyncKey, vcsSettings]);

  useEffect(() => {
    if (prevProjectIdRef.current === project.id) {
      return;
    }
    prevProjectIdRef.current = project.id;
    pendingRepoFocusRef.current = null;
    setConfirmRemoveRepoId(null);
    setRepoError(null);
    setAddRepoError(null);
    setCopyStatus("");
    setCopyState("idle");
  }, [project.id]);

  useEffect(() => {
    const pending = pendingRepoFocusRef.current;
    if (!pending) {
      return;
    }
    if (pending.target === "confirm" && confirmRemoveRepoId === pending.repoId) {
      confirmRemoveButtonRefs.current.get(pending.repoId)?.focus();
      pendingRepoFocusRef.current = null;
      return;
    }
    if (pending.target === "remove" && confirmRemoveRepoId === null) {
      removeButtonRefs.current.get(pending.repoId)?.focus();
      pendingRepoFocusRef.current = null;
    }
  }, [confirmRemoveRepoId]);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  const hasWebhookSecret =
    vcsSettings.provider === "github" && vcsSettings.secretsStatus.hasWebhookSecret;
  const hasPrivateKey =
    vcsSettings.provider === "github" && vcsSettings.secretsStatus.hasPrivateKey;

  const resolvedWebhookUrl = useMemo(
    () => resolveWebhookUrl(project.id, vcsSettings),
    [project.id, vcsSettings]
  );

  const apiBaseUrlValidationError = validateApiBaseUrlInput(apiBaseUrl);
  const apiBaseUrlInvalid = apiBaseUrlTouched && apiBaseUrlValidationError !== null;

  const parsedDefaultInstall = parseNonNegativeIntInput(defaultInstallationId, {
    emptyAsNull: true,
    fieldLabel: "Default Installation ID",
  });
  const defaultInstallInvalid = defaultInstallTouched && parsedDefaultInstall.error !== null;

  const ownerInvalid = ownerTouched && owner.trim().length === 0;
  const repoInvalid = repoTouched && repoName.trim().length === 0;
  const branchInvalid = branchTouched && defaultBranch.trim().length === 0;
  const parsedRepoInstall = parseNonNegativeIntInput(repoInstallationId, {
    emptyAsNull: false,
    fieldLabel: "Installation ID",
  });
  const repoInstallInvalid = repoInstallTouched && parsedRepoInstall.error !== null;

  const handleCopyWebhookUrl = async () => {
    if (copyTimerRef.current !== null) {
      window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = null;
    }

    const copied = await copyTextToClipboard(resolvedWebhookUrl);
    let message = copied ? "Copied" : "Copy failed";
    if (message === lastCopyAnnouncementRef.current) {
      message += "\u00A0";
    }
    lastCopyAnnouncementRef.current = message;
    setCopyState(copied ? "copied" : "failed");
    setCopyStatus(message);

    copyTimerRef.current = window.setTimeout(() => {
      setCopyStatus("");
      setCopyState("idle");
      copyTimerRef.current = null;
    }, 2000);
  };

  const handleGenerateWebhookSecret = () => {
    setClearWebhookSecret(false);
    setWebhookSecretInput(generateHexSecret(32));
  };

  const handleSaveVcs = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setVcsError(null);

    if (selectedProvider === "github") {
      setApiBaseUrlTouched(true);
      setDefaultInstallTouched(true);

      if (apiBaseUrlValidationError) {
        setVcsError(apiBaseUrlValidationError);
        apiBaseUrlInputRef.current?.focus();
        return;
      }
      if (parsedDefaultInstall.error) {
        setVcsError(parsedDefaultInstall.error);
        defaultInstallInputRef.current?.focus();
        return;
      }
    }

    let payload: UpdateProjectVcsSettingsPayload;
    switch (selectedProvider) {
      case "none":
        payload = { provider: "none" };
        break;
      case "github": {
        const trimmedAppId = appId.trim();
        const trimmedApiBaseUrl = apiBaseUrl.trim().replace(/\/+$/, "");
        const nextWebhookSecret = clearWebhookSecret
          ? null
          : webhookSecretInput.trim().length > 0
            ? webhookSecretInput.trim()
            : undefined;
        const nextPrivateKeyPem = clearPrivateKey
          ? null
          : privateKeyInput.trim().length > 0
            ? privateKeyInput.trim()
            : undefined;

        const secrets: { privateKeyPem?: string | null; webhookSecret?: string | null } = {};
        if (nextPrivateKeyPem !== undefined) {
          secrets.privateKeyPem = nextPrivateKeyPem;
        }
        if (nextWebhookSecret !== undefined) {
          secrets.webhookSecret = nextWebhookSecret;
        }

        payload = {
          provider: "github",
          enabled: githubEnabled,
          config: {
            apiBaseUrl: trimmedApiBaseUrl,
            appId: trimmedAppId.length > 0 ? trimmedAppId : null,
            defaultInstallationId: parsedDefaultInstall.value,
          },
          ...(Object.keys(secrets).length > 0 ? { secrets } : {}),
        };
        break;
      }
      default: {
        const _exhaustive: never = selectedProvider;
        return _exhaustive;
      }
    }

    setSavingVcs(true);
    try {
      await updateProjectVcsSettings(project.id, payload);
      setWebhookSecretInput("");
      setPrivateKeyInput("");
      setClearWebhookSecret(false);
      setClearPrivateKey(false);
      await onMutated(`Updated VCS settings for ${project.key}`);
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : "Failed to update VCS settings";
      setVcsError(message);
      toast.error("Failed to save VCS settings", { description: message });
    } finally {
      setSavingVcs(false);
    }
  };

  const handleToggleAutoMerge = async (repo: ProjectRepositoryRecord) => {
    setBusyRepoId(repo.id);
    setRepoError(null);
    try {
      const nextEnabled = !repo.autoMergeEnabled;
      await updateProjectRepository(project.id, repo.id, {
        autoMergeEnabled: nextEnabled,
      });
      await onMutated(
        `${nextEnabled ? "Enabled" : "Disabled"} auto-merge for ${repo.owner}/${repo.repo}`
      );
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : "Failed to update repository";
      setRepoError(message);
      toast.error("Repository update failed", { description: message });
    } finally {
      setBusyRepoId(null);
    }
  };

  const handleConfirmRemoveRepo = async (repo: ProjectRepositoryRecord) => {
    setBusyRepoId(repo.id);
    setRepoError(null);
    try {
      await deleteProjectRepository(project.id, repo.id);
      setConfirmRemoveRepoId(null);
      await onMutated(`Removed repository ${repo.owner}/${repo.repo}`);
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : "Failed to remove repository";
      setRepoError(message);
      toast.error("Failed to remove repository", { description: message });
    } finally {
      setBusyRepoId(null);
    }
  };

  const handleAddRepo = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setOwnerTouched(true);
    setRepoTouched(true);
    setBranchTouched(true);
    setRepoInstallTouched(true);
    setAddRepoError(null);

    const trimmedOwner = owner.trim();
    const trimmedRepo = repoName.trim();
    const trimmedBranch = defaultBranch.trim();

    if (trimmedOwner.length === 0) {
      setAddRepoError("Repository owner is required.");
      ownerInputRef.current?.focus();
      return;
    }
    if (trimmedRepo.length === 0) {
      setAddRepoError("Repository name is required.");
      repoInputRef.current?.focus();
      return;
    }
    if (trimmedBranch.length === 0) {
      setAddRepoError("Default branch must not be empty.");
      branchInputRef.current?.focus();
      return;
    }
    if (parsedRepoInstall.error || parsedRepoInstall.value === null) {
      setAddRepoError(parsedRepoInstall.error ?? "Installation ID must be a non-negative integer.");
      repoInstallInputRef.current?.focus();
      return;
    }

    setAddingRepo(true);
    try {
      const repoProvider =
        selectedProvider !== "none"
          ? selectedProvider
          : vcsSettings.provider !== "none"
            ? vcsSettings.provider
            : "github";
      const created = await createProjectRepository(project.id, {
        provider: repoProvider,
        owner: trimmedOwner,
        repo: trimmedRepo,
        defaultBranch: trimmedBranch,
        installationId: parsedRepoInstall.value,
        autoMergeEnabled,
      });
      setOwner("");
      setRepoName("");
      setDefaultBranch("main");
      setRepoInstallationId("0");
      setAutoMergeEnabled(false);
      setOwnerTouched(false);
      setRepoTouched(false);
      setBranchTouched(false);
      setRepoInstallTouched(false);
      await onMutated(`Connected repository ${created.owner}/${created.repo}`);
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : "Failed to add repository";
      setAddRepoError(message);
      toast.error("Failed to add repository", { description: message });
    } finally {
      setAddingRepo(false);
    }
  };

  return (
    <section aria-labelledby={pageHeadingId}>
      <div className="page-header">
        <div>
          <h1 id={pageHeadingId}>Project Settings</h1>
          <p className="page-subtitle">
            {project.key} · {project.name} — Configure VCS integration and connected repositories.
          </p>
        </div>
      </div>

      <div className="settings-layout">
        <section className="settings-card" aria-labelledby={vcsHeadingId}>
          <div className="ticket-card-header">
            <h2 id={vcsHeadingId}>VCS Provider Configuration</h2>
            {vcsSettings.updatedAt ? (
              <span className="field-hint">
                Updated <time dateTime={vcsSettings.updatedAt}>{formatUpdatedAt(vcsSettings.updatedAt)}</time>
              </span>
            ) : null}
          </div>

          <form aria-labelledby={vcsHeadingId} className="settings-form" onSubmit={handleSaveVcs} noValidate>
            {vcsError ? (
              <div className="status-banner" data-tone="error" role="alert">
                <span>{vcsError}</span>
              </div>
            ) : null}

            <fieldset className="settings-fieldset">
              <legend className="ui-field-legend">VCS Provider</legend>
              <div className="provider-radio-grid">
                {providers.map((providerMeta) => {
                  const radioId = `vcs-provider-${project.id}-${providerMeta.id}`;
                  const isSelected = selectedProvider === providerMeta.id;
                  return (
                    <label
                      key={providerMeta.id}
                      htmlFor={radioId}
                      className="provider-radio-card"
                      data-selected={isSelected ? "true" : undefined}
                    >
                      <span className="provider-radio-header">
                        <input
                          id={radioId}
                          type="radio"
                          name="vcs-provider"
                          value={providerMeta.id}
                          checked={isSelected}
                          onChange={() => {
                            setSelectedProvider(providerMeta.id);
                            setVcsError(null);
                          }}
                          className="provider-radio-input"
                        />
                        <span className="provider-radio-title">{providerMeta.displayName}</span>
                      </span>
                      <span className="provider-radio-description">{providerMeta.description}</span>
                      {providerMeta.supportsWebhooks ||
                      providerMeta.supportsPrComments ||
                      providerMeta.supportsAutoMerge ? (
                        <span className="provider-capability-list">
                          {providerMeta.supportsWebhooks ? (
                            <span className="pill pill-neutral">Webhooks</span>
                          ) : null}
                          {providerMeta.supportsPrComments ? (
                            <span className="pill pill-neutral">PR Comments</span>
                          ) : null}
                          {providerMeta.supportsAutoMerge ? (
                            <span className="pill pill-neutral">Auto-Merge</span>
                          ) : null}
                        </span>
                      ) : null}
                    </label>
                  );
                })}
              </div>
            </fieldset>

            {vcsSettings.provider !== "none" && selectedProvider === "none" ? (
              <div className="status-banner" data-tone="warning" role="status">
                <span>
                  Warning: Saving &quot;None (Disabled)&quot; disables VCS integration and
                  permanently clears stored configuration and encrypted secrets.
                </span>
              </div>
            ) : null}

            {selectedProvider === "github" ? (
              <div className="settings-fields-stack">
                <CheckboxRow
                  name="githubEnabled"
                  checked={githubEnabled}
                  onCheckedChange={setGithubEnabled}
                >
                  Enable GitHub integration
                </CheckboxRow>

                <div className="field-stack">
                  <label htmlFor={webhookInputId} className="ui-field-label">
                    Project Webhook URL
                  </label>
                  <div className="webhook-url-row">
                    <input
                      id={webhookInputId}
                      name="webhookUrl"
                      type="url"
                      readOnly
                      value={resolvedWebhookUrl}
                      aria-describedby={webhookHelpId}
                      className="ui-input mono"
                    />
                    <Button
                      type="button"
                      size="sm"
                      data-copy-state={copyState === "idle" ? undefined : copyState}
                      onClick={() => void handleCopyWebhookUrl()}
                    >
                      Copy Webhook URL
                    </Button>
                    <span
                      className="copy-feedback-status"
                      role="status"
                      data-state={copyState === "idle" ? undefined : copyState}
                    >
                      {copyStatus}
                    </span>
                  </div>
                  <span id={webhookHelpId} className="field-hint">
                    Subscribe to GitHub webhook events:{" "}
                    <code className="mono">pull_request</code>,{" "}
                    <code className="mono">check_run</code>,{" "}
                    <code className="mono">check_suite</code>,{" "}
                    <code className="mono">pull_request_review</code>,{" "}
                    <code className="mono">issue_comment</code>.
                  </span>
                </div>

                <div className="field-stack">
                  <div className="field-label-row">
                    <label htmlFor={webhookSecretInputId} className="ui-field-label">
                      Webhook Secret
                    </label>
                    <span
                      className={hasWebhookSecret ? "pill pill-status" : "pill pill-neutral"}
                      data-status={hasWebhookSecret ? "done" : undefined}
                    >
                      {hasWebhookSecret ? "Configured" : "Not set"}
                    </span>
                  </div>
                  <div className="secret-input-row">
                    <input
                      id={webhookSecretInputId}
                      name="webhookSecret"
                      type={showWebhookSecret ? "text" : "password"}
                      autoComplete="new-password"
                      autoCorrect="off"
                      autoCapitalize="none"
                      spellCheck={false}
                      value={webhookSecretInput}
                      disabled={clearWebhookSecret}
                      aria-describedby={webhookSecretHelpId}
                      placeholder={hasWebhookSecret ? "••••••••••••••••" : "Enter or generate secret"}
                      onChange={(e) => {
                        setWebhookSecretInput(e.target.value);
                        if (e.target.value.length > 0 && clearWebhookSecret) {
                          setClearWebhookSecret(false);
                        }
                      }}
                      className="ui-input mono"
                    />
                    <Button
                      type="button"
                      size="sm"
                      aria-controls={webhookSecretInputId}
                      aria-label={showWebhookSecret ? "Hide webhook secret" : "Show webhook secret"}
                      onClick={() => setShowWebhookSecret((prev) => !prev)}
                    >
                      {showWebhookSecret ? "Hide" : "Show"}
                    </Button>
                    <Button type="button" size="sm" onClick={handleGenerateWebhookSecret}>
                      Generate
                    </Button>
                  </div>
                  <span id={webhookSecretHelpId} className="field-hint">
                    Leave blank to keep existing secret.
                  </span>
                  {hasWebhookSecret ? (
                    <CheckboxRow
                      name="clearWebhookSecret"
                      checked={clearWebhookSecret}
                      onCheckedChange={(checked) => {
                        setClearWebhookSecret(checked);
                        if (checked) {
                          setWebhookSecretInput("");
                        }
                      }}
                    >
                      Clear stored webhook secret
                    </CheckboxRow>
                  ) : null}
                </div>

                <div className="form-grid">
                  <Field name="appId">
                    <FieldLabel>GitHub App ID</FieldLabel>
                    <TextInput
                      type="text"
                      inputMode="numeric"
                      autoCorrect="off"
                      autoCapitalize="none"
                      spellCheck={false}
                      value={appId}
                      onValueChange={setAppId}
                      placeholder="123456"
                    />
                    <FieldDescription>Optional if using inbound webhooks only.</FieldDescription>
                  </Field>

                  <Field
                    name="defaultInstallationId"
                    invalid={defaultInstallInvalid ? true : undefined}
                  >
                    <FieldLabel>Default Installation ID</FieldLabel>
                    <TextInput
                      ref={defaultInstallInputRef}
                      type="text"
                      inputMode="numeric"
                      autoCorrect="off"
                      autoCapitalize="none"
                      spellCheck={false}
                      value={defaultInstallationId}
                      onBlur={() => setDefaultInstallTouched(true)}
                      onValueChange={(val) => {
                        setDefaultInstallationId(val);
                        if (vcsError) {
                          setVcsError(null);
                        }
                      }}
                      placeholder="Optional fallback ID"
                    />
                    <FieldDescription>
                      Optional fallback when repository installation ID is 0.
                    </FieldDescription>
                    {defaultInstallInvalid ? (
                      <FieldError match>{parsedDefaultInstall.error}</FieldError>
                    ) : null}
                  </Field>
                </div>

                <Field name="privateKeyPem">
                  <div className="field-label-row">
                    <FieldLabel htmlFor={privateKeyInputId}>GitHub App Private Key (PEM)</FieldLabel>
                    <span
                      className={hasPrivateKey ? "pill pill-status" : "pill pill-neutral"}
                      data-status={hasPrivateKey ? "done" : undefined}
                    >
                      {hasPrivateKey ? "Configured" : "Not set"}
                    </span>
                  </div>
                  <TextArea
                    id={privateKeyInputId}
                    className="mono"
                    rows={5}
                    spellCheck={false}
                    autoCorrect="off"
                    autoCapitalize="none"
                    value={privateKeyInput}
                    disabled={clearPrivateKey}
                    placeholder={
                      hasPrivateKey
                        ? "Leave blank to keep existing private key"
                        : "-----BEGIN PRIVATE KEY-----\n..."
                    }
                    onValueChange={(val) => {
                      setPrivateKeyInput(val);
                      if (val.length > 0 && clearPrivateKey) {
                        setClearPrivateKey(false);
                      }
                    }}
                  />
                  <FieldDescription>
                    Leave blank to keep existing private key. Required only for posting PR
                    comments and enabling auto-merge.
                  </FieldDescription>
                  {hasPrivateKey ? (
                    <CheckboxRow
                      name="clearPrivateKey"
                      checked={clearPrivateKey}
                      onCheckedChange={(checked) => {
                        setClearPrivateKey(checked);
                        if (checked) {
                          setPrivateKeyInput("");
                        }
                      }}
                    >
                      Clear stored private key
                    </CheckboxRow>
                  ) : null}
                </Field>

                <Field name="apiBaseUrl" invalid={apiBaseUrlInvalid ? true : undefined}>
                  <FieldLabel>GitHub API Base URL</FieldLabel>
                  <TextInput
                    ref={apiBaseUrlInputRef}
                    type="url"
                    autoCorrect="off"
                    autoCapitalize="none"
                    spellCheck={false}
                    value={apiBaseUrl}
                    onBlur={() => setApiBaseUrlTouched(true)}
                    onValueChange={(val) => {
                      setApiBaseUrl(val);
                      if (vcsError) {
                        setVcsError(null);
                      }
                    }}
                    placeholder={DEFAULT_GITHUB_API_BASE_URL}
                  />
                  <FieldDescription>
                    Defaults to {DEFAULT_GITHUB_API_BASE_URL}.
                  </FieldDescription>
                  {apiBaseUrlInvalid ? (
                    <FieldError match>{apiBaseUrlValidationError}</FieldError>
                  ) : null}
                </Field>
              </div>
            ) : null}

            <div className="settings-form-actions">
              <Button type="submit" variant="primary" disabled={savingVcs}>
                {savingVcs ? "Saving…" : "Save VCS Settings"}
              </Button>
            </div>
          </form>
        </section>

        <section className="settings-card" aria-labelledby={repoSectionHeadingId}>
          <h2 id={repoSectionHeadingId}>Connected Repositories</h2>

          {repoError ? (
            <div className="status-banner" data-tone="error" role="alert">
              <span>{repoError}</span>
            </div>
          ) : null}

          {repositories.length === 0 ? (
            <p className="field-hint">
              No repositories connected to this project yet. Add one below to link pull requests
              and work items.
            </p>
          ) : (
            <section
              tabIndex={0}
              aria-labelledby={reposCaptionId}
              className="table-wrapper"
            >
              <table className="repo-table">
                <caption id={reposCaptionId}>
                  Connected Repositories ({repositories.length})
                </caption>
                <thead>
                  <tr>
                    <th scope="col">Provider</th>
                    <th scope="col">Repository</th>
                    <th scope="col">Default Branch</th>
                    <th scope="col">Installation ID</th>
                    <th scope="col">Auto-Merge</th>
                    <th scope="col">Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {repositories.map((repo) => {
                    const isBusy = busyRepoId === repo.id;
                    const confirmingRemove = confirmRemoveRepoId === repo.id;
                    return (
                      <tr key={repo.id}>
                        <th scope="row">
                          <span className="pill pill-neutral">
                            {getProviderDisplayName(repo.provider, providers)}
                          </span>
                        </th>
                        <td className="mono">
                          {repo.owner}/{repo.repo}
                        </td>
                        <td className="mono">{repo.defaultBranch}</td>
                        <td className="mono tabular">{repo.installationId}</td>
                        <td>
                          <Button
                            type="button"
                            size="sm"
                            variant={repo.autoMergeEnabled ? "approve" : "default"}
                            aria-pressed={repo.autoMergeEnabled}
                            aria-label={`Auto-merge for ${repo.owner}/${repo.repo}`}
                            disabled={isBusy}
                            onClick={() => void handleToggleAutoMerge(repo)}
                          >
                            {repo.autoMergeEnabled ? "Enabled" : "Disabled"}
                          </Button>
                        </td>
                        <td>
                          {confirmingRemove ? (
                            <div className="inline-actions">
                              <Button
                                ref={(el) => {
                                  if (el) {
                                    confirmRemoveButtonRefs.current.set(repo.id, el);
                                  } else {
                                    confirmRemoveButtonRefs.current.delete(repo.id);
                                  }
                                }}
                                type="button"
                                size="sm"
                                variant="danger"
                                disabled={isBusy}
                                onClick={() => void handleConfirmRemoveRepo(repo)}
                              >
                                {isBusy ? "Removing…" : "Confirm Remove"}
                                <span className="visually-hidden">
                                  {" "}
                                  {repo.owner}/{repo.repo}
                                </span>
                              </Button>
                              <Button
                                type="button"
                                size="sm"
                                disabled={isBusy}
                                onClick={() => {
                                  pendingRepoFocusRef.current = {
                                    repoId: repo.id,
                                    target: "remove",
                                  };
                                  setConfirmRemoveRepoId(null);
                                }}
                              >
                                Cancel
                              </Button>
                            </div>
                          ) : (
                            <Button
                              ref={(el) => {
                                if (el) {
                                  removeButtonRefs.current.set(repo.id, el);
                                } else {
                                  removeButtonRefs.current.delete(repo.id);
                                }
                              }}
                              type="button"
                              size="sm"
                              variant="danger"
                              disabled={isBusy}
                              onClick={() => {
                                pendingRepoFocusRef.current = {
                                  repoId: repo.id,
                                  target: "confirm",
                                };
                                setConfirmRemoveRepoId(repo.id);
                              }}
                            >
                              Remove{" "}
                              <span className="visually-hidden">
                                {repo.owner}/{repo.repo}
                              </span>
                            </Button>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </section>
          )}

          <div className="settings-subsection">
            <h3 id={addRepoHeadingId}>Add Repository</h3>
            <form
              aria-labelledby={addRepoHeadingId}
              className="settings-form"
              onSubmit={handleAddRepo}
              noValidate
            >
              {addRepoError ? (
                <div className="status-banner" data-tone="error" role="alert">
                  <span>{addRepoError}</span>
                </div>
              ) : null}

              <div className="form-grid">
                <Field name="owner" invalid={ownerInvalid ? true : undefined}>
                  <FieldLabel>
                    Owner <span aria-hidden="true">*</span>
                  </FieldLabel>
                  <TextInput
                    ref={ownerInputRef}
                    type="text"
                    required
                    autoCorrect="off"
                    autoCapitalize="none"
                    spellCheck={false}
                    value={owner}
                    onBlur={() => setOwnerTouched(true)}
                    onValueChange={(val) => {
                      setOwner(val);
                      if (addRepoError) {
                        setAddRepoError(null);
                      }
                    }}
                    placeholder="acme"
                  />
                  {ownerInvalid ? (
                    <FieldError match>Enter the repository owner or organization.</FieldError>
                  ) : null}
                </Field>

                <Field name="repo" invalid={repoInvalid ? true : undefined}>
                  <FieldLabel>
                    Repository <span aria-hidden="true">*</span>
                  </FieldLabel>
                  <TextInput
                    ref={repoInputRef}
                    type="text"
                    required
                    autoCorrect="off"
                    autoCapitalize="none"
                    spellCheck={false}
                    value={repoName}
                    onBlur={() => setRepoTouched(true)}
                    onValueChange={(val) => {
                      setRepoName(val);
                      if (addRepoError) {
                        setAddRepoError(null);
                      }
                    }}
                    placeholder="projectz"
                  />
                  {repoInvalid ? <FieldError match>Enter the repository name.</FieldError> : null}
                </Field>

                <Field name="defaultBranch" invalid={branchInvalid ? true : undefined}>
                  <FieldLabel>Default Branch</FieldLabel>
                  <TextInput
                    ref={branchInputRef}
                    type="text"
                    autoCorrect="off"
                    autoCapitalize="none"
                    spellCheck={false}
                    value={defaultBranch}
                    onBlur={() => setBranchTouched(true)}
                    onValueChange={(val) => {
                      setDefaultBranch(val);
                      if (addRepoError) {
                        setAddRepoError(null);
                      }
                    }}
                    placeholder="main"
                  />
                  {branchInvalid ? (
                    <FieldError match>Default branch must not be empty.</FieldError>
                  ) : null}
                </Field>

                <Field name="installationId" invalid={repoInstallInvalid ? true : undefined}>
                  <FieldLabel>Installation ID</FieldLabel>
                  <TextInput
                    ref={repoInstallInputRef}
                    type="text"
                    inputMode="numeric"
                    autoCorrect="off"
                    autoCapitalize="none"
                    spellCheck={false}
                    value={repoInstallationId}
                    onBlur={() => setRepoInstallTouched(true)}
                    onValueChange={(val) => {
                      setRepoInstallationId(val);
                      if (addRepoError) {
                        setAddRepoError(null);
                      }
                    }}
                    placeholder="0"
                  />
                  {repoInstallInvalid ? (
                    <FieldError match>{parsedRepoInstall.error}</FieldError>
                  ) : null}
                </Field>
              </div>

              <CheckboxRow
                name="autoMergeEnabled"
                checked={autoMergeEnabled}
                onCheckedChange={setAutoMergeEnabled}
              >
                Enable auto-merge when CI passes
              </CheckboxRow>

              <div className="settings-form-actions">
                <Button type="submit" variant="primary" disabled={addingRepo}>
                  {addingRepo ? "Adding…" : "Add Repository"}
                </Button>
              </div>
            </form>
          </div>
        </section>
      </div>
    </section>
  );
}
