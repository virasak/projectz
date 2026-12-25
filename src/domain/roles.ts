import { z } from "zod";

export const ACTOR_ROLES = [
  "human",
  "builder_agent",
  "reviewer_agent",
  "triage_agent",
  "system",
] as const;

export const ActorRoleSchema = z.enum(ACTOR_ROLES);
export type ActorRole = z.infer<typeof ActorRoleSchema>;

export const REQUIRED_SCOPES = [
  "projects:read",
  "projects:write",
  "actors:read",
  "actors:write",
  "tasks:read",
  "tasks:create",
  "tasks:write",
  "tasks:claim",
  "reviews:write",
  "approvals:request",
  "approvals:decide",
  "artifacts:read",
] as const;

export const WILDCARD_SCOPES = [
  "*",
  "projects:*",
  "actors:*",
  "tasks:*",
  "reviews:*",
  "approvals:*",
  "artifacts:*",
] as const;

export const RequiredScopeSchema = z.enum(REQUIRED_SCOPES);
export const ActorScopeSchema = z.enum([...REQUIRED_SCOPES, ...WILDCARD_SCOPES]);
export type RequiredScope = z.infer<typeof RequiredScopeSchema>;
export type ActorScope = z.infer<typeof ActorScopeSchema>;

/** Maps each granular required scope to its domain wildcard scope. */
export const WILDCARD_FOR_SCOPE: Record<RequiredScope, ActorScope> = {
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

/** Checks whether an actor holds a given permission scope directly or via wildcard. */
export function hasScope(
  actor: { scopes: readonly ActorScope[] },
  requiredScope: RequiredScope
): boolean {
  if (actor.scopes.includes("*")) {
    return true;
  }
  if (actor.scopes.includes(requiredScope)) {
    return true;
  }
  return actor.scopes.includes(WILDCARD_FOR_SCOPE[requiredScope]);
}

export const ROLE_DEFAULT_SCOPES: Record<ActorRole, readonly ActorScope[]> = {
  human: ["*"],
  builder_agent: [
    "projects:read",
    "tasks:read",
    "tasks:create",
    "tasks:claim",
    "tasks:write",
    "artifacts:read",
    "approvals:request",
  ],
  reviewer_agent: [
    "projects:read",
    "tasks:read",
    "reviews:write",
    "artifacts:read",
  ],
  triage_agent: [
    "projects:read",
    "tasks:read",
    "tasks:create",
    "tasks:write",
    "artifacts:read",
  ],
  system: [
    "projects:read",
    "tasks:read",
    "tasks:write",
    "artifacts:read",
  ],
};

export function resolveRoleMessageFromRole(
  actor: { role: ActorRole },
  requestedFromRole?: string | null
): { ok: true; fromRole: string } | { ok: false; code: "FORBIDDEN"; message: string } {
  const normalized = requestedFromRole?.trim();
  if (actor.role === "human") {
    return { ok: true, fromRole: normalized || actor.role };
  }
  if (normalized && normalized !== actor.role) {
    return {
      ok: false,
      code: "FORBIDDEN",
      message: `Actor role '${actor.role}' cannot send role messages as '${normalized}'`,
    };
  }
  return { ok: true, fromRole: actor.role };
}
