import { z } from "zod";
import { ActorRowSchema, ActorScopeSchema } from "../domain/schemas";
import type { ActorScope, AuthenticatedActor, RequiredScope } from "../domain/types";
import { DomainError } from "../lib/errors";
import { parseJsonWithSchema } from "../lib/json";
import { verifyCfAccessJwt } from "./cf-access";
import { sha256Hex, timingSafeEqualHex } from "./crypto";

function parseScopes(scopesJson: string): ActorScope[] {
  return parseJsonWithSchema(
    scopesJson,
    z.array(ActorScopeSchema),
    "actors.scopes_json",
    "UNAUTHORIZED"
  );
}

function rowToActor(
  rawRow: unknown,
  authSource: AuthenticatedActor["authSource"]
): AuthenticatedActor {
  const rowParsed = ActorRowSchema.safeParse(rawRow);
  if (!rowParsed.success) {
    throw new DomainError("UNAUTHORIZED", "Invalid actor record");
  }
  const row = rowParsed.data;
  if (row.is_active !== 1) {
    throw new DomainError("FORBIDDEN", "Actor account is inactive");
  }
  return {
    id: row.id,
    displayName: row.display_name,
    role: row.role,
    scopes: parseScopes(row.scopes_json),
    authSource,
  };
}

/** Authenticates an incoming HTTP or WebSocket request into an AuthenticatedActor. */
export async function authenticateRequest(
  request: Request,
  env: Env
): Promise<AuthenticatedActor> {
  const authHeader = request.headers.get("Authorization");
  if (authHeader !== null) {
    const match = /^Bearer\s+(.+)$/i.exec(authHeader.trim());
    if (!match || !match[1]) {
      throw new DomainError("UNAUTHORIZED", "Invalid Authorization header format");
    }
    const rawToken = match[1].trim();
    const tokenHash = await sha256Hex(rawToken);
    const row = await env.DB.prepare(
      "SELECT id, display_name, role, token_hash, scopes_json, is_active, created_at FROM actors WHERE token_hash = ? AND is_active = 1 LIMIT 1"
    )
      .bind(tokenHash)
      .first();

    if (!row) {
      throw new DomainError("UNAUTHORIZED", "Invalid or inactive bearer token");
    }
    const parsed = ActorRowSchema.safeParse(row);
    if (!parsed.success || !parsed.data.token_hash || !timingSafeEqualHex(parsed.data.token_hash, tokenHash)) {
      throw new DomainError("UNAUTHORIZED", "Invalid or inactive bearer token");
    }
    return rowToActor(parsed.data, "bearer");
  }

  const cfAssertion = request.headers.get("Cf-Access-Jwt-Assertion");
  if (cfAssertion) {
    if (!env.CF_ACCESS_TEAM_DOMAIN || !env.CF_ACCESS_AUD) {
      throw new DomainError("UNAUTHORIZED", "Cloudflare Access configuration is missing");
    }
    const claims = await verifyCfAccessJwt(
      cfAssertion,
      env.CF_ACCESS_TEAM_DOMAIN,
      env.CF_ACCESS_AUD
    );
    const candidateId = claims.email ?? claims.sub;
    if (candidateId) {
      const existing = await env.DB.prepare(
        "SELECT id, display_name, role, token_hash, scopes_json, is_active, created_at FROM actors WHERE id = ? LIMIT 1"
      )
        .bind(candidateId)
        .first();
      if (existing) {
        return rowToActor(existing, "cf_access");
      }
    }
    return {
      id: candidateId ?? "cf-access-user",
      displayName: claims.name ?? claims.email ?? "Access User",
      role: "human",
      scopes: ["*"],
      authSource: "cf_access",
    };
  }

  if (env.DEV_BYPASS_AUTH === "true") {
    const devActorId = request.headers.get("X-Dev-Actor-Id")?.trim();
    if (devActorId) {
      const existing = await env.DB.prepare(
        "SELECT id, display_name, role, token_hash, scopes_json, is_active, created_at FROM actors WHERE id = ? LIMIT 1"
      )
        .bind(devActorId)
        .first();
      if (existing) {
        return rowToActor(existing, "dev_bypass");
      }
      return {
        id: devActorId,
        displayName: devActorId,
        role: "human",
        scopes: ["*"],
        authSource: "dev_bypass",
      };
    }
    return {
      id: "dev-human",
      displayName: "Local Developer",
      role: "human",
      scopes: ["*"],
      authSource: "dev_bypass",
    };
  }

  throw new DomainError("UNAUTHORIZED", "Missing authentication credentials");
}

const WILDCARD_FOR_SCOPE: Record<RequiredScope, ActorScope> = {
  "projects:read": "projects:*",
  "projects:write": "projects:*",
  "actors:read": "actors:*",
  "actors:write": "actors:*",
  "tasks:read": "tasks:*",
  "tasks:create": "tasks:*",
  "tasks:write": "tasks:*",
  "tasks:claim": "tasks:*",
  "reviews:write": "reviews:*",
  "approvals:request": "approvals:*",
  "approvals:decide": "approvals:*",
  "artifacts:read": "artifacts:*",
};

/** Checks whether an actor holds a given permission scope. */
export function hasScope(actor: AuthenticatedActor, requiredScope: RequiredScope): boolean {
  if (actor.scopes.includes("*")) {
    return true;
  }
  if (actor.scopes.includes(requiredScope)) {
    return true;
  }
  return actor.scopes.includes(WILDCARD_FOR_SCOPE[requiredScope]);
}

/** Throws a 403 FORBIDDEN DomainError if the actor lacks the required scope. */
export function requireScope(actor: AuthenticatedActor, requiredScope: RequiredScope): void {
  if (!hasScope(actor, requiredScope)) {
    throw new DomainError(
      "FORBIDDEN",
      `Actor '${actor.id}' lacks required scope '${requiredScope}'`
    );
  }
}
