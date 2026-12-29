import { createMemo, createSignal, createUniqueId, For, Show } from "solid-js";
import { type ActorScope, SCOPE_GROUPS } from "../../api";
import { BANNER_TONE_CLASSES, PILL_NEUTRAL } from "../StatusBadge";
import { Button } from "../ui/Button";
import { cx } from "../ui/classes";
import {
  CheckboxRow,
  Field,
  FieldDescription,
  FieldLabel,
  FieldLegend,
  FieldSet,
  TextInput,
} from "../ui/Field";
import { AlertCircle, CheckCircle2, ChevronDown, ShieldAlert, XCircle } from "../ui/icons";
import { Select, type SelectOption } from "../ui/Select";
import { type ApprovalFormState, HIGH_PRIVILEGE_SCOPES, ROLE_SELECT_OPTIONS } from "./helpers";

export interface ApprovalConfigFormProps {
  form: ApprovalFormState;
  projectOptions: readonly SelectOption[];
  actionError: string | null;
  submittingAction: "approve" | "deny" | null;
  onSubmit: (event: SubmitEvent) => void;
  onDisplayNameChange: (val: string) => void;
  onActorIdChange: (val: string) => void;
  onRoleChange: (val: string) => void;
  onProjectChange: (val: string) => void;
  onDecisionNoteChange: (val: string) => void;
  onApplyRoleDefaults: () => void;
  onToggleScope: (scope: ActorScope, checked: boolean) => void;
  onDeny: () => void;
}

