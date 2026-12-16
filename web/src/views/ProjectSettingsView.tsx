import type { JSX } from "@solidjs/web";
import {
  createEffect,
  createMemo,
  createSignal,
  createUniqueId,
  For,
  onCleanup,
  Show,
  untrack,
} from "solid-js";
import {
  type ActiveVcsProviderId,
  createProjectRepository,
  deleteProjectRepository,
  formatProviderDisplayName,
  type ProjectRecord,
  type ProjectRepositoryRecord,
  type ProjectVcsSettings,
  testProjectVcsConnection,
  type UpdateProjectVcsSettingsPayload,
  updateProjectRepository,
  updateProjectVcsSettings,
  type VcsConnectionTestResult,
  type VcsMergeMethod,
  type VcsProviderId,
  type VcsProviderMetadata,
} from "../api";
import {
  BANNER_TONE_CLASSES,
  getProviderPillClass,
  PILL_BASE,
  PILL_NEUTRAL,
  STATUS_PILL_CLASSES,
} from "../components/StatusBadge";
import { Button } from "../components/ui/Button";
import { cx } from "../components/ui/classes";
import {
  CheckboxRow,
  Field,
  FieldDescription,
  FieldError,
  FieldLabel,
  INPUT_BASE_CLASS,
  TextArea,
  TextInput,
} from "../components/ui/Field";
import {
  AlertCircle,
  AlertTriangle,
  CheckCircle2,
  Copy,
  Eye,
  EyeOff,
  PlugZap,
  Plus,
  Trash2,
} from "../components/ui/icons";
import { Select, type SelectOption } from "../components/ui/Select";
import { toast } from "../components/ui/Toast";
import { copyTextToClipboard } from "../lib/clipboard";
import { buildVcsSyncKey } from "../lib/vcsSettingsSync";

export { buildVcsSyncKey };

export interface ProjectSettingsViewProps {
  project: ProjectRecord;
  vcsSettings: ProjectVcsSettings;
  vcsProviders: readonly VcsProviderMetadata[];
  repositories: readonly ProjectRepositoryRecord[];
  onMutated: (message: string) => Promise<void> | void;
  initialSelectedProvider?: VcsProviderId;
}

const DEFAULT_GITHUB_API_BASE_URL = "https://api.github.com";
const DEFAULT_GITLAB_API_BASE_URL = "https://gitlab.com/api/v4";
const DEFAULT_GITEA_API_BASE_URL = "https://gitea.com/api/v1";
const DEFAULT_FORGEJO_API_BASE_URL = "https://codeberg.org/api/v1";

const DEFAULT_API_BASE_URLS: Record<ActiveVcsProviderId, string> = {
  github: DEFAULT_GITHUB_API_BASE_URL,
  gitlab: DEFAULT_GITLAB_API_BASE_URL,
  gitea: DEFAULT_GITEA_API_BASE_URL,
  forgejo: DEFAULT_FORGEJO_API_BASE_URL,
};

