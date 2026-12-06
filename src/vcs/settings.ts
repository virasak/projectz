import { z } from "zod";
import { ProjectVcsIntegrationRowSchema, VcsMergeMethodSchema } from "../domain/schemas";
import { DomainError } from "../lib/errors";
import { decryptSecret, encryptSecret } from "../lib/secret-box";
import { getProjectById } from "../services/work-items";
import { generateWebhookSecretHex } from "./crypto";
import {
  DEFAULT_FORGEJO_API_BASE_URL,
  DEFAULT_GITEA_API_BASE_URL,
  validateGiteaApiBaseUrl,
} from "./providers/gitea/auth";
import {
  DEFAULT_GITHUB_API_BASE_URL,
  validateGitHubApiBaseUrl,
  validateGitHubPrivateKeyPem,
} from "./providers/github/auth";
import { DEFAULT_GITLAB_API_BASE_URL, validateGitLabApiBaseUrl } from "./providers/gitlab/auth";
import { getVcsProviderAdapter } from "./registry";
import type {
  ActiveVcsProviderId,
  GitHubProjectConfig,
  GiteaProjectConfig,
  GitLabProjectConfig,
  ProjectVcsSettingsView,
  ResolvedProjectVcsConfig,
  UpdateProjectVcsSettingsInput,
  VcsConnectionTestResult,
} from "./types";

type ProjectVcsIntegrationRow = z.infer<typeof ProjectVcsIntegrationRowSchema>;
type TokenVcsProviderId = "gitlab" | "gitea" | "forgejo";

const StoredGitHubConfigSchema = z.object({
  apiBaseUrl: z.string().trim().min(1).default(DEFAULT_GITHUB_API_BASE_URL),
  appId: z.string().trim().min(1).nullable().default(null),
  defaultInstallationId: z.number().int().nonnegative().nullable().default(null),
});

const StoredGitHubSecretsSchema = z.object({
  privateKeyPem: z.string().min(1).optional(),
  accessToken: z.string().min(1).optional(),
  webhookSecret: z.string().min(1).optional(),
});

type StoredGitHubSecrets = z.infer<typeof StoredGitHubSecretsSchema>;

function StoredTokenProviderConfigSchema(defaultApiBaseUrl: string) {
  return z.object({
    apiBaseUrl: z.string().trim().min(1).default(defaultApiBaseUrl),
    mergeMethod: VcsMergeMethodSchema.default("SQUASH"),
  });
}

const StoredTokenProviderSecretsSchema = z.object({
  accessToken: z.string().min(1).optional(),
  webhookSecret: z.string().min(1).optional(),
});

type StoredTokenProviderSecrets = z.infer<typeof StoredTokenProviderSecretsSchema>;

function parseStoredJson<T>(raw: string, schema: z.ZodType<T>, label: string): T {
  let decoded: unknown;
  try {
    decoded = JSON.parse(raw);
  } catch {
    throw new DomainError("BAD_REQUEST", `Invalid JSON stored in ${label}`);
  }
  const parsed = schema.safeParse(decoded);
  if (!parsed.success) {
    throw new DomainError("BAD_REQUEST", `Invalid schema stored in ${label}`);
  }
  return parsed.data;
}

export type VcsSecretField = "webhookSecret" | "privateKeyPem" | "accessToken";

function getTokenProviderMeta(provider: TokenVcsProviderId): {
  defaultApiBaseUrl: string;
  displayName: string;
  validateApiBaseUrl: (rawUrl: string, options: { allowLocalHttp: boolean }) => string;
} {
  switch (provider) {
    case "gitlab":
      return {
        defaultApiBaseUrl: DEFAULT_GITLAB_API_BASE_URL,
        displayName: "GitLab",
        validateApiBaseUrl: validateGitLabApiBaseUrl,
      };
    case "gitea":
      return {
        defaultApiBaseUrl: DEFAULT_GITEA_API_BASE_URL,
        displayName: "Gitea",
        validateApiBaseUrl: (rawUrl, options) =>
          validateGiteaApiBaseUrl(rawUrl, { ...options, providerLabel: "Gitea" }),
      };
    case "forgejo":
      return {
        defaultApiBaseUrl: DEFAULT_FORGEJO_API_BASE_URL,
        displayName: "Forgejo",
        validateApiBaseUrl: (rawUrl, options) =>
          validateGiteaApiBaseUrl(rawUrl, { ...options, providerLabel: "Forgejo" }),
      };
  }
}

