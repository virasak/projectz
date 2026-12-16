import { AlertCircle, Info } from "lucide-react";
import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import {
  ACTOR_ROLE_METADATA,
  CreateActorInputSchema,
  ROLE_DEFAULT_SCOPES,
  SCOPE_GROUPS,
  UpdateActorInputSchema,
  createActorToken,
  hasScope,
  updateActorRecord,
  type ActorRecord,
  type ActorRole,
  type ActorRoleMetadata,
  type ActorScope,
  type CreateActorPayload,
  type UpdateActorPayload,
} from "../api";
import { BANNER_TONE_CLASSES } from "./StatusBadge";
import { Button } from "./ui/Button";
import { cx } from "./ui/classes";
import { Dialog, DialogClose } from "./ui/Dialog";
import {
  CheckboxRow,
  Field,
  FieldDescription,
  FieldError,
  FieldLabel,
  FieldLegend,
  FieldSet,
  TextInput,
} from "./ui/Field";
import { Select, type SelectOption } from "./ui/Select";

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

function isActorRole(value: string): value is ActorRole {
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

function getRoleMeta(role: ActorRole): ActorRoleMetadata {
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

export interface ActorTokenDialogProps {
  open: boolean;
  mode: "create" | "edit";
  initialRole?: ActorRole;
  editingActor?: ActorRecord | null;
  isSelf?: boolean;
  onClose: () => void;
  onCreated: (result: { actor: ActorRecord; token: string }) => Promise<void> | void;
  onUpdated: (actor: ActorRecord) => Promise<void> | void;
}

const ROLE_SELECT_OPTIONS: readonly SelectOption[] = ACTOR_ROLE_METADATA.map((meta) => ({
  value: meta.role,
  label: `${meta.label} (${meta.role})`,
}));

/** Dialog for provisioning a new role-scoped actor token or editing an existing actor. */
export function ActorTokenDialog({
  open,
  mode,
  initialRole = "builder_agent",
  editingActor = null,
  isSelf = false,
  onClose,
  onCreated,
  onUpdated,
}: ActorTokenDialogProps) {
  const formId = useId();
  const displayNameRef = useRef<HTMLInputElement>(null);
  const idRef = useRef<HTMLInputElement>(null);

  const [role, setRole] = useState<ActorRole>(initialRole);
  const [actorId, setActorId] = useState("");
  const [displayName, setDisplayName] = useState("");
  const [scopes, setScopes] = useState<ActorScope[]>(() => [...ROLE_DEFAULT_SCOPES[initialRole]]);
  const [isActive, setIsActive] = useState(true);
  const [scopesCustomized, setScopesCustomized] = useState(false);
  const [touched, setTouched] = useState<Partial<Record<ActorTokenFieldName, boolean>>>({});
  const [submitted, setSubmitted] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    if (!open) {
      return;
    }
    if (mode === "edit" && editingActor) {
      setRole(editingActor.role);
      setActorId(editingActor.id);
      setDisplayName(editingActor.displayName);
      setScopes([...editingActor.scopes]);
      setIsActive(editingActor.isActive);
      setScopesCustomized(true);
    } else {
      setRole(initialRole);
      setActorId("");
      setDisplayName("");
      setScopes([...ROLE_DEFAULT_SCOPES[initialRole]]);
      setIsActive(true);
      setScopesCustomized(false);
    }
    setTouched({});
    setSubmitted(false);
    setSubmitError(null);
  }, [open, mode, initialRole, editingActor]);

  const validation =
    mode === "edit"
      ? validateAndBuildUpdateActorPayload({ displayName, role, scopes, isActive })
      : validateAndBuildCreateActorPayload({ id: actorId, displayName, role, scopes });

  const markTouched = (field: ActorTokenFieldName) => {
    setTouched((prev) => (prev[field] ? prev : { ...prev, [field]: true }));
  };

  const getFieldError = (field: ActorTokenFieldName): string | undefined =>
    touched[field] || submitted ? validation.fieldErrors[field] : undefined;

  const handleRoleChange = (nextVal: string) => {
    if (!isActorRole(nextVal)) {
      return;
    }
    setRole(nextVal);
    if (mode === "create" && !scopesCustomized) {
      setScopes([...ROLE_DEFAULT_SCOPES[nextVal]]);
    }
    setSubmitError(null);
  };

  const handleToggleScope = (scope: ActorScope, checked: boolean) => {
    setScopesCustomized(true);
    markTouched("scopes");
    setSubmitError(null);
    setScopes((prev) => {
      if (checked) {
        return prev.includes(scope) ? prev : [...prev, scope];
      }
      return prev.filter((item) => item !== scope);
    });
  };

  const handleApplyDefaults = () => {
    setScopes([...ROLE_DEFAULT_SCOPES[role]]);
    setScopesCustomized(mode === "edit");
    markTouched("scopes");
    setSubmitError(null);
  };

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setSubmitted(true);

    if (!validation.payload) {
      if (validation.firstInvalidField === "displayName") {
        displayNameRef.current?.focus();
      } else if (validation.firstInvalidField === "id") {
        idRef.current?.focus();
      }
      const message =
        (validation.firstInvalidField
          ? validation.fieldErrors[validation.firstInvalidField]
          : undefined) ?? "Please fix the highlighted fields before saving.";
      setSubmitError(message);
      return;
    }

    setSubmitting(true);
    setSubmitError(null);
    try {
      if (mode === "edit" && editingActor) {
        const updated = await updateActorRecord(
          editingActor.id,
          validation.payload as UpdateActorPayload
        );
        await onUpdated(updated);
        onClose();
      } else {
        const created = await createActorToken(validation.payload as CreateActorPayload);
        await onCreated(created);
        onClose();
      }
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : "Failed to save actor token settings";
      setSubmitError(message);
    } finally {
      setSubmitting(false);
    }
  };

  const roleMeta = getRoleMeta(role);
  const displayNameError = getFieldError("displayName");
  const idError = getFieldError("id");
  const scopesError = getFieldError("scopes");
  const hasBuilderAndReviewerOverlap =
    role !== "human" &&
    hasScope({ scopes }, "tasks:claim") &&
    hasScope({ scopes }, "reviews:write");
  const selfLacksActorsWrite = isSelf && !hasScope({ scopes }, "actors:write");

  return (
    <Dialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) {
          onClose();
        }
      }}
      title={mode === "edit" ? `Edit Actor — ${editingActor?.id ?? ""}` : "Create Role Token"}
      description={
        mode === "edit"
          ? "Update display name, role classification, permission scopes, or active state."
          : "Provision a new actor with role-scoped bearer authentication."
      }
      footer={
        <>
          <DialogClose>Cancel</DialogClose>
          <Button type="submit" form={formId} variant="primary" disabled={submitting}>
            {submitting
              ? mode === "edit"
                ? "Saving…"
                : "Creating…"
              : mode === "edit"
                ? "Save Changes"
                : "Create Token"}
          </Button>
        </>
      }
    >
      <form id={formId} className="flex flex-col gap-4" onSubmit={handleSubmit} noValidate>
        {submitError ? (
          <div
            className={cx(
              "flex items-center gap-2 rounded-lg border px-3 py-2 text-sm font-medium",
              BANNER_TONE_CLASSES.error
            )}
            data-tone="error"
            role="alert"
          >
            <AlertCircle className="size-4 shrink-0" aria-hidden="true" />
            <span>{submitError}</span>
          </div>
        ) : null}

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <Field name="role">
            <FieldLabel>Role</FieldLabel>
            <Select
              name="role"
              value={role}
              onValueChange={handleRoleChange}
              options={ROLE_SELECT_OPTIONS}
            />
            <FieldDescription>{roleMeta.description}</FieldDescription>
          </Field>

          <Field name="displayName" invalid={displayNameError ? true : undefined}>
            <FieldLabel>
              Display Name <span aria-hidden="true">*</span>
            </FieldLabel>
            <TextInput
              ref={displayNameRef}
              type="text"
              required
              maxLength={120}
              data-autofocus=""
              placeholder={`${roleMeta.shortLabel} Agent`}
              value={displayName}
              onBlur={() => markTouched("displayName")}
              onValueChange={(val) => {
                setDisplayName(val);
                setSubmitError(null);
              }}
            />
            {displayNameError ? <FieldError match>{displayNameError}</FieldError> : null}
          </Field>
        </div>

        <Field name="id" invalid={idError ? true : undefined}>
          <FieldLabel>Actor ID {mode === "create" ? "(optional)" : ""}</FieldLabel>
          <TextInput
            ref={idRef}
            type="text"
            readOnly={mode === "edit"}
            disabled={mode === "edit"}
            maxLength={100}
            autoCorrect="off"
            autoCapitalize="none"
            spellCheck={false}
            placeholder="Auto-generated ULID if blank (e.g. my-app-reviewer)"
            value={actorId}
            className="font-mono"
            onBlur={() => markTouched("id")}
            onValueChange={(val) => {
              setActorId(val);
              setSubmitError(null);
            }}
          />
          <FieldDescription>
            {mode === "edit"
              ? "Actor IDs are immutable after creation because checkpoints, leases, and verdicts reference them."
              : "Optional stable identifier (must not contain '/'). Leave blank for a generated ULID."}
          </FieldDescription>
          {idError ? <FieldError match>{idError}</FieldError> : null}
        </Field>

        <FieldSet>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <FieldLegend>Permission Scopes ({scopes.length} selected)</FieldLegend>
            <Button type="button" size="sm" onClick={handleApplyDefaults}>
              Apply {roleMeta.shortLabel} Defaults
            </Button>
          </div>

          {hasBuilderAndReviewerOverlap ? (
            <div
              className={cx(
                "flex items-start gap-2 rounded-lg border px-3 py-2 text-xs leading-relaxed",
                BANNER_TONE_CLASSES.info
              )}
              data-tone="info"
              role="status"
            >
              <Info className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
              <span>
                Advisory: non-human actors with both <span className="font-mono">tasks:claim</span>{" "}
                and <span className="font-mono">reviews:write</span> are still blocked from
                reviewing their own builds by actor separation.
              </span>
            </div>
          ) : null}

          {selfLacksActorsWrite ? (
            <div
              className={cx(
                "flex items-start gap-2 rounded-lg border px-3 py-2 text-xs leading-relaxed",
                BANNER_TONE_CLASSES.error
              )}
              data-tone="error"
              role="alert"
            >
              <AlertCircle className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
              <span>
                Your own active actor must keep <span className="font-mono">actors:write</span> (or{" "}
                <span className="font-mono">*</span>) to avoid locking out admin access.
              </span>
            </div>
          ) : null}

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            {SCOPE_GROUPS.map((group) => (
              <div
                key={group.id}
                className="flex flex-col gap-2 rounded-lg border border-border-subtle bg-canvas p-3"
              >
                <div className="text-xs font-semibold text-text-primary">{group.label}</div>
                <div className="flex flex-col gap-2">
                  {group.scopes.map((opt) => (
                    <CheckboxRow
                      key={opt.scope}
                      name={`scope-${opt.scope}`}
                      checked={scopes.includes(opt.scope)}
                      onCheckedChange={(checked) => handleToggleScope(opt.scope, checked)}
                    >
                      <span className="flex flex-col gap-0.5">
                        <span className="font-mono text-xs font-semibold text-text-primary">
                          {opt.scope}
                        </span>
                        <span className="text-xs text-text-muted">{opt.description}</span>
                      </span>
                    </CheckboxRow>
                  ))}
                </div>
              </div>
            ))}
          </div>

          {scopesError ? <FieldError match>{scopesError}</FieldError> : null}
        </FieldSet>

        {mode === "edit" ? (
          <Field name="isActive">
            <CheckboxRow
              name="isActive"
              checked={isActive}
              disabled={isSelf}
              onCheckedChange={(checked) => {
                setIsActive(checked);
                setSubmitError(null);
              }}
            >
              Actor account is active
            </CheckboxRow>
            <FieldDescription>
              {isSelf
                ? "You cannot deactivate your own currently authenticated actor."
                : "Inactive actors immediately fail bearer, Cloudflare Access, and dev-header authentication."}
            </FieldDescription>
          </Field>
        ) : null}
      </form>
    </Dialog>
  );
}
