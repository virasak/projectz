import { createMemo, createUniqueId, For, Show } from "solid-js";
import {
  formatProviderDisplayName,
  type ProjectRecord,
  type ProjectVcsSettings,
  testProjectVcsConnection,
  type UpdateProjectVcsSettingsPayload,
  updateProjectVcsSettings,
  type VcsConnectionTestResult,
  type VcsMergeMethod,
  type VcsProviderId,
  type VcsProviderMetadata,
} from "../../api";
import { createCopyFeedback } from "../../lib/clipboard";
import { createKeyedStore } from "../../lib/stores";
import { BANNER_TONE_CLASSES, PILL_BASE, PILL_NEUTRAL, STATUS_PILL_CLASSES } from "../StatusBadge";
import { Button } from "../ui/Button";
import { cx } from "../ui/classes";
import {
  CheckboxRow,
  Field,
  FieldDescription,
  FieldError,
  FieldLabel,
  INPUT_BASE_CLASS,
  TextArea,
  TextInput,
} from "../ui/Field";
import { AlertCircle, AlertTriangle, CheckCircle2, Copy, PlugZap } from "../ui/icons";
import { Select } from "../ui/Select";
import { toast } from "../ui/Toast";
import {
  DEFAULT_API_BASE_URLS,
  DEFAULT_GITHUB_API_BASE_URL,
  formatUpdatedAt,
  generateHexSecret,
  getInitialProviderFields,
  isVcsMergeMethod,
  MERGE_METHOD_OPTIONS,
  parseNonNegativeIntInput,
  resolveWebhookUrl,
  validateApiBaseUrlInput,
  WEBHOOK_EVENT_HINTS,
} from "./constants";
import { SecretInputField } from "./SecretInputField";

interface SecretFieldState {
  input: string;
  show: boolean;
  clear: boolean;
}

interface VcsFormState {
  enabled: boolean;
  appId: string;
  apiBaseUrl: string;
  defaultInstallationId: string;
  mergeMethod: VcsMergeMethod;
  webhookSecret: SecretFieldState;
  accessToken: SecretFieldState;
  privateKey: { input: string; clear: boolean };
  touched: { apiBaseUrl: boolean; defaultInstall: boolean };
  error: string | null;
  testResult: VcsConnectionTestResult | null;
}

interface VcsActionState {
  saving: boolean;
  testing: boolean;
  generatedWebhookSecret: string | null;
}

export interface VcsProviderSettingsSectionProps {
  project: ProjectRecord;
  vcsSettings: ProjectVcsSettings;
  providers: readonly VcsProviderMetadata[];
  selectedProvider: VcsProviderId;
  onSelectProvider: (provider: VcsProviderId) => void;
  serverSyncKey: string;
  canWriteProjects?: boolean;
  onMutated: (message: string) => Promise<void> | void;
}

