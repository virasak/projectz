import { createMemo, createSignal, createUniqueId, For, Show, untrack } from "solid-js";
import {
  ACTOR_ROLE_METADATA,
  type ActorRecord,
  type ActorRole,
  type ActorScope,
  type CreateActorPayload,
  createActorToken,
  hasScope,
  ROLE_DEFAULT_SCOPES,
  SCOPE_GROUPS,
  type UpdateActorPayload,
  updateActorRecord,
} from "../api";
import {
  type ActorTokenFieldName,
  type ActorTokenFormValues,
  type ActorTokenValidationResult,
  getRoleMeta,
  isActorRole,
  validateAndBuildCreateActorPayload,
  validateAndBuildUpdateActorPayload,
} from "../lib/actorTokenValidation";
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
import { AlertCircle, Info } from "./ui/icons";
import { Select, type SelectOption } from "./ui/Select";

export {
  type ActorTokenFieldName,
  type ActorTokenFormValues,
  type ActorTokenValidationResult,
  validateAndBuildCreateActorPayload,
  validateAndBuildUpdateActorPayload,
};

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
export function ActorTokenDialog(props: ActorTokenDialogProps) {
  const formId = createUniqueId();
  let displayNameRef: HTMLInputElement | undefined;
  let idRef: HTMLInputElement | undefined;

  const sessionKey = createMemo(() => {
    if (!props.open) {
      return "closed";
    }
    if (props.mode === "edit" && props.editingActor) {
      const a = props.editingActor;
      return `edit:${a.id}:${a.displayName}:${a.role}:${a.isActive}:${a.scopes.join(",")}`;
    }
    return `create:${props.initialRole ?? "builder_agent"}`;
  });

  const [role, setRole] = createSignal<ActorRole>(() => {
    sessionKey();
    return untrack(() =>
      props.mode === "edit" && props.editingActor
        ? props.editingActor.role
        : (props.initialRole ?? "builder_agent")
    );
  });
  const [actorId, setActorId] = createSignal<string>(() => {
    sessionKey();
    return untrack(() =>
      props.mode === "edit" && props.editingActor ? props.editingActor.id : ""
    );
  });
  const [displayName, setDisplayName] = createSignal<string>(() => {
    sessionKey();
    return untrack(() =>
      props.mode === "edit" && props.editingActor ? props.editingActor.displayName : ""
    );
  });
  const [scopes, setScopes] = createSignal<ActorScope[]>(() => {
    sessionKey();
    return untrack(() =>
      props.mode === "edit" && props.editingActor
        ? [...props.editingActor.scopes]
        : [...ROLE_DEFAULT_SCOPES[props.initialRole ?? "builder_agent"]]
    );
  });
  const [isActive, setIsActive] = createSignal<boolean>(() => {
    sessionKey();
    return untrack(() =>
      props.mode === "edit" && props.editingActor ? props.editingActor.isActive : true
    );
  });
  const [scopesCustomized, setScopesCustomized] = createSignal<boolean>(() => {
    sessionKey();
    return untrack(() => props.mode === "edit" && Boolean(props.editingActor));
  });
  const [touched, setTouched] = createSignal<Partial<Record<ActorTokenFieldName, boolean>>>(() => {
    sessionKey();
    return {};
  });
  const [submitted, setSubmitted] = createSignal<boolean>(() => {
    sessionKey();
    return false;
  });
  const [submitError, setSubmitError] = createSignal<string | null>(() => {
    sessionKey();
    return null;
  });
  const [submitting, setSubmitting] = createSignal(false);

  const validation = createMemo(() =>
    props.mode === "edit"
      ? validateAndBuildUpdateActorPayload({
          displayName: displayName(),
          role: role(),
          scopes: scopes(),
          isActive: isActive(),
        })
      : validateAndBuildCreateActorPayload({
          id: actorId(),
          displayName: displayName(),
          role: role(),
          scopes: scopes(),
        })
  );

  const markTouched = (field: ActorTokenFieldName) => {
    setTouched((prev) => (prev[field] ? prev : { ...prev, [field]: true }));
  };

  const getFieldError = (field: ActorTokenFieldName): string | undefined =>
    touched()[field] || submitted() ? validation().fieldErrors[field] : undefined;

  const handleRoleChange = (nextVal: string) => {
    if (!isActorRole(nextVal)) {
      return;
    }
    setRole(nextVal);
    if (props.mode === "create" && !scopesCustomized()) {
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
    setScopes([...ROLE_DEFAULT_SCOPES[role()]]);
    setScopesCustomized(props.mode === "edit");
    markTouched("scopes");
    setSubmitError(null);
  };

  const handleSubmit = async (event: SubmitEvent) => {
    event.preventDefault();
    setSubmitted(true);

    const currentValidation = validation();
    if (!currentValidation.payload) {
      if (currentValidation.firstInvalidField === "displayName") {
        displayNameRef?.focus();
      } else if (currentValidation.firstInvalidField === "id") {
        idRef?.focus();
      }
      const message =
        (currentValidation.firstInvalidField
          ? currentValidation.fieldErrors[currentValidation.firstInvalidField]
          : undefined) ?? "Please fix the highlighted fields before saving.";
      setSubmitError(message);
      return;
    }

    setSubmitting(true);
    setSubmitError(null);
    try {
      if (props.mode === "edit" && props.editingActor) {
        const updated = await updateActorRecord(
          props.editingActor.id,
          currentValidation.payload as UpdateActorPayload
        );
        await props.onUpdated(updated);
        props.onClose();
      } else {
        const created = await createActorToken(currentValidation.payload as CreateActorPayload);
        await props.onCreated(created);
        props.onClose();
      }
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : "Failed to save actor token settings";
      setSubmitError(message);
    } finally {
      setSubmitting(false);
    }
  };

  const roleMeta = () => getRoleMeta(role());
  const displayNameError = () => getFieldError("displayName");
  const idError = () => getFieldError("id");
  const scopesError = () => getFieldError("scopes");
  const hasBuilderAndReviewerOverlap = () =>
    role() !== "human" &&
    hasScope({ scopes: scopes() }, "tasks:claim") &&
    hasScope({ scopes: scopes() }, "reviews:write");
  const selfLacksActorsWrite = () =>
    Boolean(props.isSelf) && !hasScope({ scopes: scopes() }, "actors:write");

  return (
    <Dialog
      open={props.open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) {
          props.onClose();
        }
      }}
      title={
        props.mode === "edit" ? `Edit Actor — ${props.editingActor?.id ?? ""}` : "Create Role Token"
      }
      description={
        props.mode === "edit"
          ? "Update display name, role classification, permission scopes, or active state."
          : "Provision a new actor with role-scoped bearer authentication."
      }
      footer={
        <>
          <DialogClose>Cancel</DialogClose>
          <Button type="submit" form={formId} variant="primary" disabled={submitting()}>
            {submitting()
              ? props.mode === "edit"
                ? "Saving…"
                : "Creating…"
              : props.mode === "edit"
                ? "Save Changes"
                : "Create Token"}
          </Button>
        </>
      }
    >
      <form id={formId} class="flex flex-col gap-4" onSubmit={handleSubmit} novalidate>
        <Show when={submitError()}>
          {(err) => (
            <div
              class={cx(
                "flex items-center gap-2 rounded-lg border px-3 py-2 text-sm font-medium",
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

        <div class="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <Field name="role">
            <FieldLabel>Role</FieldLabel>
            <Select
              name="role"
              value={role()}
              onValueChange={handleRoleChange}
              options={ROLE_SELECT_OPTIONS}
            />
            <FieldDescription>{roleMeta().description}</FieldDescription>
          </Field>

          <Field name="displayName" invalid={displayNameError() ? true : undefined}>
            <FieldLabel>
              Display Name <span aria-hidden="true">*</span>
            </FieldLabel>
            <TextInput
              ref={(el) => {
                displayNameRef = el;
              }}
              type="text"
              required
              maxlength={120}
              data-autofocus=""
              placeholder={`${roleMeta().shortLabel} Agent`}
              value={displayName()}
              onBlur={() => markTouched("displayName")}
              onValueChange={(val) => {
                setDisplayName(val);
                setSubmitError(null);
              }}
            />
            <Show when={displayNameError()}>{(err) => <FieldError match>{err()}</FieldError>}</Show>
          </Field>
        </div>

        <Field name="id" invalid={idError() ? true : undefined}>
          <FieldLabel>Actor ID {props.mode === "create" ? "(optional)" : ""}</FieldLabel>
          <TextInput
            ref={(el) => {
              idRef = el;
            }}
            type="text"
            readonly={props.mode === "edit"}
            disabled={props.mode === "edit"}
            maxlength={100}
            autocorrect="off"
            autocapitalize="none"
            spellcheck={false}
            placeholder="Auto-generated ULID if blank (e.g. my-app-reviewer)"
            value={actorId()}
            class="font-mono"
            onBlur={() => markTouched("id")}
            onValueChange={(val) => {
              setActorId(val);
              setSubmitError(null);
            }}
          />
          <FieldDescription>
            {props.mode === "edit"
              ? "Actor IDs are immutable after creation because checkpoints, leases, and verdicts reference them."
              : "Optional stable identifier (must not contain '/'). Leave blank for a generated ULID."}
          </FieldDescription>
          <Show when={idError()}>{(err) => <FieldError match>{err()}</FieldError>}</Show>
        </Field>

        <FieldSet>
          <div class="flex flex-wrap items-center justify-between gap-2">
            <FieldLegend>Permission Scopes ({scopes().length} selected)</FieldLegend>
            <Button type="button" size="sm" onClick={handleApplyDefaults}>
              Apply {roleMeta().shortLabel} Defaults
            </Button>
          </div>

          <Show when={hasBuilderAndReviewerOverlap()}>
            <div
              class={cx(
                "flex items-start gap-2 rounded-lg border px-3 py-2 text-xs leading-relaxed",
                BANNER_TONE_CLASSES.info
              )}
              data-tone="info"
              role="status"
            >
              <Info class="mt-0.5 size-4 shrink-0" aria-hidden="true" />
              <span>
                Advisory: non-human actors with both <span class="font-mono">tasks:claim</span> and{" "}
                <span class="font-mono">reviews:write</span> are still blocked from reviewing their
                own builds by actor separation.
              </span>
            </div>
          </Show>

          <Show when={selfLacksActorsWrite()}>
            <div
              class={cx(
                "flex items-start gap-2 rounded-lg border px-3 py-2 text-xs leading-relaxed",
                BANNER_TONE_CLASSES.error
              )}
              data-tone="error"
              role="alert"
            >
              <AlertCircle class="mt-0.5 size-4 shrink-0" aria-hidden="true" />
              <span>
                Your own active actor must keep <span class="font-mono">actors:write</span> (or{" "}
                <span class="font-mono">*</span>) to avoid locking out admin access.
              </span>
            </div>
          </Show>

          <div class="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <For each={SCOPE_GROUPS}>
              {(group) => (
                <div class="flex flex-col gap-2 rounded-lg border border-border-subtle bg-canvas p-3">
                  <div class="text-xs font-semibold text-text-primary">{group.label}</div>
                  <div class="flex flex-col gap-2">
                    <For each={group.scopes}>
                      {(opt) => (
                        <CheckboxRow
                          name={`scope-${opt.scope}`}
                          checked={scopes().includes(opt.scope)}
                          onCheckedChange={(checked) => handleToggleScope(opt.scope, checked)}
                        >
                          <span class="flex flex-col gap-0.5">
                            <span class="font-mono text-xs font-semibold text-text-primary">
                              {opt.scope}
                            </span>
                            <span class="text-xs text-text-muted">{opt.description}</span>
                          </span>
                        </CheckboxRow>
                      )}
                    </For>
                  </div>
                </div>
              )}
            </For>
          </div>

          <Show when={scopesError()}>{(err) => <FieldError match>{err()}</FieldError>}</Show>
        </FieldSet>

        <Show when={props.mode === "edit"}>
          <Field name="isActive">
            <CheckboxRow
              name="isActive"
              checked={isActive()}
              disabled={props.isSelf}
              onCheckedChange={(checked) => {
                setIsActive(checked);
                setSubmitError(null);
              }}
            >
              Actor account is active
            </CheckboxRow>
            <FieldDescription>
              {props.isSelf
                ? "You cannot deactivate your own currently authenticated actor."
                : "Inactive actors immediately fail bearer, Cloudflare Access, and dev-header authentication."}
            </FieldDescription>
          </Field>
        </Show>
      </form>
    </Dialog>
  );
}
