import {
  ACTOR_ROLE_METADATA,
  type ActorRole,
  type ActorRoleMetadata,
  type ActorScope,
  CreateActorInputSchema,
  type CreateActorPayload,
  ROLE_DEFAULT_SCOPES,
  UpdateActorInputSchema,
  type UpdateActorPayload,
} from "../api";

export interface ActorTokenFormValues {
  id: string;
  displayName: string;
  role: ActorRole;
  scopes: readonly ActorScope[];
}

export type ActorTokenFieldName = "id" | "displayName" | "role" | "scopes";

export interface ActorTokenValidationResult<TPayload> {
  payload: TPayload | null;
  fieldErrors: Partial<Record<ActorTokenFieldName, string>>;
  firstInvalidField: ActorTokenFieldName | null;
}

const CREATE_FIELD_ORDER: readonly ActorTokenFieldName[] = ["role", "displayName", "id", "scopes"];
const EDIT_FIELD_ORDER: readonly ActorTokenFieldName[] = ["role", "displayName", "scopes"];

export function isActorRole(value: string): value is ActorRole {
  return ACTOR_ROLE_METADATA.some((meta) => meta.role === value);
}

const FALLBACK_ROLE_META: ActorRoleMetadata = {
  role: "builder_agent",
  label: "Builder Agent",
  shortLabel: "Builder",
  description:
    "Claims ready tasks, saves checkpoints, opens pull requests, and requests approval gates.",
  defaultScopes: ROLE_DEFAULT_SCOPES.builder_agent,
};

export function getRoleMeta(role: ActorRole): ActorRoleMetadata {
  return ACTOR_ROLE_METADATA.find((meta) => meta.role === role) ?? FALLBACK_ROLE_META;
}

function validateSharedFields(
  values: { displayName: string; role: ActorRole; scopes: readonly ActorScope[] },
  fieldErrors: Partial<Record<ActorTokenFieldName, string>>
): void {
  const trimmedName = values.displayName.trim();
  if (trimmedName.length === 0) {
    fieldErrors.displayName = "Display name is required.";
  } else if (trimmedName.length > 120) {
    fieldErrors.displayName = "Display name must be at most 120 characters.";
  }

  if (values.scopes.length === 0) {
    fieldErrors.scopes = "Select at least one permission scope.";
  }
}

/** Validates form values against CreateActorInputSchema and returns a create payload. */
export function validateAndBuildCreateActorPayload(
  values: ActorTokenFormValues
): ActorTokenValidationResult<CreateActorPayload> {
  const fieldErrors: Partial<Record<ActorTokenFieldName, string>> = {};
  validateSharedFields(values, fieldErrors);

  const trimmedId = values.id.trim();
  if (trimmedId.length > 100) {
    fieldErrors.id = "Actor ID must be at most 100 characters.";
  } else if (trimmedId.includes("/")) {
    fieldErrors.id = "Actor ID must not contain '/'.";
  }

  const candidate: CreateActorPayload = {
    ...(trimmedId.length > 0 ? { id: trimmedId } : {}),
    displayName: values.displayName.trim(),
    role: values.role,
    scopes: [...values.scopes],
  };

  const parsed = CreateActorInputSchema.safeParse(candidate);
  if (!parsed.success) {
    for (const issue of parsed.error.issues) {
      const firstPath = issue.path[0];
      if (
        (firstPath === "id" ||
          firstPath === "displayName" ||
          firstPath === "role" ||
          firstPath === "scopes") &&
        !fieldErrors[firstPath]
      ) {
        fieldErrors[firstPath] = issue.message;
      }
    }
  }

  const firstInvalidField = CREATE_FIELD_ORDER.find((f) => Boolean(fieldErrors[f])) ?? null;
  if (firstInvalidField !== null || !parsed.success) {
    return {
      payload: null,
      fieldErrors,
      firstInvalidField,
    };
  }

  return {
    payload: parsed.data,
    fieldErrors: {},
    firstInvalidField: null,
  };
}

/** Validates form values against UpdateActorInputSchema and returns an update payload. */
export function validateAndBuildUpdateActorPayload(values: {
  displayName: string;
  role: ActorRole;
  scopes: readonly ActorScope[];
  isActive: boolean;
}): ActorTokenValidationResult<UpdateActorPayload> {
  const fieldErrors: Partial<Record<ActorTokenFieldName, string>> = {};
  validateSharedFields(values, fieldErrors);

  const candidate: UpdateActorPayload = {
    displayName: values.displayName.trim(),
    role: values.role,
    scopes: [...values.scopes],
    isActive: values.isActive,
  };

  const parsed = UpdateActorInputSchema.safeParse(candidate);
  if (!parsed.success) {
    for (const issue of parsed.error.issues) {
      const firstPath = issue.path[0];
      if (
        (firstPath === "displayName" || firstPath === "role" || firstPath === "scopes") &&
        !fieldErrors[firstPath]
      ) {
        fieldErrors[firstPath] = issue.message;
      }
    }
  }

  const firstInvalidField = EDIT_FIELD_ORDER.find((f) => Boolean(fieldErrors[f])) ?? null;
  if (firstInvalidField !== null || !parsed.success) {
    return {
      payload: null,
      fieldErrors,
      firstInvalidField,
    };
  }

  return {
    payload: parsed.data,
    fieldErrors: {},
    firstInvalidField: null,
  };
}