export function ApprovalConfigForm(props: ApprovalConfigFormProps) {
  const formId = createUniqueId();
  const displayNameInputId = createUniqueId();
  const actorIdInputId = createUniqueId();
  const roleSelectId = createUniqueId();
  const projectSelectId = createUniqueId();
  const decisionNoteInputId = createUniqueId();
  const scopesPanelId = createUniqueId();

  const [scopesExpanded, setScopesExpanded] = createSignal(false);

  const hasHighPrivilegeScope = createMemo(() =>
    props.form.scopes.some((scope) => HIGH_PRIVILEGE_SCOPES.has(scope))
  );

  return (
    <form
      id={formId}
      class="flex flex-col gap-4 rounded-xl border border-border-subtle bg-surface p-5"
      onSubmit={(event) => props.onSubmit(event)}
    >
      <h2 class="m-0 text-base font-semibold text-text-primary">Approval Configuration</h2>

      <Show when={props.actionError}>
        {(err) => (
          <div
            class={cx(
              "flex items-center gap-2 rounded-lg border px-3.5 py-2.5 text-sm font-medium",
              BANNER_TONE_CLASSES.error
            )}
            role="alert"
          >
            <AlertCircle class="size-4 shrink-0" aria-hidden="true" />
            <span>{err()}</span>
          </div>
        )}
      </Show>

      <div class="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <Field>
          <FieldLabel for={displayNameInputId}>Display Name</FieldLabel>
          <TextInput
            id={displayNameInputId}
            type="text"
            maxlength={120}
            value={props.form.displayName}
            onValueChange={(val) => props.onDisplayNameChange(val)}
          />
        </Field>

        <Field>
          <FieldLabel for={actorIdInputId}>Actor ID (optional)</FieldLabel>
          <TextInput
            id={actorIdInputId}
            type="text"
            maxlength={100}
            autocomplete="off"
            autocorrect="off"
            autocapitalize="none"
            spellcheck={false}
            placeholder="Auto-generated if blank"
            value={props.form.actorId}
            class="font-mono"
            onValueChange={(val) => props.onActorIdChange(val)}
          />
          <FieldDescription>
            Leave blank to let the control plane assign an actor ID.
          </FieldDescription>
        </Field>

        <Field>
          <FieldLabel for={roleSelectId}>Role</FieldLabel>
          <Select
            id={roleSelectId}
            value={props.form.role}
            onValueChange={(val) => props.onRoleChange(val)}
            options={ROLE_SELECT_OPTIONS}
          />
        </Field>

        <Field>
          <FieldLabel for={projectSelectId}>Project (optional)</FieldLabel>
          <Select
            id={projectSelectId}
            value={props.form.projectId}
            onValueChange={(next) => props.onProjectChange(next)}
            options={props.projectOptions}
          />
        </Field>
      </div>

      <Show when={hasHighPrivilegeScope()}>
        <div
          class={cx(
            "flex items-start gap-2 rounded-lg border px-3.5 py-2.5 text-sm font-medium",
            BANNER_TONE_CLASSES.warning
          )}
          data-tone="warning"
          role="alert"
        >
          <ShieldAlert class="mt-0.5 size-4 shrink-0" aria-hidden="true" />
          <span>
            High-privilege scope warning: selected scopes include{" "}
            <span class="font-mono">
              {props.form.scopes.filter((scope) => HIGH_PRIVILEGE_SCOPES.has(scope)).join(", ")}
            </span>
            . Only grant administrative access to trusted devices.
          </span>
        </div>
      </Show>

      <FieldSet>
        <div class="flex flex-wrap items-center justify-between gap-2">
          <FieldLegend>Permission Scopes ({props.form.scopes.length} selected)</FieldLegend>
          <div class="flex items-center gap-2">
            <Button type="button" size="sm" onClick={() => props.onApplyRoleDefaults()}>
              Apply Role Defaults
            </Button>
            <Button
              type="button"
              size="sm"
              aria-expanded={scopesExpanded() ? "true" : "false"}
              aria-controls={scopesPanelId}
              onClick={() => setScopesExpanded((prev) => !prev)}
            >
              <span>{scopesExpanded() ? "Hide Scopes" : "Edit Scopes"}</span>
              <ChevronDown
                class={cx(
                  "size-3.5 shrink-0 transition-transform",
                  scopesExpanded() && "rotate-180"
                )}
                aria-hidden="true"
              />
            </Button>
          </div>
        </div>

        <div class="flex flex-wrap gap-1">
          <For each={props.form.scopes}>
            {(scope) => (
              <span
                class={cx(
                  PILL_NEUTRAL,
                  "font-mono text-[11px]",
                  HIGH_PRIVILEGE_SCOPES.has(scope) &&
                    "border-status-approval-fg/40 bg-status-approval-bg text-status-approval-fg"
                )}
              >
                {scope}
              </span>
            )}
          </For>
        </div>

        <Show when={scopesExpanded()}>
          <div id={scopesPanelId} class="mt-2 grid grid-cols-1 gap-3 sm:grid-cols-2">
            <For each={SCOPE_GROUPS}>
              {(group) => (
                <div class="flex flex-col gap-2 rounded-lg border border-border-subtle bg-canvas p-3">
                  <div class="text-xs font-semibold text-text-primary">{group.label}</div>
                  <div class="flex flex-col gap-2">
                    <For each={group.scopes}>
                      {(opt) => (
                        <CheckboxRow
                          name={`scope-${opt.scope}`}
                          checked={props.form.scopes.includes(opt.scope)}
                          onCheckedChange={(checked) => props.onToggleScope(opt.scope, checked)}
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
        </Show>
      </FieldSet>

      <Field>
        <FieldLabel for={decisionNoteInputId}>Decision Note (optional)</FieldLabel>
        <TextInput
          id={decisionNoteInputId}
          type="text"
          maxlength={500}
          placeholder="Optional audit note for this approval or denial"
          value={props.form.decisionNote}
          onValueChange={(val) => props.onDecisionNoteChange(val)}
        />
      </Field>

      <div class="flex flex-wrap items-center justify-between gap-2 border-t border-border-subtle pt-4">
        <Button
          type="button"
          variant="danger"
          disabled={props.submittingAction !== null}
          onClick={() => props.onDeny()}
        >
          <XCircle class="size-4 shrink-0" aria-hidden="true" />
          <span>{props.submittingAction === "deny" ? "Denying…" : "Deny Request"}</span>
        </Button>

        <Button type="submit" variant="approve" disabled={props.submittingAction !== null}>
          <CheckCircle2 class="size-4 shrink-0" aria-hidden="true" />
          <span>
            {props.submittingAction === "approve" ? "Approving…" : "Approve & Register Device"}
          </span>
        </Button>
      </div>
    </form>
  );
}