async function loadIntegrationRow(
  db: D1Database,
  projectId: string
): Promise<ProjectVcsIntegrationRow | null> {
  const raw = await db
    .prepare("SELECT * FROM project_vcs_integrations WHERE project_id = ? LIMIT 1")
    .bind(projectId)
    .first();
  return raw ? ProjectVcsIntegrationRowSchema.parse(raw) : null;
}

function secretAadContext(
  projectId: string,
  provider: ActiveVcsProviderId,
  fieldName: string
): string {
  return `${projectId}:${provider}:${fieldName}`;
}

function parseGitHubRowConfig(
  row: ProjectVcsIntegrationRow,
  options: { allowLocalHttp: boolean }
): GitHubProjectConfig {
  const parsed = parseStoredJson(
    row.config_json,
    StoredGitHubConfigSchema,
    "project_vcs_integrations.config_json"
  );
  return {
    apiBaseUrl: validateGitHubApiBaseUrl(parsed.apiBaseUrl, options),
    appId: parsed.appId,
    defaultInstallationId: parsed.defaultInstallationId,
  };
}

function parseGitHubRowSecrets(row: ProjectVcsIntegrationRow): StoredGitHubSecrets {
  return parseStoredJson(
    row.secrets_json,
    StoredGitHubSecretsSchema,
    "project_vcs_integrations.secrets_json"
  );
}

function parseTokenProviderRowConfig(
  row: ProjectVcsIntegrationRow,
  provider: TokenVcsProviderId,
  options: { allowLocalHttp: boolean }
): GitLabProjectConfig | GiteaProjectConfig {
  const meta = getTokenProviderMeta(provider);
  const parsed = parseStoredJson(
    row.config_json,
    StoredTokenProviderConfigSchema(meta.defaultApiBaseUrl),
    "project_vcs_integrations.config_json"
  );
  return {
    apiBaseUrl: meta.validateApiBaseUrl(parsed.apiBaseUrl, options),
    mergeMethod: parsed.mergeMethod,
  };
}

function parseTokenProviderRowSecrets(row: ProjectVcsIntegrationRow): StoredTokenProviderSecrets {
  return parseStoredJson(
    row.secrets_json,
    StoredTokenProviderSecretsSchema,
    "project_vcs_integrations.secrets_json"
  );
}

function maybeDecryptSecretField(opts: {
  env: Env;
  projectId: string;
  provider: ActiveVcsProviderId;
  fieldName: VcsSecretField;
  ciphertext: string | undefined;
  decryptFields: ReadonlySet<VcsSecretField>;
}): Promise<string | null> {
  if (!opts.decryptFields.has(opts.fieldName) || !opts.ciphertext) {
    return Promise.resolve(null);
  }
  return decryptSecret(
    opts.env,
    opts.ciphertext,
    secretAadContext(opts.projectId, opts.provider, opts.fieldName)
  );
}

function assertCredentialsProvidedOnBaseUrlChange(opts: {
  providerLabel: string;
  apiBaseUrl: string;
  existingApiBaseUrl: string;
  checks: Array<{
    fieldName: "privateKeyPem" | "accessToken";
    hasExisting: boolean;
    incoming: string | null | undefined;
  }>;
}): void {
  if (opts.apiBaseUrl === opts.existingApiBaseUrl) {
    return;
  }
  for (const check of opts.checks) {
    if (check.hasExisting && check.incoming === undefined) {
      throw new DomainError(
        "BAD_REQUEST",
        `Changing ${opts.providerLabel} apiBaseUrl requires re-supplying or explicitly clearing ${check.fieldName}`
      );
    }
  }
}

