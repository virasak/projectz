import { AlertCircle } from "lucide-react";
import { useId, useRef, useState, type FormEvent, type RefObject } from "react";
import {
  CreateProjectInputSchema,
  DEFAULT_WORK_ITEM_BUDGET,
  createProject,
  type CreateProjectPayload,
  type ProjectRecord,
} from "../api";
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

export interface NewProjectDialogProps {
  open: boolean;
  onClose: () => void;
  onCreated: (project: ProjectRecord) => Promise<void> | void;
}

export interface NewProjectFormValues {
  key: string;
  name: string;
  description: string;
  trustBoundaryGlobsText: string;
  maxAttempts: string;
  maxFixRounds: string;
  maxAgentTurns: string;
  maxCostUsd: string;
}

export type NewProjectFieldName =
  | "key"
  | "name"
  | "description"
  | "trustBoundaryGlobs"
  | "maxAttempts"
  | "maxFixRounds"
  | "maxAgentTurns"
  | "maxCostUsd";

export interface NewProjectValidationResult {
  payload: CreateProjectPayload | null;
  fieldErrors: Partial<Record<NewProjectFieldName, string>>;
  firstInvalidField: NewProjectFieldName | null;
}

type BudgetFieldName = "maxAttempts" | "maxFixRounds" | "maxAgentTurns" | "maxCostUsd";

interface BudgetFieldConfig {
  field: BudgetFieldName;
  integer: boolean;
  min: number;
  max: number;
  label: string;
}

const BUDGET_FIELD_CONFIGS: readonly BudgetFieldConfig[] = [
  { field: "maxAttempts", integer: true, min: 1, max: 100, label: "Max attempts" },
  { field: "maxFixRounds", integer: true, min: 1, max: 100, label: "Max fix rounds" },
  { field: "maxAgentTurns", integer: true, min: 1, max: 10000, label: "Max agent turns" },
  { field: "maxCostUsd", integer: false, min: 0.01, max: 10000, label: "Max cost USD" },
];

const FIELD_ORDER: readonly NewProjectFieldName[] = [
  "key",
  "name",
  "description",
  "trustBoundaryGlobs",
  "maxAttempts",
  "maxFixRounds",
  "maxAgentTurns",
  "maxCostUsd",
];

function isNewProjectFieldName(value: unknown): value is NewProjectFieldName {
  return typeof value === "string" && FIELD_ORDER.some((field) => field === value);
}

/** Validates form inputs against CreateProjectInputSchema and builds a creation payload. */
export function validateAndBuildCreateProjectPayload(
  values: NewProjectFormValues
): NewProjectValidationResult {
  const fieldErrors: Partial<Record<NewProjectFieldName, string>> = {};

  const trimmedKey = values.key.trim();
  if (trimmedKey.length === 0) {
    fieldErrors.key = "Project key is required.";
  } else if (trimmedKey.length < 2 || trimmedKey.length > 16) {
    fieldErrors.key = "Project key must be 2–16 characters.";
  } else if (!/^[A-Z][A-Z0-9_]*$/.test(trimmedKey)) {
    fieldErrors.key =
      "Project key must start with A–Z and use only uppercase letters, digits, or underscores.";
  }

  const trimmedName = values.name.trim();
  if (trimmedName.length === 0) {
    fieldErrors.name = "Project name is required.";
  } else if (trimmedName.length > 120) {
    fieldErrors.name = "Project name must be at most 120 characters.";
  }

  const trimmedDescription = values.description.trim();
  if (trimmedDescription.length > 2000) {
    fieldErrors.description = "Description must be at most 2000 characters.";
  }

  const trustBoundaryGlobs = values.trustBoundaryGlobsText
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0);

  const defaultBudget: NonNullable<CreateProjectPayload["defaultBudget"]> = {};
  for (const cfg of BUDGET_FIELD_CONFIGS) {
    const raw = values[cfg.field].trim();
    if (raw.length === 0) {
      continue;
    }
    const num = Number(raw);
    if (!Number.isFinite(num)) {
      fieldErrors[cfg.field] = cfg.integer
        ? `${cfg.label} must be a whole number between ${cfg.min} and ${cfg.max}.`
        : `${cfg.label} must be greater than 0 and at most ${cfg.max}.`;
      continue;
    }
    defaultBudget[cfg.field] = num;
    if (cfg.integer && (!Number.isInteger(num) || num < cfg.min || num > cfg.max)) {
      fieldErrors[cfg.field] =
        `${cfg.label} must be a whole number between ${cfg.min} and ${cfg.max}.`;
    } else if (!cfg.integer && (num <= 0 || num > cfg.max)) {
      fieldErrors[cfg.field] = `${cfg.label} must be greater than 0 and at most ${cfg.max}.`;
    }
  }

  const candidate: CreateProjectPayload = {
    key: trimmedKey,
    name: trimmedName,
    ...(trimmedDescription.length > 0 ? { description: trimmedDescription } : {}),
    ...(trustBoundaryGlobs.length > 0 ? { trustBoundaryGlobs } : {}),
    ...(Object.keys(defaultBudget).length > 0 ? { defaultBudget } : {}),
  };

  const parsed = CreateProjectInputSchema.safeParse(candidate);
  if (!parsed.success) {
    for (const issue of parsed.error.issues) {
      const target =
        issue.path[0] === "defaultBudget" && isNewProjectFieldName(issue.path[1])
          ? issue.path[1]
          : isNewProjectFieldName(issue.path[0])
            ? issue.path[0]
            : null;
      if (target && !fieldErrors[target]) {
        fieldErrors[target] = issue.message;
      }
    }
  }

  const firstInvalidField = FIELD_ORDER.find((field) => Boolean(fieldErrors[field])) ?? null;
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

