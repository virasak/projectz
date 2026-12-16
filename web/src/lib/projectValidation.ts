import { CreateProjectInputSchema, type CreateProjectPayload } from "../api";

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
