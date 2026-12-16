import { AlertCircle, AlertTriangle, CheckCircle2, Copy, Eye, EyeOff, Plus, PlugZap, Trash2 } from "lucide-react";
import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type ReactNode,
} from "react";
import {
  createProjectRepository,
  deleteProjectRepository,
  formatProviderDisplayName,
  testProjectVcsConnection,
  updateProjectRepository,
  updateProjectVcsSettings,
  type ActiveVcsProviderId,
  type ProjectRecord,
  type ProjectRepositoryRecord,
  type ProjectVcsSettings,
  type UpdateProjectVcsSettingsPayload,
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
import { Select, type SelectOption } from "../components/ui/Select";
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
  github: [
    "pull_request",
    "check_run",
    "check_suite",
    "pull_request_review",
    "issue_comment",
  ],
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

function validateApiBaseUrlInput(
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
  return (
    value === "github" ||
    value === "gitlab" ||
    value === "gitea" ||
    value === "forgejo"
  );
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
      apiBaseUrl:
        vcsSettings.config.apiBaseUrl || DEFAULT_API_BASE_URLS[vcsSettings.provider],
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
  extraAction?: ReactNode;
}

function SecretInputField({
  inputId,
  helpId,
  name,
  label,
  hasStored,
  value,
  onValueChange,
  show,
  onToggleShow,
  showAriaLabel,
  clear,
  onClearChange,
  clearName,
  clearLabel,
  placeholder,
  helpText,
  extraAction,
}: SecretInputFieldProps) {
  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <label htmlFor={inputId} className="text-xs font-medium text-text-secondary">
          {label}
        </label>
        <span
          className={
            hasStored ? cx(PILL_BASE, STATUS_PILL_CLASSES.done) : PILL_NEUTRAL
          }
          data-status={hasStored ? "done" : undefined}
        >
          {hasStored ? "Configured" : "Not set"}
        </span>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <input
          id={inputId}
          name={name}
          type={show ? "text" : "password"}
          autoComplete="new-password"
          autoCorrect="off"
          autoCapitalize="none"
          spellCheck={false}
          value={value}
          disabled={clear}
          aria-describedby={helpId}
          placeholder={placeholder}
          onChange={(e) => {
            onValueChange(e.target.value);
            if (e.target.value.length > 0 && clear) {
              onClearChange(false);
            }
          }}
          className={cx(INPUT_BASE_CLASS, "min-w-0 flex-1 font-mono")}
        />
        <Button
          type="button"
          size="sm"
          aria-controls={inputId}
          aria-label={showAriaLabel}
          onClick={onToggleShow}
        >
          {show ? (
            <EyeOff className="size-3.5 shrink-0" aria-hidden="true" />
          ) : (
            <Eye className="size-3.5 shrink-0" aria-hidden="true" />
          )}
          <span>{show ? "Hide" : "Show"}</span>
        </Button>
        {extraAction}
      </div>
      <span id={helpId} className="text-xs leading-relaxed text-text-muted">
        {helpText}
      </span>
      {hasStored ? (
        <CheckboxRow
          name={clearName}
          checked={clear}
          onCheckedChange={(checked) => {
            onClearChange(checked);
            if (checked) {
              onValueChange("");
            }
          }}
        >
          {clearLabel}
        </CheckboxRow>
      ) : null}
    </div>
  );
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
  const accessTokenInputId = useId();
  const accessTokenHelpId = useId();
  const privateKeyInputId = useId();

  const providers = vcsProviders.length > 0 ? vcsProviders : DEFAULT_VCS_PROVIDERS;
  const activeProviders = useMemo(
    () =>
      providers.filter(
        (item): item is VcsProviderMetadata & { id: ActiveVcsProviderId } =>
          item.id !== "none"
      ),
    [providers]
  );

  const serverSyncKey = useMemo(
    () => buildVcsSyncKey(project.id, vcsSettings),
    [project.id, vcsSettings]
  );

  const initialProvider = initialSelectedProvider ?? vcsSettings.provider;
  const initialFields = getInitialProviderFields(initialProvider, vcsSettings);

  const [selectedProvider, setSelectedProvider] = useState<VcsProviderId>(initialProvider);
  const [providerEnabled, setProviderEnabled] = useState<boolean>(initialFields.enabled);
  const [appId, setAppId] = useState<string>(initialFields.appId);
  const [apiBaseUrl, setApiBaseUrl] = useState<string>(initialFields.apiBaseUrl);
  const [defaultInstallationId, setDefaultInstallationId] = useState<string>(
    initialFields.defaultInstallationId
  );
  const [mergeMethod, setMergeMethod] = useState<VcsMergeMethod>(initialFields.mergeMethod);

  const [webhookSecretInput, setWebhookSecretInput] = useState("");
  const [showWebhookSecret, setShowWebhookSecret] = useState(false);
  const [clearWebhookSecret, setClearWebhookSecret] = useState(false);

  const [accessTokenInput, setAccessTokenInput] = useState("");
  const [showAccessToken, setShowAccessToken] = useState(false);
  const [clearAccessToken, setClearAccessToken] = useState(false);

  const [privateKeyInput, setPrivateKeyInput] = useState("");
  const [clearPrivateKey, setClearPrivateKey] = useState(false);

  const [apiBaseUrlTouched, setApiBaseUrlTouched] = useState(false);
  const [defaultInstallTouched, setDefaultInstallTouched] = useState(false);
  const [vcsError, setVcsError] = useState<string | null>(null);
  const [savingVcs, setSavingVcs] = useState(false);
  const [testingVcs, setTestingVcs] = useState(false);
  const [testResult, setTestResult] = useState<VcsConnectionTestResult | null>(null);
  const [generatedWebhookSecret, setGeneratedWebhookSecret] = useState<string | null>(null);

  const [copyStatus, setCopyStatus] = useState("");
  const [copyState, setCopyState] = useState<"idle" | "copied" | "failed">("idle");
  const copyTimerRef = useRef<number | null>(null);
  const lastCopyAnnouncementRef = useRef("");

  const [repoError, setRepoError] = useState<string | null>(null);
  const [busyRepoId, setBusyRepoId] = useState<string | null>(null);
  const [confirmRemoveRepoId, setConfirmRemoveRepoId] = useState<string | null>(null);

  const [repoProvider, setRepoProvider] = useState<ActiveVcsProviderId>(() =>
    resolveDefaultRepoProvider(initialProvider, vcsSettings)
  );
  const [repoProviderTouched, setRepoProviderTouched] = useState(false);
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

  const resetFormForProvider = useCallback(
    (nextProvider: VcsProviderId, latestSettings: ProjectVcsSettings) => {
      const nextFields = getInitialProviderFields(nextProvider, latestSettings);
      setProviderEnabled(nextFields.enabled);
      setAppId(nextFields.appId);
      setApiBaseUrl(nextFields.apiBaseUrl);
      setDefaultInstallationId(nextFields.defaultInstallationId);
      setMergeMethod(nextFields.mergeMethod);
      setWebhookSecretInput("");
      setShowWebhookSecret(false);
      setClearWebhookSecret(false);
      setAccessTokenInput("");
      setShowAccessToken(false);
      setClearAccessToken(false);
      setPrivateKeyInput("");
      setClearPrivateKey(false);
      setApiBaseUrlTouched(false);
      setDefaultInstallTouched(false);
      setVcsError(null);
      setTestResult(null);
    },
    []
  );

  useEffect(() => {
    if (prevSyncKeyRef.current === serverSyncKey) {
      return;
    }
    prevSyncKeyRef.current = serverSyncKey;
    setSelectedProvider(vcsSettings.provider);
    resetFormForProvider(vcsSettings.provider, vcsSettings);
  }, [serverSyncKey, vcsSettings, resetFormForProvider]);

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
    setGeneratedWebhookSecret(null);
    setRepoProviderTouched(false);
    setRepoProvider(resolveDefaultRepoProvider(vcsSettings.provider, vcsSettings));
  }, [project.id, vcsSettings]);

  useEffect(() => {
    if (!repoProviderTouched) {
      setRepoProvider(resolveDefaultRepoProvider(selectedProvider, vcsSettings));
    }
  }, [repoProviderTouched, selectedProvider, vcsSettings]);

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

  const activeSavedSettings =
    selectedProvider !== "none" && vcsSettings.provider === selectedProvider
      ? vcsSettings
      : null;

  const hasWebhookSecret = Boolean(activeSavedSettings?.secretsStatus.hasWebhookSecret);
  const hasAccessToken = Boolean(activeSavedSettings?.secretsStatus.hasAccessToken);
  const hasPrivateKey =
    activeSavedSettings?.provider === "github" &&
    activeSavedSettings.secretsStatus.hasPrivateKey;

  const resolvedWebhookUrl = useMemo(
    () => resolveWebhookUrl(project.id, selectedProvider, vcsSettings),
    [project.id, selectedProvider, vcsSettings]
  );

  const apiBaseUrlValidationError =
    selectedProvider !== "none"
      ? validateApiBaseUrlInput(apiBaseUrl, selectedProvider)
      : null;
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
  const repoInstallInvalid =
    repoProvider === "github" && repoInstallTouched && parsedRepoInstall.error !== null;

  const clearTransientVcsFeedback = () => {
    if (vcsError) {
      setVcsError(null);
    }
    if (testResult) {
      setTestResult(null);
    }
  };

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
    clearTransientVcsFeedback();
  };

  const handleTestConnection = async () => {
    setTestingVcs(true);
    setVcsError(null);
    setTestResult(null);
    try {
      const result = await testProjectVcsConnection(project.id);
      setTestResult(result);
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : "Connection test failed";
      const provider = vcsSettings.provider === "none" ? "github" : vcsSettings.provider;
      setTestResult({
        ok: false,
        provider,
        apiBaseUrl: apiBaseUrl.trim() || DEFAULT_API_BASE_URLS[provider],
        account: null,
        message,
      });
    } finally {
      setTestingVcs(false);
    }
  };

  const handleSaveVcs = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setVcsError(null);
    setTestResult(null);
    setGeneratedWebhookSecret(null);

    if (selectedProvider !== "none") {
      setApiBaseUrlTouched(true);
      if (apiBaseUrlValidationError) {
        setVcsError(apiBaseUrlValidationError);
        apiBaseUrlInputRef.current?.focus();
        return;
      }
      if (selectedProvider === "github") {
        setDefaultInstallTouched(true);
        if (parsedDefaultInstall.error) {
          setVcsError(parsedDefaultInstall.error);
          defaultInstallInputRef.current?.focus();
          return;
        }
      }
    }

    const nextWebhookSecret = clearWebhookSecret
      ? null
      : webhookSecretInput.trim().length > 0
        ? webhookSecretInput.trim()
        : undefined;
    const nextAccessToken = clearAccessToken
      ? null
      : accessTokenInput.trim().length > 0
        ? accessTokenInput.trim()
        : undefined;

    let payload: UpdateProjectVcsSettingsPayload;
    switch (selectedProvider) {
      case "none":
        payload = { provider: "none" };
        break;
      case "github": {
        const trimmedAppId = appId.trim();
        const trimmedApiBaseUrl = apiBaseUrl.trim().replace(/\/+$/, "");
        const nextPrivateKeyPem = clearPrivateKey
          ? null
          : privateKeyInput.trim().length > 0
            ? privateKeyInput.trim()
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
          enabled: providerEnabled,
          config: {
            apiBaseUrl: trimmedApiBaseUrl,
            appId: trimmedAppId.length > 0 ? trimmedAppId : null,
            defaultInstallationId: parsedDefaultInstall.value,
          },
          ...(Object.keys(secrets).length > 0 ? { secrets } : {}),
        };
        break;
      }
      case "gitlab":
      case "gitea":
      case "forgejo": {
        const trimmedApiBaseUrl = apiBaseUrl.trim().replace(/\/+$/, "");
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
          provider: selectedProvider,
          enabled: providerEnabled,
          config: {
            apiBaseUrl: trimmedApiBaseUrl,
            mergeMethod,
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
      const response = await updateProjectVcsSettings(project.id, payload);
      setWebhookSecretInput("");
      setAccessTokenInput("");
      setPrivateKeyInput("");
      setClearWebhookSecret(false);
      setClearAccessToken(false);
      setClearPrivateKey(false);
      await onMutated(`Updated VCS settings for ${project.key}`);
      if (response.generatedWebhookSecret) {
        setGeneratedWebhookSecret(response.generatedWebhookSecret);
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
    if (repoProvider === "github") {
      setRepoInstallTouched(true);
    }
    setAddRepoError(null);

    const trimmedOwner = owner.trim();
    const trimmedRepo = repoName.trim();
    const trimmedBranch = defaultBranch.trim();

    if (trimmedOwner.length === 0) {
      setAddRepoError(
        repoProvider === "gitlab"
          ? "Repository owner or group path is required."
          : "Repository owner is required."
      );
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
    if (repoProvider === "github" && (parsedRepoInstall.error || parsedRepoInstall.value === null)) {
      setAddRepoError(
        parsedRepoInstall.error ?? "Installation ID must be a non-negative integer."
      );
      repoInstallInputRef.current?.focus();
      return;
    }

    setAddingRepo(true);
    try {
      const created = await createProjectRepository(project.id, {
        provider: repoProvider,
        owner: trimmedOwner,
        repo: trimmedRepo,
        defaultBranch: trimmedBranch,
        ...(repoProvider === "github" && parsedRepoInstall.value !== null
          ? { installationId: parsedRepoInstall.value }
          : {}),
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
      setRepoProviderTouched(false);
      await onMutated(`Connected repository ${created.owner}/${created.repo}`);
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : "Failed to add repository";
      setAddRepoError(message);
      toast.error("Failed to add repository", { description: message });
    } finally {
      setAddingRepo(false);
    }
  };

  const activeDisplayName =
    selectedProvider !== "none" ? formatProviderDisplayName(selectedProvider) : "";
  const canTestConnection =
    selectedProvider === vcsSettings.provider && vcsSettings.provider !== "none";
  const repoProviderOptions: SelectOption[] = activeProviders.map((item) => ({
    value: item.id,
    label: item.displayName,
  }));

  return (
    <section aria-labelledby={pageHeadingId} className="flex flex-col gap-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1
            id={pageHeadingId}
            className="m-0 text-xl font-semibold tracking-tight text-text-primary"
          >
            Project Settings
          </h1>
          <p className="mt-0.5 mb-0 text-xs text-text-secondary">
            <span className="font-mono">{project.key}</span> · {project.name} — Configure VCS
            integration and connected repositories.
          </p>
        </div>
      </div>

      <div className="flex flex-col gap-5">
        <section
          className="flex flex-col gap-4 rounded-xl border border-border-subtle bg-surface p-5"
          aria-labelledby={vcsHeadingId}
        >
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border-subtle pb-3">
            <h2 id={vcsHeadingId} className="m-0 text-base font-semibold text-text-primary">
              VCS Provider Configuration
            </h2>
            {vcsSettings.updatedAt ? (
              <span className="text-xs text-text-muted">
                Updated{" "}
                <time dateTime={vcsSettings.updatedAt}>
                  {formatUpdatedAt(vcsSettings.updatedAt)}
                </time>
              </span>
            ) : null}
          </div>

          <form
            aria-labelledby={vcsHeadingId}
            className="flex flex-col gap-4"
            onSubmit={handleSaveVcs}
            noValidate
          >
            {vcsError ? (
              <div
                className={cx(
                  "flex items-center gap-2 rounded-lg border px-3.5 py-2.5 text-sm font-medium",
                  BANNER_TONE_CLASSES.error
                )}
                data-tone="error"
                role="alert"
              >
                <AlertCircle className="size-4 shrink-0" aria-hidden="true" />
                <span>{vcsError}</span>
              </div>
            ) : null}

            {generatedWebhookSecret ? (
              <div
                className={cx(
                  "flex flex-wrap items-center justify-between gap-2 rounded-lg border px-3.5 py-2.5 text-sm font-medium",
                  BANNER_TONE_CLASSES.success
                )}
                data-tone="success"
                role="status"
              >
                <div className="flex flex-wrap items-center gap-2">
                  <CheckCircle2 className="size-4 shrink-0" aria-hidden="true" />
                  <span>
                    Generated webhook secret (shown once):{" "}
                    <code className="rounded bg-surface px-1.5 py-0.5 font-mono text-xs text-text-primary">
                      {generatedWebhookSecret}
                    </code>
                  </span>
                </div>
                <Button
                  type="button"
                  size="sm"
                  onClick={() => setGeneratedWebhookSecret(null)}
                >
                  Dismiss
                </Button>
              </div>
            ) : null}

            {testResult ? (
              <div
                className={cx(
                  "flex items-center gap-2 rounded-lg border px-3.5 py-2.5 text-sm font-medium",
                  testResult.ok ? BANNER_TONE_CLASSES.success : BANNER_TONE_CLASSES.error
                )}
                data-tone={testResult.ok ? "success" : "error"}
                role={testResult.ok ? "status" : "alert"}
              >
                {testResult.ok ? (
                  <CheckCircle2 className="size-4 shrink-0" aria-hidden="true" />
                ) : (
                  <AlertCircle className="size-4 shrink-0" aria-hidden="true" />
                )}
                <span>{testResult.message}</span>
              </div>
            ) : null}

            <fieldset className="m-0 flex flex-col gap-2.5 border-0 p-0">
              <legend className="p-0 text-xs font-semibold text-text-primary">
                VCS Provider
              </legend>
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-5">
                {providers.map((providerMeta) => {
                  const radioId = `vcs-provider-${project.id}-${providerMeta.id}`;
                  const isSelected = selectedProvider === providerMeta.id;
                  return (
                    <label
                      key={providerMeta.id}
                      htmlFor={radioId}
                      className={cx(
                        "flex cursor-pointer flex-col gap-2 rounded-lg border p-3.5 transition-colors forced-colors:data-[selected=true]:border-[Highlight] forced-colors:data-[selected=true]:outline-2 forced-colors:data-[selected=true]:-outline-offset-2 forced-colors:data-[selected=true]:outline-[Highlight]",
                        isSelected
                          ? "border-accent bg-accent-soft/45"
                          : "border-border-subtle bg-canvas hover:border-border-strong"
                      )}
                      data-selected={isSelected ? "true" : undefined}
                    >
                      <span className="flex items-center gap-2">
                        <input
                          id={radioId}
                          type="radio"
                          name="vcs-provider"
                          value={providerMeta.id}
                          checked={isSelected}
                          onChange={() => {
                            setSelectedProvider(providerMeta.id);
                            setGeneratedWebhookSecret(null);
                            resetFormForProvider(providerMeta.id, vcsSettings);
                          }}
                          className="size-4 accent-accent"
                        />
                        <span className="text-sm font-semibold text-text-primary">
                          {providerMeta.displayName}
                        </span>
                      </span>
                      <span className="text-xs leading-relaxed text-text-secondary">
                        {providerMeta.description}
                      </span>
                      {providerMeta.supportsWebhooks ||
                      providerMeta.supportsPrComments ||
                      providerMeta.supportsAutoMerge ? (
                        <span className="mt-auto flex flex-wrap gap-1 pt-1">
                          {providerMeta.supportsWebhooks ? (
                            <span className={PILL_NEUTRAL}>Webhooks</span>
                          ) : null}
                          {providerMeta.supportsPrComments ? (
                            <span className={PILL_NEUTRAL}>PR Comments</span>
                          ) : null}
                          {providerMeta.supportsAutoMerge ? (
                            <span className={PILL_NEUTRAL}>Auto-Merge</span>
                          ) : null}
                        </span>
                      ) : null}
                    </label>
                  );
                })}
              </div>
            </fieldset>

            {vcsSettings.provider !== "none" && selectedProvider === "none" ? (
              <div
                className={cx(
                  "flex items-start gap-2.5 rounded-lg border px-3.5 py-2.5 text-sm font-medium",
                  BANNER_TONE_CLASSES.warning
                )}
                data-tone="warning"
                role="status"
              >
                <AlertTriangle className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
                <span>
                  Warning: Saving &quot;None (Disabled)&quot; disables VCS integration and
                  permanently clears stored configuration and encrypted secrets.
                </span>
              </div>
            ) : null}

            {selectedProvider !== "none" ? (
              <div className="flex flex-col gap-4 rounded-lg border border-border-subtle bg-canvas p-4">
                <CheckboxRow
                  name="providerEnabled"
                  checked={providerEnabled}
                  onCheckedChange={(checked) => {
                    setProviderEnabled(checked);
                    clearTransientVcsFeedback();
                  }}
                >
                  Enable {activeDisplayName} integration
                </CheckboxRow>

                <div className="flex flex-col gap-1.5">
                  <label htmlFor={webhookInputId} className="text-xs font-medium text-text-secondary">
                    Project Webhook URL
                  </label>
                  <div className="flex flex-wrap items-center gap-2">
                    <input
                      id={webhookInputId}
                      name="webhookUrl"
                      type="url"
                      readOnly
                      value={resolvedWebhookUrl}
                      aria-describedby={webhookHelpId}
                      className={cx(INPUT_BASE_CLASS, "min-w-0 flex-1 font-mono text-xs")}
                    />
                    <Button
                      type="button"
                      size="sm"
                      data-copy-state={copyState === "idle" ? undefined : copyState}
                      onClick={() => void handleCopyWebhookUrl()}
                    >
                      <Copy className="size-3.5 shrink-0" aria-hidden="true" />
                      <span>Copy Webhook URL</span>
                    </Button>
                    <span
                      className={cx(
                        "text-xs font-medium",
                        copyState === "copied"
                          ? "text-status-done-fg"
                          : copyState === "failed"
                            ? "text-status-quarantine-fg"
                            : "text-text-muted"
                      )}
                      role="status"
                      data-state={copyState === "idle" ? undefined : copyState}
                    >
                      {copyStatus}
                    </span>
                  </div>
                  <span id={webhookHelpId} className="text-xs leading-relaxed text-text-muted">
                    Subscribe to {activeDisplayName} webhook events:{" "}
                    {WEBHOOK_EVENT_HINTS[selectedProvider].map((eventName, index) => (
                      <span key={eventName}>
                        {index > 0 ? ", " : ""}
                        <code className="rounded bg-surface-muted px-1 py-0.5 font-mono text-[11px] text-text-primary">
                          {eventName}
                        </code>
                      </span>
                    ))}
                    .
                  </span>
                </div>

                <SecretInputField
                  inputId={webhookSecretInputId}
                  helpId={webhookSecretHelpId}
                  name="webhookSecret"
                  label="Webhook Secret"
                  hasStored={hasWebhookSecret}
                  value={webhookSecretInput}
                  onValueChange={(val) => {
                    setWebhookSecretInput(val);
                    clearTransientVcsFeedback();
                  }}
                  show={showWebhookSecret}
                  onToggleShow={() => setShowWebhookSecret((prev) => !prev)}
                  showAriaLabel={showWebhookSecret ? "Hide webhook secret" : "Show webhook secret"}
                  clear={clearWebhookSecret}
                  onClearChange={(checked) => {
                    setClearWebhookSecret(checked);
                    clearTransientVcsFeedback();
                  }}
                  clearName="clearWebhookSecret"
                  clearLabel="Clear stored webhook secret"
                  placeholder={hasWebhookSecret ? "••••••••••••••••" : "Enter or generate secret"}
                  helpText="Leave blank to keep existing secret."
                  extraAction={
                    <Button type="button" size="sm" onClick={handleGenerateWebhookSecret}>
                      Generate
                    </Button>
                  }
                />

                {selectedProvider === "github" ? (
                  <>
                    <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                      <Field name="appId">
                        <FieldLabel>GitHub App ID</FieldLabel>
                        <TextInput
                          type="text"
                          inputMode="numeric"
                          autoCorrect="off"
                          autoCapitalize="none"
                          spellCheck={false}
                          value={appId}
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
                            clearTransientVcsFeedback();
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
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <FieldLabel htmlFor={privateKeyInputId}>
                          GitHub App Private Key (PEM)
                        </FieldLabel>
                        <span
                          className={
                            hasPrivateKey ? cx(PILL_BASE, STATUS_PILL_CLASSES.done) : PILL_NEUTRAL
                          }
                          data-status={hasPrivateKey ? "done" : undefined}
                        >
                          {hasPrivateKey ? "Configured" : "Not set"}
                        </span>
                      </div>
                      <TextArea
                        id={privateKeyInputId}
                        className="font-mono"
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
                          clearTransientVcsFeedback();
                        }}
                      />
                      <FieldDescription>
                        Leave blank to keep existing private key. Required for GitHub App auth.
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
                            clearTransientVcsFeedback();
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
                          clearTransientVcsFeedback();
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

                    <SecretInputField
                      inputId={accessTokenInputId}
                      helpId={accessTokenHelpId}
                      name="accessToken"
                      label="Personal Access Token (Optional)"
                      hasStored={hasAccessToken}
                      value={accessTokenInput}
                      onValueChange={(val) => {
                        setAccessTokenInput(val);
                        clearTransientVcsFeedback();
                      }}
                      show={showAccessToken}
                      onToggleShow={() => setShowAccessToken((prev) => !prev)}
                      showAriaLabel={showAccessToken ? "Hide access token" : "Show access token"}
                      clear={clearAccessToken}
                      onClearChange={(checked) => {
                        setClearAccessToken(checked);
                        clearTransientVcsFeedback();
                      }}
                      clearName="clearAccessToken"
                      clearLabel="Clear stored access token"
                      placeholder={
                        hasAccessToken ? "••••••••••••••••" : "github_pat_... or ghp_..."
                      }
                      helpText="Optional alternative or fallback to GitHub App credentials. Leave blank to keep existing token."
                    />
                  </>
                ) : (
                  <>
                    <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                      <Field name="apiBaseUrl" invalid={apiBaseUrlInvalid ? true : undefined}>
                        <FieldLabel>{activeDisplayName} API Base URL</FieldLabel>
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
                            clearTransientVcsFeedback();
                          }}
                          placeholder={DEFAULT_API_BASE_URLS[selectedProvider]}
                        />
                        <FieldDescription>
                          Defaults to {DEFAULT_API_BASE_URLS[selectedProvider]}. Self-hosted URLs
                          with custom base paths are supported.
                        </FieldDescription>
                        {apiBaseUrlInvalid ? (
                          <FieldError match>{apiBaseUrlValidationError}</FieldError>
                        ) : null}
                      </Field>

                      <Field name="mergeMethod">
                        <FieldLabel>Merge Method</FieldLabel>
                        <Select
                          name="mergeMethod"
                          value={mergeMethod}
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
                      label={`${activeDisplayName} Access Token`}
                      hasStored={hasAccessToken}
                      value={accessTokenInput}
                      onValueChange={(val) => {
                        setAccessTokenInput(val);
                        clearTransientVcsFeedback();
                      }}
                      show={showAccessToken}
                      onToggleShow={() => setShowAccessToken((prev) => !prev)}
                      showAriaLabel={showAccessToken ? "Hide access token" : "Show access token"}
                      clear={clearAccessToken}
                      onClearChange={(checked) => {
                        setClearAccessToken(checked);
                        clearTransientVcsFeedback();
                      }}
                      clearName="clearAccessToken"
                      clearLabel="Clear stored access token"
                      placeholder={hasAccessToken ? "••••••••••••••••" : "Enter API access token"}
                      helpText="Leave blank to keep existing token. Required for posting PR/MR comments and auto-merge."
                    />
                  </>
                )}
              </div>
            ) : null}

            <div className="flex flex-wrap items-center gap-2 pt-1">
              <Button type="submit" variant="primary" disabled={savingVcs || testingVcs}>
                {savingVcs ? "Saving…" : "Save VCS Settings"}
              </Button>
              {canTestConnection ? (
                <Button
                  type="button"
                  disabled={savingVcs || testingVcs}
                  onClick={() => void handleTestConnection()}
                >
                  <PlugZap className="size-3.5 shrink-0" aria-hidden="true" />
                  <span>{testingVcs ? "Testing…" : "Test Connection"}</span>
                </Button>
              ) : null}
            </div>
          </form>
        </section>

        <section
          className="flex flex-col gap-4 rounded-xl border border-border-subtle bg-surface p-5"
          aria-labelledby={repoSectionHeadingId}
        >
          <h2 id={repoSectionHeadingId} className="m-0 text-base font-semibold text-text-primary">
            Connected Repositories
          </h2>

          {repoError ? (
            <div
              className={cx(
                "flex items-center gap-2 rounded-lg border px-3.5 py-2.5 text-sm font-medium",
                BANNER_TONE_CLASSES.error
              )}
              data-tone="error"
              role="alert"
            >
              <AlertCircle className="size-4 shrink-0" aria-hidden="true" />
              <span>{repoError}</span>
            </div>
          ) : null}

          {repositories.length === 0 ? (
            <p className="m-0 text-xs text-text-muted">
              No repositories connected to this project yet. Add one below to link pull requests
              and work items.
            </p>
          ) : (
            <section
              tabIndex={0}
              aria-labelledby={reposCaptionId}
              className="overflow-x-auto rounded-lg border border-border-subtle"
            >
              <table className="w-full border-collapse text-left text-sm">
                <caption
                  id={reposCaptionId}
                  className="border-b border-border-subtle bg-surface-muted/40 px-4 py-2.5 text-left text-xs font-semibold text-text-secondary"
                >
                  Connected Repositories ({repositories.length})
                </caption>
                <thead>
                  <tr className="border-b border-border-subtle bg-surface-muted/60 text-xs font-semibold text-text-secondary">
                    <th scope="col" className="px-3.5 py-2.5">
                      Provider
                    </th>
                    <th scope="col" className="px-3.5 py-2.5">
                      Repository
                    </th>
                    <th scope="col" className="px-3.5 py-2.5">
                      Default Branch
                    </th>
                    <th scope="col" className="px-3.5 py-2.5">
                      Installation ID
                    </th>
                    <th scope="col" className="px-3.5 py-2.5">
                      Auto-Merge
                    </th>
                    <th scope="col" className="px-3.5 py-2.5">
                      Actions
                    </th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border-subtle">
                  {repositories.map((repo) => {
                    const isBusy = busyRepoId === repo.id;
                    const confirmingRemove = confirmRemoveRepoId === repo.id;
                    return (
                      <tr key={repo.id} className="transition-colors hover:bg-surface-muted/40">
                        <th scope="row" className="px-3.5 py-2.5 font-normal whitespace-nowrap">
                          <span
                            className={cx(PILL_BASE, getProviderPillClass(repo.provider))}
                            data-provider={repo.provider}
                          >
                            {getProviderDisplayName(repo.provider, providers)}
                          </span>
                        </th>
                        <td className="px-3.5 py-2.5 font-mono text-xs text-text-primary">
                          {repo.owner}/{repo.repo}
                        </td>
                        <td className="px-3.5 py-2.5 font-mono text-xs text-text-secondary">
                          {repo.defaultBranch}
                        </td>
                        <td className="px-3.5 py-2.5 font-mono text-xs tabular-nums text-text-secondary">
                          {repo.provider === "github" ? repo.installationId : "—"}
                        </td>
                        <td className="px-3.5 py-2.5 whitespace-nowrap">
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
                        <td className="px-3.5 py-2.5 whitespace-nowrap">
                          {confirmingRemove ? (
                            <div className="flex flex-wrap items-center gap-1.5">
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
                                <span className="sr-only">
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
                              <Trash2 className="size-3.5 shrink-0" aria-hidden="true" />
                              <span>
                                Remove{" "}
                                <span className="sr-only">
                                  {repo.owner}/{repo.repo}
                                </span>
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

          <div className="flex flex-col gap-3 border-t border-border-subtle pt-4">
            <h3 id={addRepoHeadingId} className="m-0 text-sm font-semibold text-text-primary">
              Add Repository
            </h3>
            <form
              aria-labelledby={addRepoHeadingId}
              className="flex flex-col gap-4"
              onSubmit={handleAddRepo}
              noValidate
            >
              {addRepoError ? (
                <div
                  className={cx(
                    "flex items-center gap-2 rounded-lg border px-3.5 py-2.5 text-sm font-medium",
                    BANNER_TONE_CLASSES.error
                  )}
                  data-tone="error"
                  role="alert"
                >
                  <AlertCircle className="size-4 shrink-0" aria-hidden="true" />
                  <span>{addRepoError}</span>
                </div>
              ) : null}

              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
                <Field name="repoProvider">
                  <FieldLabel>Provider</FieldLabel>
                  <Select
                    name="repoProvider"
                    value={repoProvider}
                    onValueChange={(val) => {
                      if (isActiveProviderId(val)) {
                        setRepoProvider(val);
                        setRepoProviderTouched(true);
                        if (addRepoError) {
                          setAddRepoError(null);
                        }
                      }
                    }}
                    options={repoProviderOptions}
                  />
                </Field>

                <Field name="owner" invalid={ownerInvalid ? true : undefined}>
                  <FieldLabel>
                    {repoProvider === "gitlab" ? "Owner / Group Path" : "Owner"}{" "}
                    <span aria-hidden="true">*</span>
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
                    placeholder={repoProvider === "gitlab" ? "acme/platform" : "acme"}
                  />
                  {repoProvider === "gitlab" ? (
                    <FieldDescription>
                      Nested GitLab subgroups (for example, acme/platform/team) are supported.
                    </FieldDescription>
                  ) : null}
                  {ownerInvalid ? (
                    <FieldError match>
                      {repoProvider === "gitlab"
                        ? "Enter the repository owner or group path."
                        : "Enter the repository owner or organization."}
                    </FieldError>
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

                {repoProvider === "github" ? (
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
                ) : null}
              </div>

              <CheckboxRow
                name="autoMergeEnabled"
                checked={autoMergeEnabled}
                onCheckedChange={setAutoMergeEnabled}
              >
                Enable auto-merge when CI passes
              </CheckboxRow>

              <div className="flex flex-wrap items-center gap-2 pt-1">
                <Button type="submit" variant="primary" disabled={addingRepo}>
                  <Plus className="size-4 shrink-0" aria-hidden="true" />
                  <span>{addingRepo ? "Adding…" : "Add Repository"}</span>
                </Button>
              </div>
            </form>
          </div>
        </section>
      </div>
    </section>
  );
}