const DEFAULT_VCS_PROVIDERS: readonly VcsProviderMetadata[] = [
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

const MERGE_METHOD_OPTIONS: readonly SelectOption[] = [
  { value: "SQUASH", label: "Squash & Merge (SQUASH)" },
  { value: "MERGE", label: "Merge Commit (MERGE)" },
  { value: "REBASE", label: "Rebase (REBASE)" },
];

const WEBHOOK_EVENT_HINTS: Record<ActiveVcsProviderId, readonly string[]> = {
  github: ["pull_request", "check_run", "check_suite", "pull_request_review", "issue_comment"],
  gitlab: ["Merge request events", "Pipeline events", "Comments"],
  gitea: ["Pull request", "Pull request review", "Issue comment", "Commit status"],
  forgejo: ["Pull request", "Pull request review", "Issue comment", "Commit status"],
};

function generateHexSecret(byteLength = 32): string {
  const bytes = new Uint8Array(byteLength);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

function resolveWebhookUrl(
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

function validateApiBaseUrlInput(rawUrl: string, provider: ActiveVcsProviderId): string | null {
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

function parseNonNegativeIntInput(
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

function isActiveProviderId(value: string): value is ActiveVcsProviderId {
  return value === "github" || value === "gitlab" || value === "gitea" || value === "forgejo";
}

function isVcsMergeMethod(value: string): value is VcsMergeMethod {
  return value === "MERGE" || value === "SQUASH" || value === "REBASE";
}

function resolveDefaultRepoProvider(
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

function getInitialProviderFields(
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

interface SecretInputFieldProps {
  inputId: string;
  helpId: string;
  name: string;
  label: string;
  hasStored: boolean;
  value: string;
  onValueChange: (next: string) => void;
  show: boolean;
  onToggleShow: () => void;
  showAriaLabel: string;
  clear: boolean;
  onClearChange: (checked: boolean) => void;
  clearName: string;
  clearLabel: string;
  placeholder: string;
  helpText: string;
  extraAction?: JSX.Element;
}

function SecretInputField(props: SecretInputFieldProps) {
  return (
    <div class="flex flex-col gap-1.5">
      <div class="flex flex-wrap items-center justify-between gap-2">
        <label for={props.inputId} class="text-xs font-medium text-text-secondary">
          {props.label}
        </label>
        <span
          class={props.hasStored ? cx(PILL_BASE, STATUS_PILL_CLASSES.done) : PILL_NEUTRAL}
          data-status={props.hasStored ? "done" : undefined}
        >
          {props.hasStored ? "Configured" : "Not set"}
        </span>
      </div>
      <div class="flex flex-wrap items-center gap-2">
        <input
          id={props.inputId}
          name={props.name}
          type={props.show ? "text" : "password"}
          autocomplete="new-password"
          autocorrect="off"
          autocapitalize="none"
          spellcheck={false}
          value={props.value}
          disabled={props.clear}
          aria-describedby={props.helpId}
          placeholder={props.placeholder}
          onInput={(e) => {
            const val = e.currentTarget.value;
            props.onValueChange(val);
            if (val.length > 0 && props.clear) {
              props.onClearChange(false);
            }
          }}
          class={cx(INPUT_BASE_CLASS, "min-w-0 flex-1 font-mono")}
        />
        <Button
          type="button"
          size="sm"
          aria-controls={props.inputId}
          aria-label={props.showAriaLabel}
          onClick={() => props.onToggleShow()}
        >
          <Show when={props.show} fallback={<Eye class="size-3.5 shrink-0" aria-hidden="true" />}>
            <EyeOff class="size-3.5 shrink-0" aria-hidden="true" />
          </Show>
          <span>{props.show ? "Hide" : "Show"}</span>
        </Button>
        {props.extraAction}
      </div>
      <span id={props.helpId} class="text-xs leading-relaxed text-text-muted">
        {props.helpText}
      </span>
      <Show when={props.hasStored}>
        <CheckboxRow
          name={props.clearName}
          checked={props.clear}
          onCheckedChange={(checked) => {
            props.onClearChange(checked);
            if (checked) {
              props.onValueChange("");
            }
          }}
        >
          {props.clearLabel}
        </CheckboxRow>
      </Show>
    </div>
  );
}

/** Per-project settings view for configuring VCS integration and managing connected repositories. */
export function ProjectSettingsView(props: ProjectSettingsViewProps) {
  const pageHeadingId = createUniqueId();
  const vcsHeadingId = createUniqueId();
  const repoSectionHeadingId = createUniqueId();
  const reposCaptionId = createUniqueId();
  const addRepoHeadingId = createUniqueId();
  const webhookInputId = createUniqueId();
  const webhookHelpId = createUniqueId();
  const webhookSecretInputId = createUniqueId();
  const webhookSecretHelpId = createUniqueId();
  const accessTokenInputId = createUniqueId();
  const accessTokenHelpId = createUniqueId();
  const privateKeyInputId = createUniqueId();

  const providers = () =>
    props.vcsProviders.length > 0 ? props.vcsProviders : DEFAULT_VCS_PROVIDERS;
  const activeProviders = createMemo(() =>
    providers().filter(
      (item): item is VcsProviderMetadata & { id: ActiveVcsProviderId } => item.id !== "none"
    )
  );

  const serverSyncKey = createMemo(() => buildVcsSyncKey(props.project.id, props.vcsSettings));

  const [selectedProvider, setSelectedProvider] = createSignal<VcsProviderId>((prev) => {
    serverSyncKey();
    return prev === undefined
      ? untrack(() => props.initialSelectedProvider ?? props.vcsSettings.provider)
      : untrack(() => props.vcsSettings.provider);
  });
  const vcsFormKey = createMemo(() => `${serverSyncKey()}:${selectedProvider()}`);
  const providerFields = createMemo(() => {
    vcsFormKey();
    return getInitialProviderFields(
      untrack(selectedProvider),
      untrack(() => props.vcsSettings)
    );
  });

  const [providerEnabled, setProviderEnabled] = createSignal<boolean>(
    () => providerFields().enabled
  );
  const [appId, setAppId] = createSignal<string>(() => providerFields().appId);
  const [apiBaseUrl, setApiBaseUrl] = createSignal<string>(() => providerFields().apiBaseUrl);
  const [defaultInstallationId, setDefaultInstallationId] = createSignal<string>(
    () => providerFields().defaultInstallationId
  );
  const [mergeMethod, setMergeMethod] = createSignal<VcsMergeMethod>(
    () => providerFields().mergeMethod
  );

  const [webhookSecretInput, setWebhookSecretInput] = createSignal(() => {
    vcsFormKey();
    return "";
  });
  const [showWebhookSecret, setShowWebhookSecret] = createSignal(() => {
    vcsFormKey();
    return false;
  });
  const [clearWebhookSecret, setClearWebhookSecret] = createSignal(() => {
    vcsFormKey();
    return false;
  });

  const [accessTokenInput, setAccessTokenInput] = createSignal(() => {
    vcsFormKey();
    return "";
  });
  const [showAccessToken, setShowAccessToken] = createSignal(() => {
    vcsFormKey();
    return false;
  });
  const [clearAccessToken, setClearAccessToken] = createSignal(() => {
    vcsFormKey();
    return false;
  });

  const [privateKeyInput, setPrivateKeyInput] = createSignal(() => {
    vcsFormKey();
    return "";
  });
  const [clearPrivateKey, setClearPrivateKey] = createSignal(() => {
    vcsFormKey();
    return false;
  });

  const [apiBaseUrlTouched, setApiBaseUrlTouched] = createSignal(() => {
    vcsFormKey();
    return false;
  });
  const [defaultInstallTouched, setDefaultInstallTouched] = createSignal(() => {
    vcsFormKey();
    return false;
  });
  const [vcsError, setVcsError] = createSignal<string | null>(() => {
    vcsFormKey();
    return null;
  });
  const [savingVcs, setSavingVcs] = createSignal(false);
  const [testingVcs, setTestingVcs] = createSignal(false);
  const [testResult, setTestResult] = createSignal<VcsConnectionTestResult | null>(() => {
    vcsFormKey();
    return null;
  });
  const [generatedWebhookSecret, setGeneratedWebhookSecret] = createSignal<string | null>(() => {
    props.project.id;
    return null;
  });

  const [copyStatus, setCopyStatus] = createSignal(() => {
    props.project.id;
    return "";
  });
  const [copyState, setCopyState] = createSignal<"idle" | "copied" | "failed">(() => {
    props.project.id;
    return "idle" as const;
  });
  let copyTimer: number | null = null;
  let lastCopyAnnouncement = "";
  let lastGeneratedWebhookSecret: string | null = null;

  const [repoError, setRepoError] = createSignal<string | null>(() => {
    props.project.id;
    return null;
  });
  const [busyRepoId, setBusyRepoId] = createSignal<string | null>(null);
  const [confirmRemoveRepoId, setConfirmRemoveRepoId] = createSignal<string | null>(() => {
    props.project.id;
    return null;
  });

  const defaultRepoProvider = createMemo<ActiveVcsProviderId>(() =>
    resolveDefaultRepoProvider(selectedProvider(), props.vcsSettings)
  );
  const [repoProviderOverride, setRepoProviderOverride] = createSignal<ActiveVcsProviderId | null>(
    () => {
      props.project.id;
      return null;
    }
  );
  const repoProvider = () => repoProviderOverride() ?? defaultRepoProvider();
  const [owner, setOwner] = createSignal("");
  const [repoName, setRepoName] = createSignal("");
  const [defaultBranch, setDefaultBranch] = createSignal("main");
  const [repoInstallationId, setRepoInstallationId] = createSignal("0");
  const [autoMergeEnabled, setAutoMergeEnabled] = createSignal(false);
  const [ownerTouched, setOwnerTouched] = createSignal(false);
  const [repoTouched, setRepoTouched] = createSignal(false);
  const [branchTouched, setBranchTouched] = createSignal(false);
  const [repoInstallTouched, setRepoInstallTouched] = createSignal(false);
  const [addRepoError, setAddRepoError] = createSignal<string | null>(() => {
    props.project.id;
    return null;
  });
  const [addingRepo, setAddingRepo] = createSignal(false);

  let apiBaseUrlInputRef: HTMLInputElement | undefined;
  let defaultInstallInputRef: HTMLInputElement | undefined;
  let ownerInputRef: HTMLInputElement | undefined;
  let repoInputRef: HTMLInputElement | undefined;
  let branchInputRef: HTMLInputElement | undefined;
  let repoInstallInputRef: HTMLInputElement | undefined;
  const removeButtonRefs = new Map<string, HTMLButtonElement>();
  const confirmRemoveButtonRefs = new Map<string, HTMLButtonElement>();
  let pendingRepoFocus: {
    projectId: string;
    repoId: string;
    target: "confirm" | "remove";
  } | null = null;

  createEffect(confirmRemoveRepoId, (confirmId) => {
    if (!pendingRepoFocus) {
      return;
    }
    if (pendingRepoFocus.projectId !== untrack(() => props.project.id)) {
      pendingRepoFocus = null;
      return;
    }
    if (pendingRepoFocus.target === "confirm" && confirmId === pendingRepoFocus.repoId) {
      confirmRemoveButtonRefs.get(pendingRepoFocus.repoId)?.focus();
      pendingRepoFocus = null;
      return;
    }
    if (pendingRepoFocus.target === "remove" && confirmId === null) {
      removeButtonRefs.get(pendingRepoFocus.repoId)?.focus();
      pendingRepoFocus = null;
    }
  });

  onCleanup(() => {
    if (copyTimer !== null) {
      window.clearTimeout(copyTimer);
    }
  });

  const activeSavedSettings = createMemo(() => {
    const sel = selectedProvider();
    return sel !== "none" && props.vcsSettings.provider === sel ? props.vcsSettings : null;
  });

  const hasWebhookSecret = () => Boolean(activeSavedSettings()?.secretsStatus.hasWebhookSecret);
  const hasAccessToken = () => Boolean(activeSavedSettings()?.secretsStatus.hasAccessToken);
  const hasPrivateKey = () => {
    const saved = activeSavedSettings();
    return Boolean(saved?.provider === "github" && saved.secretsStatus.hasPrivateKey);
  };

  const resolvedWebhookUrl = createMemo(() =>
    resolveWebhookUrl(props.project.id, selectedProvider(), props.vcsSettings)
  );

  const apiBaseUrlValidationError = createMemo(() => {
    const sel = selectedProvider();
    return sel !== "none" ? validateApiBaseUrlInput(apiBaseUrl(), sel) : null;
  });
  const apiBaseUrlInvalid = () => apiBaseUrlTouched() && apiBaseUrlValidationError() !== null;

  const parsedDefaultInstall = createMemo(() =>
    parseNonNegativeIntInput(defaultInstallationId(), {
      emptyAsNull: true,
      fieldLabel: "Default Installation ID",
    })
  );
  const defaultInstallInvalid = () =>
    defaultInstallTouched() && parsedDefaultInstall().error !== null;

  const ownerInvalid = () => ownerTouched() && owner().trim().length === 0;
  const repoInvalid = () => repoTouched() && repoName().trim().length === 0;
  const branchInvalid = () => branchTouched() && defaultBranch().trim().length === 0;
  const parsedRepoInstall = createMemo(() =>
    parseNonNegativeIntInput(repoInstallationId(), {
      emptyAsNull: false,
      fieldLabel: "Installation ID",
    })
  );
  const repoInstallInvalid = () =>
    repoProvider() === "github" && repoInstallTouched() && parsedRepoInstall().error !== null;

  const clearTransientVcsFeedback = () => {
    if (vcsError()) {
      setVcsError(null);
    }
    if (testResult()) {
      setTestResult(null);
    }
  };

  const handleCopyWebhookUrl = async () => {
    if (copyTimer !== null) {
      window.clearTimeout(copyTimer);
      copyTimer = null;
    }

    const copied = await copyTextToClipboard(resolvedWebhookUrl());
    let message = copied ? "Copied" : "Copy failed";
    if (message === lastCopyAnnouncement) {
      message += "\u00A0";
    }
    lastCopyAnnouncement = message;
    setCopyState(copied ? "copied" : "failed");
    setCopyStatus(message);

    copyTimer = window.setTimeout(() => {
      setCopyStatus("");
      setCopyState("idle");
      copyTimer = null;
    }, 2000);
  };

  const handleGenerateWebhookSecret = () => {
    const secret = generateHexSecret(32);
    lastGeneratedWebhookSecret = secret;
    setClearWebhookSecret(false);
    setWebhookSecretInput(secret);
    setShowWebhookSecret(true);
    clearTransientVcsFeedback();
  };

  const handleTestConnection = async () => {
    setTestingVcs(true);
    setVcsError(null);
    setTestResult(null);
    try {
      const result = await testProjectVcsConnection(props.project.id);
      setTestResult(result);
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : "Connection test failed";
      const provider =
        props.vcsSettings.provider === "none" ? "github" : props.vcsSettings.provider;
      setTestResult({
        ok: false,
        provider,
        apiBaseUrl: apiBaseUrl().trim() || DEFAULT_API_BASE_URLS[provider],
        account: null,
        message,
      });
    } finally {
      setTestingVcs(false);
    }
  };

  const handleSaveVcs = async (event: SubmitEvent) => {
    event.preventDefault();
    setVcsError(null);
    setTestResult(null);
    setGeneratedWebhookSecret(null);

    const sel = selectedProvider();
    if (sel !== "none") {
      setApiBaseUrlTouched(true);
      const urlErr = apiBaseUrlValidationError();
      if (urlErr) {
        setVcsError(urlErr);
        apiBaseUrlInputRef?.focus();
        return;
      }
      if (sel === "github") {
        setDefaultInstallTouched(true);
        const installErr = parsedDefaultInstall().error;
        if (installErr) {
          setVcsError(installErr);
          defaultInstallInputRef?.focus();
          return;
        }
      }
    }

    const nextWebhookSecret = clearWebhookSecret()
      ? null
      : webhookSecretInput().trim().length > 0
        ? webhookSecretInput().trim()
        : undefined;
    const nextAccessToken = clearAccessToken()
      ? null
      : accessTokenInput().trim().length > 0
        ? accessTokenInput().trim()
        : undefined;

    let payload: UpdateProjectVcsSettingsPayload;
    switch (sel) {
      case "none":
        payload = { provider: "none" };
        break;
      case "github": {
        const trimmedAppId = appId().trim();
        const trimmedApiBaseUrl = apiBaseUrl().trim().replace(/\/+$/, "");
        const nextPrivateKeyPem = clearPrivateKey()
          ? null
          : privateKeyInput().trim().length > 0
            ? privateKeyInput().trim()
            : undefined;

        const secrets: {
          privateKeyPem?: string | null;
          accessToken?: string | null;
          webhookSecret?: string | null;
        } = {};
        if (nextPrivateKeyPem !== undefined) {
          secrets.privateKeyPem = nextPrivateKeyPem;
        }
        if (nextAccessToken !== undefined) {
          secrets.accessToken = nextAccessToken;
        }
        if (nextWebhookSecret !== undefined) {
          secrets.webhookSecret = nextWebhookSecret;
        }

        payload = {
          provider: "github",
          enabled: providerEnabled(),
          config: {
            apiBaseUrl: trimmedApiBaseUrl,
            appId: trimmedAppId.length > 0 ? trimmedAppId : null,
            defaultInstallationId: parsedDefaultInstall().value,
          },
          ...(Object.keys(secrets).length > 0 ? { secrets } : {}),
        };
        break;
      }
      case "gitlab":
      case "gitea":
      case "forgejo": {
        const trimmedApiBaseUrl = apiBaseUrl().trim().replace(/\/+$/, "");
        const secrets: {
          accessToken?: string | null;
          webhookSecret?: string | null;
        } = {};
        if (nextAccessToken !== undefined) {
          secrets.accessToken = nextAccessToken;
        }
        if (nextWebhookSecret !== undefined) {
          secrets.webhookSecret = nextWebhookSecret;
        }

        payload = {
          provider: sel,
          enabled: providerEnabled(),
          config: {
            apiBaseUrl: trimmedApiBaseUrl,
            mergeMethod: mergeMethod(),
          },
          ...(Object.keys(secrets).length > 0 ? { secrets } : {}),
        };
        break;
      }
      default: {
        const _exhaustive: never = sel;
        return _exhaustive;
      }
    }

    const generatedSecretCandidate =
      nextWebhookSecret && nextWebhookSecret === lastGeneratedWebhookSecret
        ? nextWebhookSecret
        : null;

    setSavingVcs(true);
    try {
      const response = await updateProjectVcsSettings(props.project.id, payload);
      const savedGeneratedSecret = response.generatedWebhookSecret ?? generatedSecretCandidate;
      lastGeneratedWebhookSecret = null;
      setWebhookSecretInput("");
      setAccessTokenInput("");
      setPrivateKeyInput("");
      setClearWebhookSecret(false);
      setClearAccessToken(false);
      setClearPrivateKey(false);
      await props.onMutated(`Updated VCS settings for ${props.project.key}`);
      if (savedGeneratedSecret) {
        setGeneratedWebhookSecret(savedGeneratedSecret);
      }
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
      await updateProjectRepository(props.project.id, repo.id, {
        autoMergeEnabled: nextEnabled,
      });
      await props.onMutated(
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
      await deleteProjectRepository(props.project.id, repo.id);
      setConfirmRemoveRepoId(null);
      await props.onMutated(`Removed repository ${repo.owner}/${repo.repo}`);
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : "Failed to remove repository";
      setRepoError(message);
      toast.error("Failed to remove repository", { description: message });
    } finally {
      setBusyRepoId(null);
    }
  };

  const handleAddRepo = async (event: SubmitEvent) => {
    event.preventDefault();
    setOwnerTouched(true);
    setRepoTouched(true);
    setBranchTouched(true);
    const curProvider = repoProvider();
    if (curProvider === "github") {
      setRepoInstallTouched(true);
    }
    setAddRepoError(null);

    const trimmedOwner = owner().trim();
    const trimmedRepo = repoName().trim();
    const trimmedBranch = defaultBranch().trim();

    if (trimmedOwner.length === 0) {
      setAddRepoError(
        curProvider === "gitlab"
          ? "Repository owner or group path is required."
          : "Repository owner is required."
      );
      ownerInputRef?.focus();
      return;
    }
    if (trimmedRepo.length === 0) {
      setAddRepoError("Repository name is required.");
      repoInputRef?.focus();
      return;
    }
    if (trimmedBranch.length === 0) {
      setAddRepoError("Default branch must not be empty.");
      branchInputRef?.focus();
      return;
    }
    const install = parsedRepoInstall();
    if (curProvider === "github" && (install.error || install.value === null)) {
      setAddRepoError(install.error ?? "Installation ID must be a non-negative integer.");
      repoInstallInputRef?.focus();
      return;
    }

    setAddingRepo(true);
    try {
      const created = await createProjectRepository(props.project.id, {
        provider: curProvider,
        owner: trimmedOwner,
        repo: trimmedRepo,
        defaultBranch: trimmedBranch,
        ...(curProvider === "github" && install.value !== null
          ? { installationId: install.value }
          : {}),
        autoMergeEnabled: autoMergeEnabled(),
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
      setRepoProviderOverride(null);
      await props.onMutated(`Connected repository ${created.owner}/${created.repo}`);
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : "Failed to add repository";
      setAddRepoError(message);
      toast.error("Failed to add repository", { description: message });
    } finally {
      setAddingRepo(false);
    }
  };

  const activeProvider = createMemo(() => {
    const sel = selectedProvider();
    return sel !== "none" ? sel : null;
  });

  const activeDisplayName = () => {
    const sel = selectedProvider();
    return sel !== "none" ? formatProviderDisplayName(sel) : "";
  };
  const canTestConnection = () =>
    selectedProvider() === props.vcsSettings.provider && props.vcsSettings.provider !== "none";
  const repoProviderOptions = createMemo<SelectOption[]>(() =>
    activeProviders().map((item) => ({
      value: item.id,
      label: item.displayName,
    }))
  );

  return (
    <section aria-labelledby={pageHeadingId} class="flex flex-col gap-5">
      <div class="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 id={pageHeadingId} class="m-0 text-xl font-semibold tracking-tight text-text-primary">
            Project Settings
          </h1>
          <p class="mt-0.5 mb-0 text-xs text-text-secondary">
            <span class="font-mono">{props.project.key}</span> · {props.project.name} — Configure
            VCS integration and connected repositories.
          </p>
        </div>
      </div>

      <div class="flex flex-col gap-5">
        <section
          class="flex flex-col gap-4 rounded-xl border border-border-subtle bg-surface p-5"
          aria-labelledby={vcsHeadingId}
        >
          <div class="flex flex-wrap items-center justify-between gap-2 border-b border-border-subtle pb-3">
            <h2 id={vcsHeadingId} class="m-0 text-base font-semibold text-text-primary">
              VCS Provider Configuration
            </h2>
            <Show when={props.vcsSettings.updatedAt}>
              {(updatedAt) => (
                <span class="text-xs text-text-muted">
                  Updated <time datetime={updatedAt()}>{formatUpdatedAt(updatedAt())}</time>
                </span>
              )}
            </Show>
          </div>

          <form
            aria-labelledby={vcsHeadingId}
            class="flex flex-col gap-4"
            onSubmit={handleSaveVcs}
            novalidate
          >
            <Show when={vcsError()}>
              {(err) => (
                <div
                  class={cx(
                    "flex items-center gap-2 rounded-lg border px-3.5 py-2.5 text-sm font-medium",
                    BANNER_TONE_CLASSES.error
                  )}
                  data-tone="error"
                  role="alert"
                >
                  <AlertCircle class="size-4 shrink-0" aria-hidden="true" />
                  <span>{err()}</span>
                </div>
              )}
            </Show>

            <Show when={generatedWebhookSecret()}>
              {(secret) => (
                <div
                  class={cx(
                    "flex flex-wrap items-center justify-between gap-2 rounded-lg border px-3.5 py-2.5 text-sm font-medium",
                    BANNER_TONE_CLASSES.success
                  )}
                  data-tone="success"
                  role="status"
                >
                  <div class="flex flex-wrap items-center gap-2">
                    <CheckCircle2 class="size-4 shrink-0" aria-hidden="true" />
                    <span>
                      Generated webhook secret (shown once):{" "}
                      <code class="rounded bg-surface px-1.5 py-0.5 font-mono text-xs text-text-primary">
                        {secret()}
                      </code>
                    </span>
                  </div>
                  <Button type="button" size="sm" onClick={() => setGeneratedWebhookSecret(null)}>
                    Dismiss
                  </Button>
                </div>
              )}
            </Show>

            <Show when={testResult()}>
              {(result) => (
                <div
                  class={cx(
                    "flex items-center gap-2 rounded-lg border px-3.5 py-2.5 text-sm font-medium",
                    result().ok ? BANNER_TONE_CLASSES.success : BANNER_TONE_CLASSES.error
                  )}
                  data-tone={result().ok ? "success" : "error"}
                  role={result().ok ? "status" : "alert"}
                >
                  <Show
                    when={result().ok}
                    fallback={<AlertCircle class="size-4 shrink-0" aria-hidden="true" />}
                  >
                    <CheckCircle2 class="size-4 shrink-0" aria-hidden="true" />
                  </Show>
                  <span>{result().message}</span>
                </div>
              )}
            </Show>

            <fieldset class="m-0 flex flex-col gap-2.5 border-0 p-0">
              <legend class="p-0 text-xs font-semibold text-text-primary">VCS Provider</legend>
              <div class="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-5">
                <For each={providers()}>
                  {(providerMeta) => {
                    const radioId = `vcs-provider-${props.project.id}-${providerMeta.id}`;
                    const isSelected = () => selectedProvider() === providerMeta.id;
                    return (
                      <label
                        for={radioId}
                        class={cx(
                          "flex cursor-pointer flex-col gap-2 rounded-lg border p-3.5 transition-colors forced-colors:data-[selected=true]:border-[Highlight] forced-colors:data-[selected=true]:outline-2 forced-colors:data-[selected=true]:-outline-offset-2 forced-colors:data-[selected=true]:outline-[Highlight]",
                          isSelected()
                            ? "border-accent bg-accent-soft/45"
                            : "border-border-subtle bg-canvas hover:border-border-strong"
                        )}
                        data-selected={isSelected() ? "true" : undefined}
                      >
                        <span class="flex items-center gap-2">
                          <input
                            id={radioId}
                            type="radio"
                            name="vcs-provider"
                            value={providerMeta.id}
                            checked={isSelected()}
                            onChange={() => {
                              lastGeneratedWebhookSecret = null;
                              setSelectedProvider(providerMeta.id);
                              setGeneratedWebhookSecret(null);
                            }}
                            class="size-4 accent-accent"
                          />
                          <span class="text-sm font-semibold text-text-primary">
                            {providerMeta.displayName}
                          </span>
                        </span>
                        <span class="text-xs leading-relaxed text-text-secondary">
                          {providerMeta.description}
                        </span>
                        <Show
                          when={
                            providerMeta.supportsWebhooks ||
                            providerMeta.supportsPrComments ||
                            providerMeta.supportsAutoMerge
                          }
                        >
                          <span class="mt-auto flex flex-wrap gap-1 pt-1">
                            <Show when={providerMeta.supportsWebhooks}>
                              <span class={PILL_NEUTRAL}>Webhooks</span>
                            </Show>
                            <Show when={providerMeta.supportsPrComments}>
                              <span class={PILL_NEUTRAL}>PR Comments</span>
                            </Show>
                            <Show when={providerMeta.supportsAutoMerge}>
                              <span class={PILL_NEUTRAL}>Auto-Merge</span>
                            </Show>
                          </span>
                        </Show>
                      </label>
                    );
                  }}
                </For>
              </div>
            </fieldset>

            <Show when={props.vcsSettings.provider !== "none" && selectedProvider() === "none"}>
              <div
                class={cx(
                  "flex items-start gap-2.5 rounded-lg border px-3.5 py-2.5 text-sm font-medium",
                  BANNER_TONE_CLASSES.warning
                )}
                data-tone="warning"
                role="status"
              >
                <AlertTriangle class="mt-0.5 size-4 shrink-0" aria-hidden="true" />
                <span>
                  Warning: Saving &quot;None (Disabled)&quot; disables VCS integration and
                  permanently clears stored configuration and encrypted secrets.
                </span>
              </div>
            </Show>

            <Show when={activeProvider()}>
              {(activeProvider) => (
                <div class="flex flex-col gap-4 rounded-lg border border-border-subtle bg-canvas p-4">
                  <CheckboxRow
                    name="providerEnabled"
                    checked={providerEnabled()}
                    onCheckedChange={(checked) => {
                      setProviderEnabled(checked);
                      clearTransientVcsFeedback();
                    }}
                  >
                    Enable {activeDisplayName()} integration
                  </CheckboxRow>

                  <div class="flex flex-col gap-1.5">
                    <label for={webhookInputId} class="text-xs font-medium text-text-secondary">
                      Project Webhook URL
                    </label>
                    <div class="flex flex-wrap items-center gap-2">
                      <input
                        id={webhookInputId}
                        name="webhookUrl"
                        type="url"
                        readonly
                        value={resolvedWebhookUrl()}
                        aria-describedby={webhookHelpId}
                        class={cx(INPUT_BASE_CLASS, "min-w-0 flex-1 font-mono text-xs")}
                      />
                      <Button
                        type="button"
                        size="sm"
                        data-copy-state={copyState() === "idle" ? undefined : copyState()}
                        onClick={() => void handleCopyWebhookUrl()}
                      >
                        <Copy class="size-3.5 shrink-0" aria-hidden="true" />
                        <span>Copy Webhook URL</span>
                      </Button>
                      <span
                        class={cx(
                          "text-xs font-medium",
                          copyState() === "copied"
                            ? "text-status-done-fg"
                            : copyState() === "failed"
                              ? "text-status-quarantine-fg"
                              : "text-text-muted"
                        )}
                        role="status"
                        data-state={copyState() === "idle" ? undefined : copyState()}
                      >
                        {copyStatus()}
                      </span>
                    </div>
                    <span id={webhookHelpId} class="text-xs leading-relaxed text-text-muted">
                      Subscribe to {activeDisplayName()} webhook events:{" "}
                      <For each={WEBHOOK_EVENT_HINTS[activeProvider()]}>
                        {(eventName, index) => (
                          <span>
                            {index() > 0 ? ", " : ""}
                            <code class="rounded bg-surface-muted px-1 py-0.5 font-mono text-[11px] text-text-primary">
                              {eventName}
                            </code>
                          </span>
                        )}
                      </For>
                      .
                    </span>
                  </div>

                  <SecretInputField
                    inputId={webhookSecretInputId}
                    helpId={webhookSecretHelpId}
                    name="webhookSecret"
                    label="Webhook Secret"
                    hasStored={hasWebhookSecret()}
                    value={webhookSecretInput()}
                    onValueChange={(val) => {
                      lastGeneratedWebhookSecret = null;
                      setWebhookSecretInput(val);
                      clearTransientVcsFeedback();
                    }}
                    show={showWebhookSecret()}
                    onToggleShow={() => setShowWebhookSecret((prev) => !prev)}
                    showAriaLabel={
                      showWebhookSecret() ? "Hide webhook secret" : "Show webhook secret"
                    }
                    clear={clearWebhookSecret()}
                    onClearChange={(checked) => {
                      if (checked) {
                        lastGeneratedWebhookSecret = null;
                      }
                      setClearWebhookSecret(checked);
                      clearTransientVcsFeedback();
                    }}
                    clearName="clearWebhookSecret"
                    clearLabel="Clear stored webhook secret"
                    placeholder={
                      hasWebhookSecret() ? "••••••••••••••••" : "Enter or generate secret"
                    }
                    helpText="Leave blank to keep existing secret."
                    extraAction={
                      <Button type="button" size="sm" onClick={handleGenerateWebhookSecret}>
                        Generate
                      </Button>
                    }
                  />

                  <Show
                    when={activeProvider() === "github"}
                    fallback={
                      <>
                        <div class="grid grid-cols-1 gap-3 sm:grid-cols-2">
                          <Field name="apiBaseUrl" invalid={apiBaseUrlInvalid() ? true : undefined}>
                            <FieldLabel>{activeDisplayName()} API Base URL</FieldLabel>
                            <TextInput
                              ref={(el) => {
                                apiBaseUrlInputRef = el;
                              }}
                              type="url"
                              autocorrect="off"
                              autocapitalize="none"
                              spellcheck={false}
                              value={apiBaseUrl()}
                              onBlur={() => setApiBaseUrlTouched(true)}
                              onValueChange={(val) => {
                                setApiBaseUrl(val);
                                clearTransientVcsFeedback();
                              }}
                              placeholder={DEFAULT_API_BASE_URLS[activeProvider()]}
                            />
                            <FieldDescription>
                              Defaults to {DEFAULT_API_BASE_URLS[activeProvider()]}. Self-hosted
                              URLs with custom base paths are supported.
                            </FieldDescription>
                            <Show when={apiBaseUrlInvalid() && apiBaseUrlValidationError()}>
                              {(err) => <FieldError match>{err()}</FieldError>}
                            </Show>
                          </Field>

                          <Field name="mergeMethod">
                            <FieldLabel>Merge Method</FieldLabel>
                            <Select
                              name="mergeMethod"
                              value={mergeMethod()}
                              onValueChange={(val) => {
                                if (isVcsMergeMethod(val)) {
                                  setMergeMethod(val);
                                  clearTransientVcsFeedback();
                                }
                              }}
                              options={MERGE_METHOD_OPTIONS}
                            />
                            <FieldDescription>
                              Preferred merge strategy used when auto-merge runs.
                            </FieldDescription>
                          </Field>
                        </div>

                        <SecretInputField
                          inputId={accessTokenInputId}
                          helpId={accessTokenHelpId}
                          name="accessToken"
                          label={`${activeDisplayName()} Access Token`}
                          hasStored={hasAccessToken()}
                          value={accessTokenInput()}
                          onValueChange={(val) => {
                            setAccessTokenInput(val);
                            clearTransientVcsFeedback();
                          }}
                          show={showAccessToken()}
                          onToggleShow={() => setShowAccessToken((prev) => !prev)}
                          showAriaLabel={
                            showAccessToken() ? "Hide access token" : "Show access token"
                          }
                          clear={clearAccessToken()}
                          onClearChange={(checked) => {
                            setClearAccessToken(checked);
                            clearTransientVcsFeedback();
                          }}
                          clearName="clearAccessToken"
                          clearLabel="Clear stored access token"
                          placeholder={
                            hasAccessToken() ? "••••••••••••••••" : "Enter API access token"
                          }
                          helpText="Leave blank to keep existing token. Required for posting PR/MR comments and auto-merge."
                        />
                      </>
                    }
                  >
                    <>
                      <div class="grid grid-cols-1 gap-3 sm:grid-cols-2">
                        <Field name="appId">
                          <FieldLabel>GitHub App ID</FieldLabel>
                          <TextInput
                            type="text"
                            inputmode="numeric"
                            autocorrect="off"
                            autocapitalize="none"
                            spellcheck={false}
                            value={appId()}
                            onValueChange={(val) => {
                              setAppId(val);
                              clearTransientVcsFeedback();
                            }}
                            placeholder="123456"
                          />
                          <FieldDescription>
                            Optional if using Personal Access Token or inbound webhooks only.
                          </FieldDescription>
                        </Field>

                        <Field
                          name="defaultInstallationId"
                          invalid={defaultInstallInvalid() ? true : undefined}
                        >
                          <FieldLabel>Default Installation ID</FieldLabel>
                          <TextInput
                            ref={(el) => {
                              defaultInstallInputRef = el;
                            }}
                            type="text"
                            inputmode="numeric"
                            autocorrect="off"
                            autocapitalize="none"
                            spellcheck={false}
                            value={defaultInstallationId()}
                            onBlur={() => setDefaultInstallTouched(true)}
                            onValueChange={(val) => {
                              setDefaultInstallationId(val);
                              clearTransientVcsFeedback();
                            }}
                            placeholder="Optional fallback ID"
                          />
                          <FieldDescription>
                            Optional fallback when repository installation ID is 0.
                          </FieldDescription>
                          <Show when={defaultInstallInvalid() && parsedDefaultInstall().error}>
                            {(err) => <FieldError match>{err()}</FieldError>}
                          </Show>
                        </Field>
                      </div>

                      <Field name="privateKeyPem">
                        <div class="flex flex-wrap items-center justify-between gap-2">
                          <FieldLabel for={privateKeyInputId}>
                            GitHub App Private Key (PEM)
                          </FieldLabel>
                          <span
                            class={
                              hasPrivateKey()
                                ? cx(PILL_BASE, STATUS_PILL_CLASSES.done)
                                : PILL_NEUTRAL
                            }
                            data-status={hasPrivateKey() ? "done" : undefined}
                          >
                            {hasPrivateKey() ? "Configured" : "Not set"}
                          </span>
                        </div>
                        <TextArea
                          id={privateKeyInputId}
                          class="font-mono"
                          rows={5}
                          spellcheck={false}
                          autocorrect="off"
                          autocapitalize="none"
                          value={privateKeyInput()}
                          disabled={clearPrivateKey()}
                          placeholder={
                            hasPrivateKey()
                              ? "Leave blank to keep existing private key"
                              : "-----BEGIN PRIVATE KEY-----\n..."
                          }
                          onValueChange={(val) => {
                            setPrivateKeyInput(val);
                            if (val.length > 0 && clearPrivateKey()) {
                              setClearPrivateKey(false);
                            }
                            clearTransientVcsFeedback();
                          }}
                        />
                        <FieldDescription>
                          Leave blank to keep existing private key. Required for GitHub App auth.
                        </FieldDescription>
                        <Show when={hasPrivateKey()}>
                          <CheckboxRow
                            name="clearPrivateKey"
                            checked={clearPrivateKey()}
                            onCheckedChange={(checked) => {
                              setClearPrivateKey(checked);
                              if (checked) {
                                setPrivateKeyInput("");
                              }
                              clearTransientVcsFeedback();
                            }}
                          >
                            Clear stored private key
                          </CheckboxRow>
                        </Show>
                      </Field>

                      <Field name="apiBaseUrl" invalid={apiBaseUrlInvalid() ? true : undefined}>
                        <FieldLabel>GitHub API Base URL</FieldLabel>
                        <TextInput
                          ref={(el) => {
                            apiBaseUrlInputRef = el;
                          }}
                          type="url"
                          autocorrect="off"
                          autocapitalize="none"
                          spellcheck={false}
                          value={apiBaseUrl()}
                          onBlur={() => setApiBaseUrlTouched(true)}
                          onValueChange={(val) => {
                            setApiBaseUrl(val);
                            clearTransientVcsFeedback();
                          }}
                          placeholder={DEFAULT_GITHUB_API_BASE_URL}
                        />
                        <FieldDescription>
                          Defaults to {DEFAULT_GITHUB_API_BASE_URL}.
                        </FieldDescription>
                        <Show when={apiBaseUrlInvalid() && apiBaseUrlValidationError()}>
                          {(err) => <FieldError match>{err()}</FieldError>}
                        </Show>
                      </Field>

                      <SecretInputField
                        inputId={accessTokenInputId}
                        helpId={accessTokenHelpId}
                        name="accessToken"
                        label="Personal Access Token (Optional)"
                        hasStored={hasAccessToken()}
                        value={accessTokenInput()}
                        onValueChange={(val) => {
                          setAccessTokenInput(val);
                          clearTransientVcsFeedback();
                        }}
                        show={showAccessToken()}
                        onToggleShow={() => setShowAccessToken((prev) => !prev)}
                        showAriaLabel={
                          showAccessToken() ? "Hide access token" : "Show access token"
                        }
                        clear={clearAccessToken()}
                        onClearChange={(checked) => {
                          setClearAccessToken(checked);
                          clearTransientVcsFeedback();
                        }}
                        clearName="clearAccessToken"
                        clearLabel="Clear stored access token"
                        placeholder={
                          hasAccessToken() ? "••••••••••••••••" : "github_pat_... or ghp_..."
                        }
                        helpText="Optional alternative or fallback to GitHub App credentials. Leave blank to keep existing token."
                      />
                    </>
                  </Show>
                </div>
              )}
            </Show>

            <div class="flex flex-wrap items-center gap-2 pt-1">
              <Button type="submit" variant="primary" disabled={savingVcs() || testingVcs()}>
                {savingVcs() ? "Saving…" : "Save VCS Settings"}
              </Button>
              <Show when={canTestConnection()}>
                <Button
                  type="button"
                  disabled={savingVcs() || testingVcs()}
                  onClick={() => void handleTestConnection()}
                >
                  <PlugZap class="size-3.5 shrink-0" aria-hidden="true" />
                  <span>{testingVcs() ? "Testing…" : "Test Connection"}</span>
                </Button>
              </Show>
            </div>
          </form>
        </section>

        <section
          class="flex flex-col gap-4 rounded-xl border border-border-subtle bg-surface p-5"
          aria-labelledby={repoSectionHeadingId}
        >
          <h2 id={repoSectionHeadingId} class="m-0 text-base font-semibold text-text-primary">
            Connected Repositories
          </h2>

          <Show when={repoError()}>
            {(err) => (
              <div
                class={cx(
                  "flex items-center gap-2 rounded-lg border px-3.5 py-2.5 text-sm font-medium",
                  BANNER_TONE_CLASSES.error
                )}
                data-tone="error"
                role="alert"
              >
                <AlertCircle class="size-4 shrink-0" aria-hidden="true" />
                <span>{err()}</span>
              </div>
            )}
          </Show>

          <Show
            when={props.repositories.length > 0}
            fallback={
              <p class="m-0 text-xs text-text-muted">
                No repositories connected to this project yet. Add one below to link pull requests
                and work items.
              </p>
            }
          >
            <section
              tabindex={0}
              aria-labelledby={reposCaptionId}
              class="overflow-x-auto rounded-lg border border-border-subtle"
            >
              <table class="w-full border-collapse text-left text-sm">
                <caption
                  id={reposCaptionId}
                  class="border-b border-border-subtle bg-surface-muted/40 px-4 py-2.5 text-left text-xs font-semibold text-text-secondary"
                >
                  Connected Repositories ({props.repositories.length})
                </caption>
                <thead>
                  <tr class="border-b border-border-subtle bg-surface-muted/60 text-xs font-semibold text-text-secondary">
                    <th scope="col" class="px-3.5 py-2.5">
                      Provider
                    </th>
                    <th scope="col" class="px-3.5 py-2.5">
                      Repository
                    </th>
                    <th scope="col" class="px-3.5 py-2.5">
                      Default Branch
                    </th>
                    <th scope="col" class="px-3.5 py-2.5">
                      Installation ID
                    </th>
                    <th scope="col" class="px-3.5 py-2.5">
                      Auto-Merge
                    </th>
                    <th scope="col" class="px-3.5 py-2.5">
                      Actions
                    </th>
                  </tr>
                </thead>
                <tbody class="divide-y divide-border-subtle">
                  <For each={props.repositories} keyed={(repo) => repo.id}>
                    {(repo) => {
                      const repoId = untrack(() => repo().id);
                      const isBusy = () => busyRepoId() === repoId;
                      const confirmingRemove = () => confirmRemoveRepoId() === repoId;
                      onCleanup(() => {
                        removeButtonRefs.delete(repoId);
                        confirmRemoveButtonRefs.delete(repoId);
                      });
                      return (
                        <tr class="transition-colors hover:bg-surface-muted/40">
                          <th scope="row" class="px-3.5 py-2.5 font-normal whitespace-nowrap">
                            <span
                              class={cx(PILL_BASE, getProviderPillClass(repo().provider))}
                              data-provider={repo().provider}
                            >
                              {getProviderDisplayName(repo().provider, providers())}
                            </span>
                          </th>
                          <td class="px-3.5 py-2.5 font-mono text-xs text-text-primary">
                            {repo().owner}/{repo().repo}
                          </td>
                          <td class="px-3.5 py-2.5 font-mono text-xs text-text-secondary">
                            {repo().defaultBranch}
                          </td>
                          <td class="px-3.5 py-2.5 font-mono text-xs tabular-nums text-text-secondary">
                            {repo().provider === "github" ? repo().installationId : "—"}
                          </td>
                          <td class="px-3.5 py-2.5 whitespace-nowrap">
                            <Button
                              type="button"
                              size="sm"
                              variant={repo().autoMergeEnabled ? "approve" : "default"}
                              aria-pressed={repo().autoMergeEnabled ? "true" : "false"}
                              aria-label={`Auto-merge for ${repo().owner}/${repo().repo}`}
                              disabled={isBusy()}
                              onClick={() => void handleToggleAutoMerge(repo())}
                            >
                              {repo().autoMergeEnabled ? "Enabled" : "Disabled"}
                            </Button>
                          </td>
                          <td class="px-3.5 py-2.5 whitespace-nowrap">
                            <Show
                              when={confirmingRemove()}
                              fallback={
                                <Button
                                  ref={(el) => {
                                    removeButtonRefs.set(repoId, el);
                                  }}
                                  type="button"
                                  size="sm"
                                  variant="danger"
                                  disabled={isBusy()}
                                  onClick={() => {
                                    pendingRepoFocus = {
                                      projectId: props.project.id,
                                      repoId,
                                      target: "confirm",
                                    };
                                    setConfirmRemoveRepoId(repoId);
                                  }}
                                >
                                  <Trash2 class="size-3.5 shrink-0" aria-hidden="true" />
                                  <span>
                                    Remove{" "}
                                    <span class="sr-only">
                                      {repo().owner}/{repo().repo}
                                    </span>
                                  </span>
                                </Button>
                              }
                            >
                              <div class="flex flex-wrap items-center gap-1.5">
                                <Button
                                  ref={(el) => {
                                    confirmRemoveButtonRefs.set(repoId, el);
                                  }}
                                  type="button"
                                  size="sm"
                                  variant="danger"
                                  disabled={isBusy()}
                                  onClick={() => void handleConfirmRemoveRepo(repo())}
                                >
                                  {isBusy() ? "Removing…" : "Confirm Remove"}
                                  <span class="sr-only">
                                    {" "}
                                    {repo().owner}/{repo().repo}
                                  </span>
                                </Button>
                                <Button
                                  type="button"
                                  size="sm"
                                  disabled={isBusy()}
                                  onClick={() => {
                                    pendingRepoFocus = {
                                      projectId: props.project.id,
                                      repoId,
                                      target: "remove",
                                    };
                                    setConfirmRemoveRepoId(null);
                                  }}
                                >
                                  Cancel
                                </Button>
                              </div>
                            </Show>
                          </td>
                        </tr>
                      );
                    }}
                  </For>
                </tbody>
              </table>
            </section>
          </Show>

          <div class="flex flex-col gap-3 border-t border-border-subtle pt-4">
            <h3 id={addRepoHeadingId} class="m-0 text-sm font-semibold text-text-primary">
              Add Repository
            </h3>
            <form
              aria-labelledby={addRepoHeadingId}
              class="flex flex-col gap-4"
              onSubmit={handleAddRepo}
              novalidate
            >
              <Show when={addRepoError()}>
                {(err) => (
                  <div
                    class={cx(
                      "flex items-center gap-2 rounded-lg border px-3.5 py-2.5 text-sm font-medium",
                      BANNER_TONE_CLASSES.error
                    )}
                    data-tone="error"
                    role="alert"
                  >
                    <AlertCircle class="size-4 shrink-0" aria-hidden="true" />
                    <span>{err()}</span>
                  </div>
                )}
              </Show>

              <div class="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
                <Field name="repoProvider">
                  <FieldLabel>Provider</FieldLabel>
                  <Select
                    name="repoProvider"
                    value={repoProvider()}
                    onValueChange={(val) => {
                      if (isActiveProviderId(val)) {
                        setRepoProviderOverride(val);
                        if (addRepoError()) {
                          setAddRepoError(null);
                        }
                      }
                    }}
                    options={repoProviderOptions()}
                  />
                </Field>

                <Field name="owner" invalid={ownerInvalid() ? true : undefined}>
                  <FieldLabel>
                    {repoProvider() === "gitlab" ? "Owner / Group Path" : "Owner"}{" "}
                    <span aria-hidden="true">*</span>
                  </FieldLabel>
                  <TextInput
                    ref={(el) => {
                      ownerInputRef = el;
                    }}
                    type="text"
                    required
                    autocorrect="off"
                    autocapitalize="none"
                    spellcheck={false}
                    value={owner()}
                    onBlur={() => setOwnerTouched(true)}
                    onValueChange={(val) => {
                      setOwner(val);
                      if (addRepoError()) {
                        setAddRepoError(null);
                      }
                    }}
                    placeholder={repoProvider() === "gitlab" ? "acme/platform" : "acme"}
                  />
                  <Show when={repoProvider() === "gitlab"}>
                    <FieldDescription>
                      Nested GitLab subgroups (for example, acme/platform/team) are supported.
                    </FieldDescription>
                  </Show>
                  <Show when={ownerInvalid()}>
                    <FieldError match>
                      {repoProvider() === "gitlab"
                        ? "Enter the repository owner or group path."
                        : "Enter the repository owner or organization."}
                    </FieldError>
                  </Show>
                </Field>

                <Field name="repo" invalid={repoInvalid() ? true : undefined}>
                  <FieldLabel>
                    Repository <span aria-hidden="true">*</span>
                  </FieldLabel>
                  <TextInput
                    ref={(el) => {
                      repoInputRef = el;
                    }}
                    type="text"
                    required
                    autocorrect="off"
                    autocapitalize="none"
                    spellcheck={false}
                    value={repoName()}
                    onBlur={() => setRepoTouched(true)}
                    onValueChange={(val) => {
                      setRepoName(val);
                      if (addRepoError()) {
                        setAddRepoError(null);
                      }
                    }}
                    placeholder="projectz"
                  />
                  <Show when={repoInvalid()}>
                    <FieldError match>Enter the repository name.</FieldError>
                  </Show>
                </Field>

                <Field name="defaultBranch" invalid={branchInvalid() ? true : undefined}>
                  <FieldLabel>Default Branch</FieldLabel>
                  <TextInput
                    ref={(el) => {
                      branchInputRef = el;
                    }}
                    type="text"
                    autocorrect="off"
                    autocapitalize="none"
                    spellcheck={false}
                    value={defaultBranch()}
                    onBlur={() => setBranchTouched(true)}
                    onValueChange={(val) => {
                      setDefaultBranch(val);
                      if (addRepoError()) {
                        setAddRepoError(null);
                      }
                    }}
                    placeholder="main"
                  />
                  <Show when={branchInvalid()}>
                    <FieldError match>Default branch must not be empty.</FieldError>
                  </Show>
                </Field>

                <Show when={repoProvider() === "github"}>
                  <Field name="installationId" invalid={repoInstallInvalid() ? true : undefined}>
                    <FieldLabel>Installation ID</FieldLabel>
                    <TextInput
                      ref={(el) => {
                        repoInstallInputRef = el;
                      }}
                      type="text"
                      inputmode="numeric"
                      autocorrect="off"
                      autocapitalize="none"
                      spellcheck={false}
                      value={repoInstallationId()}
                      onBlur={() => setRepoInstallTouched(true)}
                      onValueChange={(val) => {
                        setRepoInstallationId(val);
                        if (addRepoError()) {
                          setAddRepoError(null);
                        }
                      }}
                      placeholder="0"
                    />
                    <Show when={repoInstallInvalid() && parsedRepoInstall().error}>
                      {(err) => <FieldError match>{err()}</FieldError>}
                    </Show>
                  </Field>
                </Show>
              </div>

              <CheckboxRow
                name="autoMergeEnabled"
                checked={autoMergeEnabled()}
                onCheckedChange={setAutoMergeEnabled}
              >
                Enable auto-merge when CI passes
              </CheckboxRow>

              <div class="flex flex-wrap items-center gap-2 pt-1">
                <Button type="submit" variant="primary" disabled={addingRepo()}>
                  <Plus class="size-4 shrink-0" aria-hidden="true" />
                  <span>{addingRepo() ? "Adding…" : "Add Repository"}</span>
                </Button>
              </div>
            </form>
          </div>
        </section>
      </div>
    </section>
  );
}