/** Builds the project-scoped webhook ingress URL for a given active VCS provider. */
export function buildProjectWebhookUrl(
  env: { APP_BASE_URL?: string },
  projectId: string,
  provider: ActiveVcsProviderId
): string {
  const path = `/webhooks/projects/${encodeURIComponent(projectId)}/${encodeURIComponent(provider)}`;
  const baseUrl = env.APP_BASE_URL?.trim().replace(/\/+$/, "");
  return baseUrl ? `${baseUrl}${path}` : path;
}

/** Returns sanitized project VCS settings (with secret presence flags only, never plaintext). */
export async function getProjectVcsSettingsView(
  env: Env,
  projectId: string
): Promise<ProjectVcsSettingsView> {
  await getProjectById(env.DB, projectId);
  const row = await loadIntegrationRow(env.DB, projectId);

  if (!row) {
    return {
      projectId,
      provider: "none",
      enabled: false,
      webhookUrl: null,
      config: {},
      secretsStatus: {},
      updatedAt: null,
    };
  }

  const allowLocalHttp = env.DEV_BYPASS_AUTH === "true";

  switch (row.provider) {
    case "none":
      return {
        projectId,
        provider: "none",
        enabled: false,
        webhookUrl: null,
        config: {},
        secretsStatus: {},
        updatedAt: row.updated_at,
      };
    case "github": {
      const config = parseGitHubRowConfig(row, { allowLocalHttp });
      const secrets = parseGitHubRowSecrets(row);
      return {
        projectId,
        provider: "github",
        enabled: row.enabled === 1,
        webhookUrl: buildProjectWebhookUrl(env, projectId, "github"),
        config,
        secretsStatus: {
          hasPrivateKey: Boolean(secrets.privateKeyPem),
          hasAccessToken: Boolean(secrets.accessToken),
          hasWebhookSecret: Boolean(secrets.webhookSecret),
        },
        updatedAt: row.updated_at,
      };
    }
    case "gitlab": {
      const config = parseTokenProviderRowConfig(row, "gitlab", { allowLocalHttp });
      const secrets = parseTokenProviderRowSecrets(row);
      return {
        projectId,
        provider: "gitlab",
        enabled: row.enabled === 1,
        webhookUrl: buildProjectWebhookUrl(env, projectId, "gitlab"),
        config,
        secretsStatus: {
          hasAccessToken: Boolean(secrets.accessToken),
          hasWebhookSecret: Boolean(secrets.webhookSecret),
        },
        updatedAt: row.updated_at,
      };
    }
    case "gitea":
    case "forgejo": {
      const config = parseTokenProviderRowConfig(row, row.provider, { allowLocalHttp });
      const secrets = parseTokenProviderRowSecrets(row);
      return {
        projectId,
        provider: row.provider,
        enabled: row.enabled === 1,
        webhookUrl: buildProjectWebhookUrl(env, projectId, row.provider),
        config,
        secretsStatus: {
          hasAccessToken: Boolean(secrets.accessToken),
          hasWebhookSecret: Boolean(secrets.webhookSecret),
        },
        updatedAt: row.updated_at,
      };
    }
    default: {
      const _exhaustive: never = row.provider;
      return _exhaustive;
    }
  }
}

