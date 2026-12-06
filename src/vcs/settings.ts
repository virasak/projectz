import { z } from "zod";
import { ProjectVcsIntegrationRowSchema } from "../domain/schemas";
import { DomainError } from "../lib/errors";
import { decryptSecret, encryptSecret } from "../lib/secret-box";
import { getProjectById } from "../services/work-items";
import {
  DEFAULT_GITHUB_API_BASE_URL,
  validateGitHubApiBaseUrl,
  validateGitHubPrivateKeyPem,
} from "./providers/github/auth";
import type {
  ActiveVcsProviderId,
  GitHubProjectConfig,
  ProjectVcsSettingsView,
  ResolvedProjectVcsConfig,
  UpdateProjectVcsSettingsInput,
} from "./types";

type ProjectVcsIntegrationRow = z.infer<typeof ProjectVcsIntegrationRowSchema>;

const StoredGitHubConfigSchema = z.object({
  apiBaseUrl: z.string().trim().min(1).default(DEFAULT_GITHUB_API_BASE_URL),
  appId: z.string().trim().min(1).nullable().default(null),
  defaultInstallationId: z.number().int().nonnegative().nullable().default(null),
});

const StoredGitHubSecretsSchema = z.object({
  privateKeyPem: z.string().min(1).optional(),
  webhookSecret: z.string().min(1).optional(),
});

type StoredGitHubSecrets = z.infer<typeof StoredGitHubSecretsSchema>;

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

export type VcsSecretField = "webhookSecret" | "privateKeyPem";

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
      const config = parseGitHubRowConfig(row, {
        allowLocalHttp: env.DEV_BYPASS_AUTH === "true",
      });
      const secrets = parseGitHubRowSecrets(row);
      return {
        projectId,
        provider: "github",
        enabled: row.enabled === 1,
        webhookUrl: buildProjectWebhookUrl(env, projectId, "github"),
        config,
        secretsStatus: {
          hasPrivateKey: Boolean(secrets.privateKeyPem),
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

/** Loads project VCS integration config and decrypts requested secrets for internal runtime use. */
export async function getResolvedProjectVcsConfig(
  env: Env,
  projectId: string,
  options?: { decrypt?: readonly VcsSecretField[] }
): Promise<ResolvedProjectVcsConfig> {
  await getProjectById(env.DB, projectId);
  const row = await loadIntegrationRow(env.DB, projectId);

  if (!row || row.provider === "none" || row.enabled !== 1) {
    return {
      projectId,
      provider: "none",
      enabled: false,
      updatedAt: row?.updated_at ?? null,
    };
  }

  switch (row.provider) {
    case "github": {
      const config = parseGitHubRowConfig(row, {
        allowLocalHttp: env.DEV_BYPASS_AUTH === "true",
      });
      const storedSecrets = parseGitHubRowSecrets(row);
      const decryptFields = new Set<VcsSecretField>(
        options?.decrypt ?? ["webhookSecret", "privateKeyPem"]
      );
      const [privateKeyPem, webhookSecret] = await Promise.all([
        decryptFields.has("privateKeyPem") && storedSecrets.privateKeyPem
          ? decryptSecret(
              env,
              storedSecrets.privateKeyPem,
              secretAadContext(projectId, "github", "privateKeyPem")
            )
          : Promise.resolve(null),
        decryptFields.has("webhookSecret") && storedSecrets.webhookSecret
          ? decryptSecret(
              env,
              storedSecrets.webhookSecret,
              secretAadContext(projectId, "github", "webhookSecret")
            )
          : Promise.resolve(null),
      ]);
      return {
        projectId,
        provider: "github",
        enabled: true,
        config,
        secrets: {
          privateKeyPem,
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

/** Validates, encrypts, and persists per-project VCS settings, returning the sanitized view. */
export async function upsertProjectVcsSettings(
  env: Env,
  projectId: string,
  input: UpdateProjectVcsSettingsInput
): Promise<ProjectVcsSettingsView> {
  await getProjectById(env.DB, projectId);
  const nowIso = new Date().toISOString();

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
        projectId,
        provider: "none",
        enabled: false,
        webhookUrl: null,
        config: {},
        secretsStatus: {},
        updatedAt: nowIso,
      };
    }

    case "github": {
      const allowLocalHttp = env.DEV_BYPASS_AUTH === "true";
      const existingRow = await loadIntegrationRow(env.DB, projectId);
      const existingGitHubRow = existingRow?.provider === "github" ? existingRow : null;
      const existingConfig = existingGitHubRow
        ? parseGitHubRowConfig(existingGitHubRow, { allowLocalHttp })
        : null;
      const existingSecrets = existingGitHubRow ? parseGitHubRowSecrets(existingGitHubRow) : {};

      const apiBaseUrl =
        input.config?.apiBaseUrl !== undefined
          ? validateGitHubApiBaseUrl(input.config.apiBaseUrl, { allowLocalHttp })
          : existingConfig
            ? existingConfig.apiBaseUrl
            : DEFAULT_GITHUB_API_BASE_URL;

      if (
        existingGitHubRow &&
        Boolean(existingSecrets.privateKeyPem) &&
        existingConfig &&
        apiBaseUrl !== existingConfig.apiBaseUrl &&
        input.secrets?.privateKeyPem === undefined
      ) {
        throw new DomainError(
          "BAD_REQUEST",
          "Changing GitHub apiBaseUrl requires re-supplying or explicitly clearing privateKeyPem"
        );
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

      const nextPrivateKeyPem = await resolveNextSecretField({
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
      });

      const nextWebhookSecret = await resolveNextSecretField({
        env,
        projectId,
        provider: "github",
        fieldName: "webhookSecret",
        incoming: input.secrets?.webhookSecret,
        existingCiphertext: existingSecrets.webhookSecret,
      });

      const nextSecrets: StoredGitHubSecrets = {};
      if (nextPrivateKeyPem) {
        nextSecrets.privateKeyPem = nextPrivateKeyPem;
      }
      if (nextWebhookSecret) {
        nextSecrets.webhookSecret = nextWebhookSecret;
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

      return {
        projectId,
        provider: "github",
        enabled: input.enabled,
        webhookUrl: buildProjectWebhookUrl(env, projectId, "github"),
        config: nextConfig,
        secretsStatus: {
          hasPrivateKey: Boolean(nextSecrets.privateKeyPem),
          hasWebhookSecret: Boolean(nextSecrets.webhookSecret),
        },
        updatedAt: nowIso,
      };
    }

    default: {
      const _exhaustive: never = input;
      return _exhaustive;
    }
  }
}
