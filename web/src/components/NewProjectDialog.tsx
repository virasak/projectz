import { createMemo, createStore, createUniqueId, Show } from "solid-js";
import { createProject, DEFAULT_WORK_ITEM_BUDGET, type ProjectRecord } from "../api";
import {
  type NewProjectFieldName,
  type NewProjectFormValues,
  type NewProjectValidationResult,
  validateAndBuildCreateProjectPayload,
} from "../lib/projectValidation";
import { BANNER_TONE_CLASSES } from "./StatusBadge";
import { Button } from "./ui/Button";
import { cx } from "./ui/classes";
import { Dialog, DialogClose } from "./ui/Dialog";
import {
  Field,
  FieldDescription,
  FieldError,
  FieldLabel,
  FieldLegend,
  FieldSet,
  TextArea,
  TextInput,
} from "./ui/Field";
import { AlertCircle } from "./ui/icons";

export {
  type NewProjectFieldName,
  type NewProjectFormValues,
  type NewProjectValidationResult,
  validateAndBuildCreateProjectPayload,
};

export interface NewProjectDialogProps {
  open: boolean;
  onClose: () => void;
  onCreated: (project: ProjectRecord) => Promise<void> | void;
}

interface NewProjectDialogState {
  values: NewProjectFormValues;
  touched: Partial<Record<NewProjectFieldName, boolean>>;
  submitted: boolean;
  submitError: string | null;
  submitting: boolean;
}

function createInitialProjectForm(): NewProjectDialogState {
  return {
    values: {
      key: "",
      name: "",
      description: "",
      trustBoundaryGlobsText: "",
      maxAttempts: "",
      maxFixRounds: "",
      maxAgentTurns: "",
      maxCostUsd: "",
    },
    touched: {},
    submitted: false,
    submitError: null,
    submitting: false,
  };
}