async function resolveProjectVcsConfig(
  env: Env,
  projectId: string,
  options: { decrypt?: readonly VcsSecretField[]; allowDisabled: boolean }
): Promise<ResolvedProjectVcsConfig> {
  await getProjectById(env.DB, projectId);
  const row = await loadIntegrationRow(env.DB, projectId);

  if (!row || row.provider === "none" || (!options.allowDisabled && row.enabled !== 1)) {
    return {
      projectId,
      provider: "none",
      enabled: false,
      updatedAt: row?.updated_at ?? null,
    };
  }

  const allowLocalHttp = env.DEV_BYPASS_AUTH === "true";
  const decryptFields = new Set<VcsSecretField>(
    options.decrypt ?? ["webhookSecret", "privateKeyPem", "accessToken"]
  );
  const enabled = row.enabled === 1;

  switch (row.provider) {
    case "github": {
      const config = parseGitHubRowConfig(row, { allowLocalHttp });
      const storedSecrets = parseGitHubRowSecrets(row);
      const [privateKeyPem, accessToken, webhookSecret] = await Promise.all([
        maybeDecryptSecretField({
          env,
          projectId,
          provider: "github",
          fieldName: "privateKeyPem",
          ciphertext: storedSecrets.privateKeyPem,
          decryptFields,
        }),
        maybeDecryptSecretField({
          env,
          projectId,
          provider: "github",
          fieldName: "accessToken",
          ciphertext: storedSecrets.accessToken,
          decryptFields,
        }),
        maybeDecryptSecretField({
          env,
          projectId,
          provider: "github",
          fieldName: "webhookSecret",
          ciphertext: storedSecrets.webhookSecret,
          decryptFields,
        }),
      ]);
      return {
        projectId,
        provider: "github",
        enabled,
        config,
        secrets: {
          privateKeyPem,
          accessToken,
          webhookSecret,
        },
        updatedAt: row.updated_at,
      };
    }
    case "gitlab": {
      const config = parseTokenProviderRowConfig(row, "gitlab", { allowLocalHttp });
      const storedSecrets = parseTokenProviderRowSecrets(row);
      const [accessToken, webhookSecret] = await Promise.all([
        maybeDecryptSecretField({
          env,
          projectId,
          provider: "gitlab",
          fieldName: "accessToken",
          ciphertext: storedSecrets.accessToken,
          decryptFields,
        }),
        maybeDecryptSecretField({
          env,
          projectId,
          provider: "gitlab",
          fieldName: "webhookSecret",
          ciphertext: storedSecrets.webhookSecret,
          decryptFields,
        }),
      ]);
      return {
        projectId,
        provider: "gitlab",
        enabled,
        config,
        secrets: {
          accessToken,
          webhookSecret,
        },
        updatedAt: row.updated_at,
      };
    }
    case "gitea":
    case "forgejo": {
      const config = parseTokenProviderRowConfig(row, row.provider, { allowLocalHttp });
      const storedSecrets = parseTokenProviderRowSecrets(row);
      const [accessToken, webhookSecret] = await Promise.all([
        maybeDecryptSecretField({
          env,
          projectId,
          provider: row.provider,
          fieldName: "accessToken",
          ciphertext: storedSecrets.accessToken,
          decryptFields,
        }),
        maybeDecryptSecretField({
          env,
          projectId,
          provider: row.provider,
          fieldName: "webhookSecret",
          ciphertext: storedSecrets.webhookSecret,
          decryptFields,
        }),
      ]);
      return {
        projectId,
        provider: row.provider,
        enabled,
        config,
        secrets: {
          accessToken,
          webhookSecret,
        },
        updatedAt: row.updated_at,
      };
    }
    default: {
      const _exhaustive: never = row.provider;
      return _exhaustive;
    }
  }
}

/** Loads project VCS integration config and decrypts requested secrets for internal runtime use. */
export async function getResolvedProjectVcsConfig(
  env: Env,
  projectId: string,
  options?: { decrypt?: readonly VcsSecretField[] }
): Promise<ResolvedProjectVcsConfig> {
  return resolveProjectVcsConfig(env, projectId, {
    decrypt: options?.decrypt,
    allowDisabled: false,
  });
}

/** Tests outbound API connectivity using the project's saved VCS provider credentials. */
export async function testProjectVcsConnection(
  env: Env,
  projectId: string,
  options?: { fetchImpl?: typeof fetch }
): Promise<VcsConnectionTestResult> {
  const integration = await resolveProjectVcsConfig(env, projectId, {
    decrypt: ["privateKeyPem", "accessToken"],
    allowDisabled: true,
  });
  if (integration.provider === "none") {
    throw new DomainError("BAD_REQUEST", "No active VCS provider is configured for this project");
  }
  const adapter = getVcsProviderAdapter(integration.provider);
  if (!adapter) {
    throw new DomainError("BAD_REQUEST", `Unsupported VCS provider '${integration.provider}'`);
  }
  const client = adapter.createClient({
    integration,
    fetchImpl: options?.fetchImpl,
    allowLocalHttp: env.DEV_BYPASS_AUTH === "true",
  });
  if (!client) {
    throw new DomainError(
      "BAD_REQUEST",
      "Outbound API credentials are not configured for this project"
    );
  }
  return client.testConnection();
}