/** VCS provider selection, credentials, webhook URL, and connection test section. */
export function VcsProviderSettingsSection(props: VcsProviderSettingsSectionProps) {
  const canWriteProjects = () => props.canWriteProjects !== false;
  const vcsHeadingId = createUniqueId();
  const webhookInputId = createUniqueId();
  const webhookHelpId = createUniqueId();
  const webhookSecretInputId = createUniqueId();
  const webhookSecretHelpId = createUniqueId();
  const accessTokenInputId = createUniqueId();
  const accessTokenHelpId = createUniqueId();
  const privateKeyInputId = createUniqueId();

  const vcsFormKey = createMemo(() => `${props.serverSyncKey}:${props.selectedProvider}`);

  const [vcsForm, setVcsForm] = createKeyedStore<VcsFormState>(vcsFormKey, () => {
    const initial = getInitialProviderFields(props.selectedProvider, props.vcsSettings);
    return {
      enabled: initial.enabled,
      appId: initial.appId,
      apiBaseUrl: initial.apiBaseUrl,
      defaultInstallationId: initial.defaultInstallationId,
      mergeMethod: initial.mergeMethod,
      webhookSecret: { input: "", show: false, clear: false },
      accessToken: { input: "", show: false, clear: false },
      privateKey: { input: "", clear: false },
      touched: { apiBaseUrl: false, defaultInstall: false },
      error: null,
      testResult: null,
    };
  });

  const [vcsAction, setVcsAction] = createKeyedStore<VcsActionState>(
    () => props.project.id,
    () => ({
      saving: false,
      testing: false,
      generatedWebhookSecret: null,
    })
  );

  const webhookCopy = createCopyFeedback({ resetKey: () => props.project.id });

  let lastGeneratedWebhookSecret: string | null = null;
  let apiBaseUrlInputRef: HTMLInputElement | undefined;
  let defaultInstallInputRef: HTMLInputElement | undefined;

  const activeSavedSettings = createMemo(() => {
    const sel = props.selectedProvider;
    return sel !== "none" && props.vcsSettings.provider === sel ? props.vcsSettings : null;
  });

  const hasWebhookSecret = () => Boolean(activeSavedSettings()?.secretsStatus.hasWebhookSecret);
  const hasAccessToken = () => Boolean(activeSavedSettings()?.secretsStatus.hasAccessToken);
  const hasPrivateKey = () => {
    const saved = activeSavedSettings();
    return Boolean(saved?.provider === "github" && saved.secretsStatus.hasPrivateKey);
  };

  const resolvedWebhookUrl = createMemo(() =>
    resolveWebhookUrl(props.project.id, props.selectedProvider, props.vcsSettings)
  );

  const apiBaseUrlValidationError = createMemo(() => {
    const sel = props.selectedProvider;
    return sel !== "none" ? validateApiBaseUrlInput(vcsForm.apiBaseUrl, sel) : null;
  });
  const apiBaseUrlInvalid = () =>
    vcsForm.touched.apiBaseUrl && apiBaseUrlValidationError() !== null;

  const parsedDefaultInstall = createMemo(() =>
    parseNonNegativeIntInput(vcsForm.defaultInstallationId, {
      emptyAsNull: true,
      fieldLabel: "Default Installation ID",
    })
  );
  const defaultInstallInvalid = () =>
    vcsForm.touched.defaultInstall && parsedDefaultInstall().error !== null;

  const clearTransientVcsFeedback = (draft: VcsFormState) => {
    draft.error = null;
    draft.testResult = null;
  };

  const handleGenerateWebhookSecret = () => {
    if (!canWriteProjects()) {
      return;
    }
    const secret = generateHexSecret(32);
    lastGeneratedWebhookSecret = secret;
    setVcsForm((draft) => {
      draft.webhookSecret.clear = false;
      draft.webhookSecret.input = secret;
      draft.webhookSecret.show = true;
      clearTransientVcsFeedback(draft);
    });
  };

  const handleTestConnection = async () => {
    if (!canWriteProjects()) {
      return;
    }
    setVcsAction((draft) => {
      draft.testing = true;
    });
    setVcsForm((draft) => {
      draft.error = null;
      draft.testResult = null;
    });
    try {
      const result = await testProjectVcsConnection(props.project.id);
      setVcsForm((draft) => {
        draft.testResult = result;
      });
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : "Connection test failed";
      const provider =
        props.vcsSettings.provider === "none" ? "github" : props.vcsSettings.provider;
      setVcsForm((draft) => {
        draft.testResult = {
          ok: false,
          provider,
          apiBaseUrl: vcsForm.apiBaseUrl.trim() || DEFAULT_API_BASE_URLS[provider],
          account: null,
          message,
        };
      });
    } finally {
      setVcsAction((draft) => {
        draft.testing = false;
      });
    }
  };

  const handleSaveVcs = async (event: SubmitEvent) => {
    event.preventDefault();
    if (!canWriteProjects()) {
      return;
    }
    setVcsForm((draft) => {
      draft.error = null;
      draft.testResult = null;
    });
    setVcsAction((draft) => {
      draft.generatedWebhookSecret = null;
    });

    const sel = props.selectedProvider;
    if (sel !== "none") {
      setVcsForm((draft) => {
        draft.touched.apiBaseUrl = true;
      });
      const urlErr = apiBaseUrlValidationError();
      if (urlErr) {
        setVcsForm((draft) => {
          draft.error = urlErr;
        });
        apiBaseUrlInputRef?.focus();
        return;
      }
      if (sel === "github") {
        setVcsForm((draft) => {
          draft.touched.defaultInstall = true;
        });
        const installErr = parsedDefaultInstall().error;
        if (installErr) {
          setVcsForm((draft) => {
            draft.error = installErr;
          });
          defaultInstallInputRef?.focus();
          return;
        }
      }
    }

    const nextWebhookSecret = vcsForm.webhookSecret.clear
      ? null
      : vcsForm.webhookSecret.input.trim().length > 0
        ? vcsForm.webhookSecret.input.trim()
        : undefined;
    const nextAccessToken = vcsForm.accessToken.clear
      ? null
      : vcsForm.accessToken.input.trim().length > 0
        ? vcsForm.accessToken.input.trim()
        : undefined;

    let payload: UpdateProjectVcsSettingsPayload;
    switch (sel) {
      case "none":
        payload = { provider: "none" };
        break;
      case "github": {
        const trimmedAppId = vcsForm.appId.trim();
        const trimmedApiBaseUrl = vcsForm.apiBaseUrl.trim().replace(/\/+$/, "");
        const nextPrivateKeyPem = vcsForm.privateKey.clear
          ? null
          : vcsForm.privateKey.input.trim().length > 0
            ? vcsForm.privateKey.input.trim()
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
          enabled: vcsForm.enabled,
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
        const trimmedApiBaseUrl = vcsForm.apiBaseUrl.trim().replace(/\/+$/, "");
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
          enabled: vcsForm.enabled,
          config: {
            apiBaseUrl: trimmedApiBaseUrl,
            mergeMethod: vcsForm.mergeMethod,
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

    setVcsAction((draft) => {
      draft.saving = true;
    });
    try {
      const response = await updateProjectVcsSettings(props.project.id, payload);
      const savedGeneratedSecret = response.generatedWebhookSecret ?? generatedSecretCandidate;
      lastGeneratedWebhookSecret = null;
      setVcsForm((draft) => {
        draft.webhookSecret.input = "";
        draft.webhookSecret.clear = false;
        draft.accessToken.input = "";
        draft.accessToken.clear = false;
        draft.privateKey.input = "";
        draft.privateKey.clear = false;
      });
      await props.onMutated(`Updated VCS settings for ${props.project.key}`);
      if (savedGeneratedSecret) {
        setVcsAction((draft) => {
          draft.generatedWebhookSecret = savedGeneratedSecret;
        });
      }
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : "Failed to update VCS settings";
      setVcsForm((draft) => {
        draft.error = message;
      });
      toast.error("Failed to save VCS settings", { description: message });
    } finally {
      setVcsAction((draft) => {
        draft.saving = false;
      });
    }
  };

  const activeProvider = createMemo(() => {
    const sel = props.selectedProvider;
    return sel !== "none" ? sel : null;
  });

  const activeDisplayName = () => {
    const sel = props.selectedProvider;
    return sel !== "none" ? formatProviderDisplayName(sel) : "";
  };
  const canTestConnection = () =>
    props.selectedProvider === props.vcsSettings.provider && props.vcsSettings.provider !== "none";

  return (
    <section
      class="flex flex-col gap-4 rounded-xl border border-border-subtle bg-surface p-4 sm:p-5"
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
        <Show when={vcsForm.error}>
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

        <Show when={vcsAction.generatedWebhookSecret}>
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
              <Button
                type="button"
                size="sm"
                onClick={() =>
                  setVcsAction((draft) => {
                    draft.generatedWebhookSecret = null;
                  })
                }
              >
                Dismiss
              </Button>
            </div>
          )}
        </Show>

        <Show when={vcsForm.testResult}>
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
            <For each={props.providers}>
              {(providerMeta) => {
                const radioId = `vcs-provider-${props.project.id}-${providerMeta.id}`;
                const isSelected = () => props.selectedProvider === providerMeta.id;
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
                        disabled={!canWriteProjects()}
                        onChange={() => {
                          if (!canWriteProjects()) {
                            return;
                          }
                          lastGeneratedWebhookSecret = null;
                          props.onSelectProvider(providerMeta.id);
                          setVcsAction((draft) => {
                            draft.generatedWebhookSecret = null;
                          });
                        }}
                        class="size-4 accent-accent disabled:cursor-not-allowed disabled:opacity-60"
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

        <Show when={props.vcsSettings.provider !== "none" && props.selectedProvider === "none"}>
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
              Warning: Saving &quot;None (Disabled)&quot; disables VCS integration and permanently
              clears stored configuration and encrypted secrets.
            </span>
          </div>
        </Show>

        <Show when={activeProvider()}>
          {(activeProv) => (
            <div class="flex flex-col gap-4 rounded-lg border border-border-subtle bg-canvas p-4">
              <CheckboxRow
                name="providerEnabled"
                checked={vcsForm.enabled}
                disabled={!canWriteProjects()}
                onCheckedChange={(checked) => {
                  setVcsForm((draft) => {
                    draft.enabled = checked;
                    clearTransientVcsFeedback(draft);
                  });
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
                    class={cx(INPUT_BASE_CLASS, "min-w-0 w-full font-mono text-xs sm:flex-1")}
                  />
                  <Button
                    type="button"
                    size="sm"
                    data-copy-state={
                      webhookCopy.state() === "idle" ? undefined : webhookCopy.state()
                    }
                    onClick={() => void webhookCopy.copy(resolvedWebhookUrl())}
                  >
                    <Copy class="size-3.5 shrink-0" aria-hidden="true" />
                    <span>Copy Webhook URL</span>
                  </Button>
                  <span
                    class={cx(
                      "text-xs font-medium",
                      webhookCopy.state() === "copied"
                        ? "text-status-done-fg"
                        : webhookCopy.state() === "failed"
                          ? "text-status-quarantine-fg"
                          : "text-text-muted"
                    )}
                    role="status"
                    data-state={webhookCopy.state() === "idle" ? undefined : webhookCopy.state()}
                  >
                    {webhookCopy.status()}
                  </span>
                </div>
                <span id={webhookHelpId} class="text-xs leading-relaxed text-text-muted">
                  Subscribe to {activeDisplayName()} webhook events:{" "}
                  <For each={WEBHOOK_EVENT_HINTS[activeProv()]}>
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
                value={vcsForm.webhookSecret.input}
                onValueChange={(val) => {
                  lastGeneratedWebhookSecret = null;
                  setVcsForm((draft) => {
                    draft.webhookSecret.input = val;
                    clearTransientVcsFeedback(draft);
                  });
                }}
                show={vcsForm.webhookSecret.show}
                onToggleShow={() =>
                  setVcsForm((draft) => {
                    draft.webhookSecret.show = !draft.webhookSecret.show;
                  })
                }
                showAriaLabel={
                  vcsForm.webhookSecret.show ? "Hide webhook secret" : "Show webhook secret"
                }
                clear={vcsForm.webhookSecret.clear}
                onClearChange={(checked) => {
                  if (checked) {
                    lastGeneratedWebhookSecret = null;
                  }
                  setVcsForm((draft) => {
                    draft.webhookSecret.clear = checked;
                    clearTransientVcsFeedback(draft);
                  });
                }}
                clearName="clearWebhookSecret"
                clearLabel="Clear stored webhook secret"
                placeholder={hasWebhookSecret() ? "••••••••••••••••" : "Enter or generate secret"}
                helpText="Leave blank to keep existing secret."
                disabled={!canWriteProjects()}
                extraAction={
                  <Button
                    type="button"
                    size="sm"
                    disabled={!canWriteProjects()}
                    onClick={handleGenerateWebhookSecret}
                  >
                    Generate
                  </Button>
                }
              />

              <Show
                when={activeProv() === "github"}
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
                          value={vcsForm.apiBaseUrl}
                          disabled={!canWriteProjects()}
                          onBlur={() =>
                            setVcsForm((draft) => {
                              draft.touched.apiBaseUrl = true;
                            })
                          }
                          onValueChange={(val) =>
                            setVcsForm((draft) => {
                              draft.apiBaseUrl = val;
                              clearTransientVcsFeedback(draft);
                            })
                          }
                          placeholder={DEFAULT_API_BASE_URLS[activeProv()]}
                        />
                        <FieldDescription>
                          Defaults to {DEFAULT_API_BASE_URLS[activeProv()]}. Self-hosted URLs with
                          custom base paths are supported.
                        </FieldDescription>
                        <Show when={apiBaseUrlInvalid() && apiBaseUrlValidationError()}>
                          {(err) => <FieldError match>{err()}</FieldError>}
                        </Show>
                      </Field>

                      <Field name="mergeMethod">
                        <FieldLabel>Merge Method</FieldLabel>
                        <Select
                          name="mergeMethod"
                          value={vcsForm.mergeMethod}
                          disabled={!canWriteProjects()}
                          onValueChange={(val) => {
                            if (isVcsMergeMethod(val)) {
                              setVcsForm((draft) => {
                                draft.mergeMethod = val;
                                clearTransientVcsFeedback(draft);
                              });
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
                      value={vcsForm.accessToken.input}
                      onValueChange={(val) =>
                        setVcsForm((draft) => {
                          draft.accessToken.input = val;
                          clearTransientVcsFeedback(draft);
                        })
                      }
                      show={vcsForm.accessToken.show}
                      onToggleShow={() =>
                        setVcsForm((draft) => {
                          draft.accessToken.show = !draft.accessToken.show;
                        })
                      }
                      showAriaLabel={
                        vcsForm.accessToken.show ? "Hide access token" : "Show access token"
                      }
                      clear={vcsForm.accessToken.clear}
                      onClearChange={(checked) =>
                        setVcsForm((draft) => {
                          draft.accessToken.clear = checked;
                          clearTransientVcsFeedback(draft);
                        })
                      }
                      clearName="clearAccessToken"
                      clearLabel="Clear stored access token"
                      placeholder={hasAccessToken() ? "••••••••••••••••" : "Enter API access token"}
                      helpText="Leave blank to keep existing token. Required for posting PR/MR comments and auto-merge."
                      disabled={!canWriteProjects()}
                    />
                  </>
                }
              >
                <div class="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  <Field name="appId">
                    <FieldLabel>GitHub App ID</FieldLabel>
                    <TextInput
                      type="text"
                      inputmode="numeric"
                      autocorrect="off"
                      autocapitalize="none"
                      spellcheck={false}
                      value={vcsForm.appId}
                      disabled={!canWriteProjects()}
                      onValueChange={(val) =>
                        setVcsForm((draft) => {
                          draft.appId = val;
                          clearTransientVcsFeedback(draft);
                        })
                      }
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
                      value={vcsForm.defaultInstallationId}
                      disabled={!canWriteProjects()}
                      onBlur={() =>
                        setVcsForm((draft) => {
                          draft.touched.defaultInstall = true;
                        })
                      }
                      onValueChange={(val) =>
                        setVcsForm((draft) => {
                          draft.defaultInstallationId = val;
                          clearTransientVcsFeedback(draft);
                        })
                      }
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
                    <FieldLabel for={privateKeyInputId}>GitHub App Private Key (PEM)</FieldLabel>
                    <span
                      class={
                        hasPrivateKey() ? cx(PILL_BASE, STATUS_PILL_CLASSES.done) : PILL_NEUTRAL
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
                    value={vcsForm.privateKey.input}
                    disabled={!canWriteProjects() || vcsForm.privateKey.clear}
                    placeholder={
                      hasPrivateKey()
                        ? "Leave blank to keep existing private key"
                        : "-----BEGIN PRIVATE KEY-----\n..."
                    }
                    onValueChange={(val) => {
                      setVcsForm((draft) => {
                        draft.privateKey.input = val;
                        if (val.length > 0 && draft.privateKey.clear) {
                          draft.privateKey.clear = false;
                        }
                        clearTransientVcsFeedback(draft);
                      });
                    }}
                  />
                  <FieldDescription>
                    Leave blank to keep existing private key. Required for GitHub App auth.
                  </FieldDescription>
                  <Show when={hasPrivateKey()}>
                    <CheckboxRow
                      name="clearPrivateKey"
                      checked={vcsForm.privateKey.clear}
                      disabled={!canWriteProjects()}
                      onCheckedChange={(checked) => {
                        setVcsForm((draft) => {
                          draft.privateKey.clear = checked;
                          if (checked) {
                            draft.privateKey.input = "";
                          }
                          clearTransientVcsFeedback(draft);
                        });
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
                    value={vcsForm.apiBaseUrl}
                    disabled={!canWriteProjects()}
                    onBlur={() =>
                      setVcsForm((draft) => {
                        draft.touched.apiBaseUrl = true;
                      })
                    }
                    onValueChange={(val) =>
                      setVcsForm((draft) => {
                        draft.apiBaseUrl = val;
                        clearTransientVcsFeedback(draft);
                      })
                    }
                    placeholder={DEFAULT_GITHUB_API_BASE_URL}
                  />
                  <FieldDescription>Defaults to {DEFAULT_GITHUB_API_BASE_URL}.</FieldDescription>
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
                  value={vcsForm.accessToken.input}
                  onValueChange={(val) =>
                    setVcsForm((draft) => {
                      draft.accessToken.input = val;
                      clearTransientVcsFeedback(draft);
                    })
                  }
                  show={vcsForm.accessToken.show}
                  onToggleShow={() =>
                    setVcsForm((draft) => {
                      draft.accessToken.show = !draft.accessToken.show;
                    })
                  }
                  showAriaLabel={
                    vcsForm.accessToken.show ? "Hide access token" : "Show access token"
                  }
                  clear={vcsForm.accessToken.clear}
                  onClearChange={(checked) =>
                    setVcsForm((draft) => {
                      draft.accessToken.clear = checked;
                      clearTransientVcsFeedback(draft);
                    })
                  }
                  clearName="clearAccessToken"
                  clearLabel="Clear stored access token"
                  placeholder={hasAccessToken() ? "••••••••••••••••" : "github_pat_... or ghp_..."}
                  helpText="Optional alternative or fallback to GitHub App credentials. Leave blank to keep existing token."
                  disabled={!canWriteProjects()}
                />
              </Show>
            </div>
          )}
        </Show>

        <div class="flex flex-wrap items-center gap-2 pt-1">
          <Button
            type="submit"
            variant="primary"
            disabled={!canWriteProjects() || vcsAction.saving || vcsAction.testing}
          >
            {vcsAction.saving ? "Saving…" : "Save VCS Settings"}
          </Button>
          <Show when={canTestConnection()}>
            <Button
              type="button"
              disabled={!canWriteProjects() || vcsAction.saving || vcsAction.testing}
              onClick={() => void handleTestConnection()}
            >
              <PlugZap class="size-3.5 shrink-0" aria-hidden="true" />
              <span>{vcsAction.testing ? "Testing…" : "Test Connection"}</span>
            </Button>
          </Show>
        </div>
      </form>
    </section>
  );
}