/** Modal dialog for creating a new control-plane project. */
export function NewProjectDialog(props: NewProjectDialogProps) {
  const formId = createUniqueId();

  let keyRef: HTMLInputElement | undefined;
  let nameRef: HTMLInputElement | undefined;
  let descriptionRef: HTMLTextAreaElement | undefined;
  let globsRef: HTMLTextAreaElement | undefined;
  let maxAttemptsRef: HTMLInputElement | undefined;
  let maxFixRoundsRef: HTMLInputElement | undefined;
  let maxAgentTurnsRef: HTMLInputElement | undefined;
  let maxCostUsdRef: HTMLInputElement | undefined;

  const [form, setForm] = createStore<NewProjectDialogState>(createInitialProjectForm());

  const validation = createMemo(() => validateAndBuildCreateProjectPayload(form.values));

  const markTouched = (field: NewProjectFieldName) => {
    setForm((draft) => {
      draft.touched[field] = true;
    });
  };

  const updateField = <K extends keyof NewProjectFormValues>(
    field: K,
    value: NewProjectFormValues[K]
  ) => {
    setForm((draft) => {
      draft.values[field] = value;
      draft.submitError = null;
    });
  };

  const getFieldError = (field: NewProjectFieldName): string | undefined =>
    form.touched[field] || form.submitted ? validation().fieldErrors[field] : undefined;

  const resetForm = () => {
    setForm(() => createInitialProjectForm());
  };

  const handleClose = () => {
    resetForm();
    props.onClose();
  };

  const focusField = (field: NewProjectFieldName) => {
    const map: Partial<
      Record<NewProjectFieldName, HTMLInputElement | HTMLTextAreaElement | undefined>
    > = {
      key: keyRef,
      name: nameRef,
      description: descriptionRef,
      trustBoundaryGlobs: globsRef,
      maxAttempts: maxAttemptsRef,
      maxFixRounds: maxFixRoundsRef,
      maxAgentTurns: maxAgentTurnsRef,
      maxCostUsd: maxCostUsdRef,
    };
    map[field]?.focus();
  };

  const handleSubmit = async (event: SubmitEvent) => {
    event.preventDefault();
    setForm((draft) => {
      draft.submitted = true;
    });

    const currentValidation = validation();
    if (!currentValidation.payload) {
      const firstField = currentValidation.firstInvalidField;
      if (firstField) {
        focusField(firstField);
      }
      const message =
        (firstField ? currentValidation.fieldErrors[firstField] : undefined) ??
        "Please fix the highlighted fields before creating the project.";
      setForm((draft) => {
        draft.submitError = message;
      });
      return;
    }

    setForm((draft) => {
      draft.submitting = true;
      draft.submitError = null;
    });
    try {
      const project = await createProject(currentValidation.payload);
      resetForm();
      await props.onCreated(project);
      props.onClose();
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : "Failed to create project";
      setForm((draft) => {
        draft.submitError = message;
      });
    } finally {
      setForm((draft) => {
        draft.submitting = false;
      });
    }
  };

  const keyError = () => getFieldError("key");
  const nameError = () => getFieldError("name");
  const descriptionError = () => getFieldError("description");
  const maxAttemptsError = () => getFieldError("maxAttempts");
  const maxFixRoundsError = () => getFieldError("maxFixRounds");
  const maxAgentTurnsError = () => getFieldError("maxAgentTurns");
  const maxCostUsdError = () => getFieldError("maxCostUsd");

  return (
    <Dialog
      open={props.open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) {
          handleClose();
        }
      }}
      title="Create Project"
      footer={
        <>
          <DialogClose>Cancel</DialogClose>
          <Button type="submit" form={formId} variant="primary" disabled={form.submitting}>
            {form.submitting ? "Creating…" : "Create Project"}
          </Button>
        </>
      }
    >
      <form id={formId} class="flex flex-col gap-4" onSubmit={handleSubmit} novalidate>
        <Show when={form.submitError}>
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

        <Field name="key" invalid={keyError() ? true : undefined}>
          <FieldLabel>
            Project Key <span aria-hidden="true">*</span>
          </FieldLabel>
          <TextInput
            ref={(el) => {
              keyRef = el;
            }}
            type="text"
            required
            minlength={2}
            maxlength={16}
            pattern="^[A-Z][A-Z0-9_]{1,15}$"
            autocomplete="off"
            autocorrect="off"
            autocapitalize="characters"
            spellcheck={false}
            enterkeyhint="next"
            data-autofocus=""
            placeholder="CORE"
            value={form.values.key}
            onBlur={() => markTouched("key")}
            onValueChange={(val) => updateField("key", val.toUpperCase())}
          />
          <FieldDescription>
            2–16 uppercase letters, digits, or underscores, starting with A–Z.
          </FieldDescription>
          <Show when={keyError()}>{(err) => <FieldError match>{err()}</FieldError>}</Show>
        </Field>

        <Field name="name" invalid={nameError() ? true : undefined}>
          <FieldLabel>
            Project Name <span aria-hidden="true">*</span>
          </FieldLabel>
          <TextInput
            ref={(el) => {
              nameRef = el;
            }}
            type="text"
            required
            maxlength={120}
            enterkeyhint="next"
            placeholder="Agent PM Core"
            value={form.values.name}
            onBlur={() => markTouched("name")}
            onValueChange={(val) => updateField("name", val)}
          />
          <Show when={nameError()}>{(err) => <FieldError match>{err()}</FieldError>}</Show>
        </Field>

        <Field name="description" invalid={descriptionError() ? true : undefined}>
          <FieldLabel>Description (optional)</FieldLabel>
          <TextArea
            ref={(el) => {
              descriptionRef = el;
            }}
            maxlength={2000}
            placeholder="Control plane workspace for autonomous build and review agents."
            value={form.values.description}
            onBlur={() => markTouched("description")}
            onValueChange={(val) => updateField("description", val)}
          />
          <Show when={descriptionError()}>{(err) => <FieldError match>{err()}</FieldError>}</Show>
        </Field>

        <Field name="trustBoundaryGlobs">
          <FieldLabel>Trust Boundary Globs (optional)</FieldLabel>
          <TextArea
            ref={(el) => {
              globsRef = el;
            }}
            placeholder={"src/auth/**\nsrc/migrations/**"}
            value={form.values.trustBoundaryGlobsText}
            onValueChange={(val) => updateField("trustBoundaryGlobsText", val)}
          />
          <FieldDescription>
            One glob per line (for example, <span class="font-mono">src/auth/**</span>) requiring
            human approval when modified.
          </FieldDescription>
        </Field>

        <FieldSet>
          <FieldLegend>Default Work-Item Budget (optional)</FieldLegend>
          <div class="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <Field name="maxAttempts" invalid={maxAttemptsError() ? true : undefined}>
              <FieldLabel>Max Attempts</FieldLabel>
              <TextInput
                ref={(el) => {
                  maxAttemptsRef = el;
                }}
                type="number"
                inputmode="numeric"
                min={1}
                max={100}
                step={1}
                placeholder={String(DEFAULT_WORK_ITEM_BUDGET.maxAttempts)}
                value={form.values.maxAttempts}
                onBlur={() => markTouched("maxAttempts")}
                onValueChange={(val) => updateField("maxAttempts", val)}
              />
              <Show when={maxAttemptsError()}>
                {(err) => <FieldError match>{err()}</FieldError>}
              </Show>
            </Field>

            <Field name="maxFixRounds" invalid={maxFixRoundsError() ? true : undefined}>
              <FieldLabel>Max Fix Rounds</FieldLabel>
              <TextInput
                ref={(el) => {
                  maxFixRoundsRef = el;
                }}
                type="number"
                inputmode="numeric"
                min={1}
                max={100}
                step={1}
                placeholder={String(DEFAULT_WORK_ITEM_BUDGET.maxFixRounds)}
                value={form.values.maxFixRounds}
                onBlur={() => markTouched("maxFixRounds")}
                onValueChange={(val) => updateField("maxFixRounds", val)}
              />
              <Show when={maxFixRoundsError()}>
                {(err) => <FieldError match>{err()}</FieldError>}
              </Show>
            </Field>

            <Field name="maxAgentTurns" invalid={maxAgentTurnsError() ? true : undefined}>
              <FieldLabel>Max Agent Turns</FieldLabel>
              <TextInput
                ref={(el) => {
                  maxAgentTurnsRef = el;
                }}
                type="number"
                inputmode="numeric"
                min={1}
                max={10000}
                step={1}
                placeholder={String(DEFAULT_WORK_ITEM_BUDGET.maxAgentTurns)}
                value={form.values.maxAgentTurns}
                onBlur={() => markTouched("maxAgentTurns")}
                onValueChange={(val) => updateField("maxAgentTurns", val)}
              />
              <Show when={maxAgentTurnsError()}>
                {(err) => <FieldError match>{err()}</FieldError>}
              </Show>
            </Field>

            <Field name="maxCostUsd" invalid={maxCostUsdError() ? true : undefined}>
              <FieldLabel>Max Cost USD</FieldLabel>
              <TextInput
                ref={(el) => {
                  maxCostUsdRef = el;
                }}
                type="number"
                inputmode="decimal"
                min={0.01}
                max={10000}
                step={0.5}
                placeholder={String(DEFAULT_WORK_ITEM_BUDGET.maxCostUsd)}
                value={form.values.maxCostUsd}
                onBlur={() => markTouched("maxCostUsd")}
                onValueChange={(val) => updateField("maxCostUsd", val)}
              />
              <Show when={maxCostUsdError()}>
                {(err) => <FieldError match>{err()}</FieldError>}
              </Show>
            </Field>
          </div>
        </FieldSet>
      </form>
    </Dialog>
  );
}
