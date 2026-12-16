import { createMemo, createSignal, createUniqueId, Show } from "solid-js";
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

  const [key, setKey] = createSignal("");
  const [name, setName] = createSignal("");
  const [description, setDescription] = createSignal("");
  const [trustBoundaryGlobsText, setTrustBoundaryGlobsText] = createSignal("");
  const [maxAttempts, setMaxAttempts] = createSignal("");
  const [maxFixRounds, setMaxFixRounds] = createSignal("");
  const [maxAgentTurns, setMaxAgentTurns] = createSignal("");
  const [maxCostUsd, setMaxCostUsd] = createSignal("");
  const [touched, setTouched] = createSignal<Partial<Record<NewProjectFieldName, boolean>>>({});
  const [submitted, setSubmitted] = createSignal(false);
  const [submitError, setSubmitError] = createSignal<string | null>(null);
  const [submitting, setSubmitting] = createSignal(false);

  const validation = createMemo(() =>
    validateAndBuildCreateProjectPayload({
      key: key(),
      name: name(),
      description: description(),
      trustBoundaryGlobsText: trustBoundaryGlobsText(),
      maxAttempts: maxAttempts(),
      maxFixRounds: maxFixRounds(),
      maxAgentTurns: maxAgentTurns(),
      maxCostUsd: maxCostUsd(),
    })
  );

  const markTouched = (field: NewProjectFieldName) => {
    setTouched((prev) => (prev[field] ? prev : { ...prev, [field]: true }));
  };

  const getFieldError = (field: NewProjectFieldName): string | undefined =>
    touched()[field] || submitted() ? validation().fieldErrors[field] : undefined;

  const resetForm = () => {
    setKey("");
    setName("");
    setDescription("");
    setTrustBoundaryGlobsText("");
    setMaxAttempts("");
    setMaxFixRounds("");
    setMaxAgentTurns("");
    setMaxCostUsd("");
    setTouched({});
    setSubmitted(false);
    setSubmitError(null);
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
    setSubmitted(true);

    const currentValidation = validation();
    if (!currentValidation.payload) {
      const firstField = currentValidation.firstInvalidField;
      if (firstField) {
        focusField(firstField);
      }
      const message =
        (firstField ? currentValidation.fieldErrors[firstField] : undefined) ??
        "Please fix the highlighted fields before creating the project.";
      setSubmitError(message);
      return;
    }

    setSubmitting(true);
    setSubmitError(null);
    try {
      const project = await createProject(currentValidation.payload);
      resetForm();
      await props.onCreated(project);
      props.onClose();
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : "Failed to create project";
      setSubmitError(message);
    } finally {
      setSubmitting(false);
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
          <Button type="submit" form={formId} variant="primary" disabled={submitting()}>
            {submitting() ? "Creating…" : "Create Project"}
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
            value={key()}
            onBlur={() => markTouched("key")}
            onValueChange={(val) => {
              setKey(val.toUpperCase());
              setSubmitError(null);
            }}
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
            value={name()}
            onBlur={() => markTouched("name")}
            onValueChange={(val) => {
              setName(val);
              setSubmitError(null);
            }}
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
            value={description()}
            onBlur={() => markTouched("description")}
            onValueChange={(val) => {
              setDescription(val);
              setSubmitError(null);
            }}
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
            value={trustBoundaryGlobsText()}
            onValueChange={(val) => {
              setTrustBoundaryGlobsText(val);
              setSubmitError(null);
            }}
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
                value={maxAttempts()}
                onBlur={() => markTouched("maxAttempts")}
                onValueChange={(val) => {
                  setMaxAttempts(val);
                  setSubmitError(null);
                }}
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
                value={maxFixRounds()}
                onBlur={() => markTouched("maxFixRounds")}
                onValueChange={(val) => {
                  setMaxFixRounds(val);
                  setSubmitError(null);
                }}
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
                value={maxAgentTurns()}
                onBlur={() => markTouched("maxAgentTurns")}
                onValueChange={(val) => {
                  setMaxAgentTurns(val);
                  setSubmitError(null);
                }}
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
                value={maxCostUsd()}
                onBlur={() => markTouched("maxCostUsd")}
                onValueChange={(val) => {
                  setMaxCostUsd(val);
                  setSubmitError(null);
                }}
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