async function resolveNextSecretField(opts: {
  env: Env;
  projectId: string;
  provider: ActiveVcsProviderId;
  fieldName: string;
  incoming: string | null | undefined;
  existingCiphertext: string | undefined;
  validatePlaintext?: (plaintext: string) => Promise<void>;
}): Promise<string | undefined> {
  if (opts.incoming === undefined) {
    return opts.existingCiphertext;
  }
  if (opts.incoming === null) {
    return undefined;
  }
  const trimmed = opts.incoming.trim();
  if (!trimmed) {
    return undefined;
  }
  if (opts.validatePlaintext) {
    await opts.validatePlaintext(trimmed);
  }
  return encryptSecret(
    opts.env,
    trimmed,
    secretAadContext(opts.projectId, opts.provider, opts.fieldName)
  );
}

async function resolveNextWebhookSecret(opts: {
  env: Env;
  projectId: string;
  provider: ActiveVcsProviderId;
  generateWebhookSecret?: boolean;
  incoming: string | null | undefined;
  existingCiphertext: string | undefined;
}): Promise<{ ciphertext: string | undefined; generatedPlaintext?: string }> {
  if (opts.generateWebhookSecret) {
    const rawGenerated = generateWebhookSecretHex();
    const ciphertext = await encryptSecret(
      opts.env,
      rawGenerated,
      secretAadContext(opts.projectId, opts.provider, "webhookSecret")
    );
    return { ciphertext, generatedPlaintext: rawGenerated };
  }
  const ciphertext = await resolveNextSecretField({
    env: opts.env,
    projectId: opts.projectId,
    provider: opts.provider,
    fieldName: "webhookSecret",
    incoming: opts.incoming,
    existingCiphertext: opts.existingCiphertext,
  });
  return { ciphertext };
}

async function upsertIntegrationRow(opts: {
  db: D1Database;
  projectId: string;
  provider: ProjectVcsIntegrationRow["provider"];
  enabled: boolean;
  configJson: string;
  secretsJson: string;
  nowIso: string;
}): Promise<void> {
  await opts.db
    .prepare(
      `INSERT INTO project_vcs_integrations (
        project_id, provider, enabled, config_json, secrets_json, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(project_id) DO UPDATE SET
        provider = excluded.provider,
        enabled = excluded.enabled,
        config_json = excluded.config_json,
        secrets_json = excluded.secrets_json,
        updated_at = excluded.updated_at`
    )
    .bind(
      opts.projectId,
      opts.provider,
      opts.enabled ? 1 : 0,
      opts.configJson,
      opts.secretsJson,
      opts.nowIso,
      opts.nowIso
    )
    .run();
}