/** Modal dialog for creating a new control-plane project. */
export function NewProjectDialog({ open, onClose, onCreated }: NewProjectDialogProps) {
  const formId = useId();

  const keyRef = useRef<HTMLInputElement>(null);
  const nameRef = useRef<HTMLInputElement>(null);
  const descriptionRef = useRef<HTMLTextAreaElement>(null);
  const globsRef = useRef<HTMLTextAreaElement>(null);
  const maxAttemptsRef = useRef<HTMLInputElement>(null);
  const maxFixRoundsRef = useRef<HTMLInputElement>(null);
  const maxAgentTurnsRef = useRef<HTMLInputElement>(null);
  const maxCostUsdRef = useRef<HTMLInputElement>(null);

  const [key, setKey] = useState("");
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [trustBoundaryGlobsText, setTrustBoundaryGlobsText] = useState("");
  const [maxAttempts, setMaxAttempts] = useState("");
  const [maxFixRounds, setMaxFixRounds] = useState("");
  const [maxAgentTurns, setMaxAgentTurns] = useState("");
  const [maxCostUsd, setMaxCostUsd] = useState("");
  const [touched, setTouched] = useState<Partial<Record<NewProjectFieldName, boolean>>>({});
  const [submitted, setSubmitted] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const validation = validateAndBuildCreateProjectPayload({
    key,
    name,
    description,
    trustBoundaryGlobsText,
    maxAttempts,
    maxFixRounds,
    maxAgentTurns,
    maxCostUsd,
  });

  const markTouched = (field: NewProjectFieldName) => {
    setTouched((prev) => (prev[field] ? prev : { ...prev, [field]: true }));
  };

  const getFieldError = (field: NewProjectFieldName): string | undefined =>
    touched[field] || submitted ? validation.fieldErrors[field] : undefined;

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
    onClose();
  };

  const fieldRefs: Partial<
    Record<NewProjectFieldName, RefObject<HTMLInputElement | HTMLTextAreaElement | null>>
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

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setSubmitted(true);

    if (!validation.payload) {
      const firstField = validation.firstInvalidField;
      if (firstField) {
        fieldRefs[firstField]?.current?.focus();
      }
      const message =
        (firstField ? validation.fieldErrors[firstField] : undefined) ??
        "Please fix the highlighted fields before creating the project.";
      setSubmitError(message);
      return;
    }

    setSubmitting(true);
    setSubmitError(null);
    try {
      const project = await createProject(validation.payload);
      resetForm();
      await onCreated(project);
      onClose();
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : "Failed to create project";
      setSubmitError(message);
    } finally {
      setSubmitting(false);
    }
  };

  const keyError = getFieldError("key");
  const nameError = getFieldError("name");
  const descriptionError = getFieldError("description");
  const maxAttemptsError = getFieldError("maxAttempts");
  const maxFixRoundsError = getFieldError("maxFixRounds");
  const maxAgentTurnsError = getFieldError("maxAgentTurns");
  const maxCostUsdError = getFieldError("maxCostUsd");

  return (
    <Dialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) {
          handleClose();
        }
      }}
      title="Create Project"
      footer={
        <>
          <DialogClose>Cancel</DialogClose>
          <Button type="submit" form={formId} variant="primary" disabled={submitting}>
            {submitting ? "Creating…" : "Create Project"}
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

        <Field name="key" invalid={keyError ? true : undefined}>
          <FieldLabel>
            Project Key <span aria-hidden="true">*</span>
          </FieldLabel>
          <TextInput
            ref={keyRef}
            type="text"
            required
            minLength={2}
            maxLength={16}
            pattern="^[A-Z][A-Z0-9_]{1,15}$"
            autoComplete="off"
            autoCorrect="off"
            autoCapitalize="characters"
            spellCheck={false}
            enterKeyHint="next"
            data-autofocus=""
            placeholder="CORE"
            value={key}
            onBlur={() => markTouched("key")}
            onValueChange={(val) => {
              setKey(val.toUpperCase());
              setSubmitError(null);
            }}
          />
          <FieldDescription>
            2–16 uppercase letters, digits, or underscores, starting with A–Z.
          </FieldDescription>
          {keyError ? <FieldError match>{keyError}</FieldError> : null}
        </Field>

        <Field name="name" invalid={nameError ? true : undefined}>
          <FieldLabel>
            Project Name <span aria-hidden="true">*</span>
          </FieldLabel>
          <TextInput
            ref={nameRef}
            type="text"
            required
            maxLength={120}
            enterKeyHint="next"
            placeholder="Agent PM Core"
            value={name}
            onBlur={() => markTouched("name")}
            onValueChange={(val) => {
              setName(val);
              setSubmitError(null);
            }}
          />
          {nameError ? <FieldError match>{nameError}</FieldError> : null}
        </Field>

        <Field name="description" invalid={descriptionError ? true : undefined}>
          <FieldLabel>Description (optional)</FieldLabel>
          <TextArea
            ref={descriptionRef}
            maxLength={2000}
            placeholder="Control plane workspace for autonomous build and review agents."
            value={description}
            onBlur={() => markTouched("description")}
            onValueChange={(val) => {
              setDescription(val);
              setSubmitError(null);
            }}
          />
          {descriptionError ? <FieldError match>{descriptionError}</FieldError> : null}
        </Field>

        <Field name="trustBoundaryGlobs">
          <FieldLabel>Trust Boundary Globs (optional)</FieldLabel>
          <TextArea
            ref={globsRef}
            placeholder={"src/auth/**\nsrc/migrations/**"}
            value={trustBoundaryGlobsText}
            onValueChange={(val) => {
              setTrustBoundaryGlobsText(val);
              setSubmitError(null);
            }}
          />
          <FieldDescription>
            One glob per line (for example, <span className="font-mono">src/auth/**</span>) requiring
            human approval when modified.
          </FieldDescription>
        </Field>

        <FieldSet>
          <FieldLegend>Default Work-Item Budget (optional)</FieldLegend>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <Field name="maxAttempts" invalid={maxAttemptsError ? true : undefined}>
              <FieldLabel>Max Attempts</FieldLabel>
              <TextInput
                ref={maxAttemptsRef}
                type="number"
                inputMode="numeric"
                min={1}
                max={100}
                step={1}
                placeholder={String(DEFAULT_WORK_ITEM_BUDGET.maxAttempts)}
                value={maxAttempts}
                onBlur={() => markTouched("maxAttempts")}
                onValueChange={(val) => {
                  setMaxAttempts(val);
                  setSubmitError(null);
                }}
              />
              {maxAttemptsError ? <FieldError match>{maxAttemptsError}</FieldError> : null}
            </Field>

            <Field name="maxFixRounds" invalid={maxFixRoundsError ? true : undefined}>
              <FieldLabel>Max Fix Rounds</FieldLabel>
              <TextInput
                ref={maxFixRoundsRef}
                type="number"
                inputMode="numeric"
                min={1}
                max={100}
                step={1}
                placeholder={String(DEFAULT_WORK_ITEM_BUDGET.maxFixRounds)}
                value={maxFixRounds}
                onBlur={() => markTouched("maxFixRounds")}
                onValueChange={(val) => {
                  setMaxFixRounds(val);
                  setSubmitError(null);
                }}
              />
              {maxFixRoundsError ? <FieldError match>{maxFixRoundsError}</FieldError> : null}
            </Field>

            <Field name="maxAgentTurns" invalid={maxAgentTurnsError ? true : undefined}>
              <FieldLabel>Max Agent Turns</FieldLabel>
              <TextInput
                ref={maxAgentTurnsRef}
                type="number"
                inputMode="numeric"
                min={1}
                max={10000}
                step={1}
                placeholder={String(DEFAULT_WORK_ITEM_BUDGET.maxAgentTurns)}
                value={maxAgentTurns}
                onBlur={() => markTouched("maxAgentTurns")}
                onValueChange={(val) => {
                  setMaxAgentTurns(val);
                  setSubmitError(null);
                }}
              />
              {maxAgentTurnsError ? <FieldError match>{maxAgentTurnsError}</FieldError> : null}
            </Field>

            <Field name="maxCostUsd" invalid={maxCostUsdError ? true : undefined}>
              <FieldLabel>Max Cost USD</FieldLabel>
              <TextInput
                ref={maxCostUsdRef}
                type="number"
                inputMode="decimal"
                min={0.01}
                max={10000}
                step={0.5}
                placeholder={String(DEFAULT_WORK_ITEM_BUDGET.maxCostUsd)}
                value={maxCostUsd}
                onBlur={() => markTouched("maxCostUsd")}
                onValueChange={(val) => {
                  setMaxCostUsd(val);
                  setSubmitError(null);
                }}
              />
              {maxCostUsdError ? <FieldError match>{maxCostUsdError}</FieldError> : null}
            </Field>
          </div>
        </FieldSet>
      </form>
    </Dialog>
  );
}