/** Validates, encrypts, and persists per-project VCS settings, returning the view and any newly generated webhook secret. */
export async function saveProjectVcsSettings(
  env: Env,
  projectId: string,
  input: UpdateProjectVcsSettingsInput
): Promise<{ vcs: ProjectVcsSettingsView; generatedWebhookSecret?: string }> {
  await getProjectById(env.DB, projectId);
  const nowIso = new Date().toISOString();
  const allowLocalHttp = env.DEV_BYPASS_AUTH === "true";

  switch (input.provider) {
    case "none": {
      await upsertIntegrationRow({
        db: env.DB,
        projectId,
        provider: "none",
        enabled: false,
        configJson: "{}",
        secretsJson: "{}",
        nowIso,
      });
      return {
        vcs: {
          projectId,
          provider: "none",
          enabled: false,
          webhookUrl: null,
          config: {},
          secretsStatus: {},
          updatedAt: nowIso,
        },
      };
    }

    case "github": {
      const existingRow = await loadIntegrationRow(env.DB, projectId);
      const existingGitHubRow = existingRow?.provider === "github" ? existingRow : null;
      const existingConfig = existingGitHubRow
        ? parseGitHubRowConfig(existingGitHubRow, { allowLocalHttp })
        : null;
      const existingSecrets = existingGitHubRow ? parseGitHubRowSecrets(existingGitHubRow) : {};

      const apiBaseUrl =
        input.config?.apiBaseUrl !== undefined
          ? validateGitHubApiBaseUrl(input.config.apiBaseUrl, { allowLocalHttp })
          : (existingConfig?.apiBaseUrl ?? DEFAULT_GITHUB_API_BASE_URL);

      if (existingConfig) {
        assertCredentialsProvidedOnBaseUrlChange({
          providerLabel: "GitHub",
          apiBaseUrl,
          existingApiBaseUrl: existingConfig.apiBaseUrl,
          checks: [
            {
              fieldName: "privateKeyPem",
              hasExisting: Boolean(existingSecrets.privateKeyPem),
              incoming: input.secrets?.privateKeyPem,
            },
            {
              fieldName: "accessToken",
              hasExisting: Boolean(existingSecrets.accessToken),
              incoming: input.secrets?.accessToken,
            },
          ],
        });
      }

      const appId =
        input.config?.appId === undefined
          ? (existingConfig?.appId ?? null)
          : input.config.appId === null
            ? null
            : input.config.appId.trim() || null;

      const defaultInstallationId =
        input.config?.defaultInstallationId === undefined
          ? (existingConfig?.defaultInstallationId ?? null)
          : input.config.defaultInstallationId;

      const nextConfig: GitHubProjectConfig = {
        apiBaseUrl,
        appId,
        defaultInstallationId,
      };

      const [nextPrivateKeyPem, nextAccessToken, webhookResolution] = await Promise.all([
        resolveNextSecretField({
          env,
          projectId,
          provider: "github",
          fieldName: "privateKeyPem",
          incoming: input.secrets?.privateKeyPem,
          existingCiphertext: existingSecrets.privateKeyPem,
          async validatePlaintext(pem) {
            try {
              await validateGitHubPrivateKeyPem(pem);
            } catch (error) {
              const detail = error instanceof Error ? error.message : "Invalid private key PEM";
              throw new DomainError("BAD_REQUEST", `Invalid GitHub App private key PEM: ${detail}`);
            }
          },
        }),
        resolveNextSecretField({
          env,
          projectId,
          provider: "github",
          fieldName: "accessToken",
          incoming: input.secrets?.accessToken,
          existingCiphertext: existingSecrets.accessToken,
        }),
        resolveNextWebhookSecret({
          env,
          projectId,
          provider: "github",
          generateWebhookSecret: input.generateWebhookSecret,
          incoming: input.secrets?.webhookSecret,
          existingCiphertext: existingSecrets.webhookSecret,
        }),
      ]);

      const nextSecrets: StoredGitHubSecrets = {};
      if (nextPrivateKeyPem) {
        nextSecrets.privateKeyPem = nextPrivateKeyPem;
      }
      if (nextAccessToken) {
        nextSecrets.accessToken = nextAccessToken;
      }
      if (webhookResolution.ciphertext) {
        nextSecrets.webhookSecret = webhookResolution.ciphertext;
      }

      await upsertIntegrationRow({
        db: env.DB,
        projectId,
        provider: "github",
        enabled: input.enabled,
        configJson: JSON.stringify(nextConfig),
        secretsJson: JSON.stringify(nextSecrets),
        nowIso,
      });

      const vcs: ProjectVcsSettingsView = {
        projectId,
        provider: "github",
        enabled: input.enabled,
        webhookUrl: buildProjectWebhookUrl(env, projectId, "github"),
        config: nextConfig,
        secretsStatus: {
          hasPrivateKey: Boolean(nextSecrets.privateKeyPem),
          hasAccessToken: Boolean(nextSecrets.accessToken),
          hasWebhookSecret: Boolean(nextSecrets.webhookSecret),
        },
        updatedAt: nowIso,
      };
      return {
        vcs,
        ...(webhookResolution.generatedPlaintext
          ? { generatedWebhookSecret: webhookResolution.generatedPlaintext }
          : {}),
      };
    }

    case "gitlab":
    case "gitea":
    case "forgejo": {
      const meta = getTokenProviderMeta(input.provider);
      const existingRow = await loadIntegrationRow(env.DB, projectId);
      const existingProviderRow = existingRow?.provider === input.provider ? existingRow : null;
      const existingConfig = existingProviderRow
        ? parseTokenProviderRowConfig(existingProviderRow, input.provider, { allowLocalHttp })
        : null;
      const existingSecrets = existingProviderRow
        ? parseTokenProviderRowSecrets(existingProviderRow)
        : {};

      const apiBaseUrl =
        input.config?.apiBaseUrl !== undefined
          ? meta.validateApiBaseUrl(input.config.apiBaseUrl, { allowLocalHttp })
          : (existingConfig?.apiBaseUrl ?? meta.defaultApiBaseUrl);

      if (existingConfig) {
        assertCredentialsProvidedOnBaseUrlChange({
          providerLabel: meta.displayName,
          apiBaseUrl,
          existingApiBaseUrl: existingConfig.apiBaseUrl,
          checks: [
            {
              fieldName: "accessToken",
              hasExisting: Boolean(existingSecrets.accessToken),
              incoming: input.secrets?.accessToken,
            },
          ],
        });
      }

      const nextConfig: GitLabProjectConfig | GiteaProjectConfig = {
        apiBaseUrl,
        mergeMethod: input.config?.mergeMethod ?? existingConfig?.mergeMethod ?? "SQUASH",
      };

      const [nextAccessToken, webhookResolution] = await Promise.all([
        resolveNextSecretField({
          env,
          projectId,
          provider: input.provider,
          fieldName: "accessToken",
          incoming: input.secrets?.accessToken,
          existingCiphertext: existingSecrets.accessToken,
        }),
        resolveNextWebhookSecret({
          env,
          projectId,
          provider: input.provider,
          generateWebhookSecret: input.generateWebhookSecret,
          incoming: input.secrets?.webhookSecret,
          existingCiphertext: existingSecrets.webhookSecret,
        }),
      ]);

      const nextSecrets: StoredTokenProviderSecrets = {};
      if (nextAccessToken) {
        nextSecrets.accessToken = nextAccessToken;
      }
      if (webhookResolution.ciphertext) {
        nextSecrets.webhookSecret = webhookResolution.ciphertext;
      }

      await upsertIntegrationRow({
        db: env.DB,
        projectId,
        provider: input.provider,
        enabled: input.enabled,
        configJson: JSON.stringify(nextConfig),
        secretsJson: JSON.stringify(nextSecrets),
        nowIso,
      });

      const vcs: ProjectVcsSettingsView = {
        projectId,
        provider: input.provider,
        enabled: input.enabled,
        webhookUrl: buildProjectWebhookUrl(env, projectId, input.provider),
        config: nextConfig,
        secretsStatus: {
          hasAccessToken: Boolean(nextSecrets.accessToken),
          hasWebhookSecret: Boolean(nextSecrets.webhookSecret),
        },
        updatedAt: nowIso,
      };
      return {
        vcs,
        ...(webhookResolution.generatedPlaintext
          ? { generatedWebhookSecret: webhookResolution.generatedPlaintext }
          : {}),
      };
    }

    default: {
      const _exhaustive: never = input;
      return _exhaustive;
    }
  }
}

/** Validates, encrypts, and persists per-project VCS settings, returning the sanitized view. */
export async function upsertProjectVcsSettings(
  env: Env,
  projectId: string,
  input: UpdateProjectVcsSettingsInput
): Promise<ProjectVcsSettingsView> {
  const result = await saveProjectVcsSettings(env, projectId, input);
  return result.vcs;
}
