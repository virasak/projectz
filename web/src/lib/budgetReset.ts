import {
  type WorkItemBudget,
  WorkItemBudgetPartialSchema,
  WorkItemBudgetSchema,
  type WorkItemRecord,
} from "../api";

export interface QuarantineResetInputs {
  maxAttempts: string;
  maxFixRounds: string;
  maxAgentTurns: string;
  maxCostUsd: string;
}

export type QuarantineResetField = keyof QuarantineResetInputs;

export type QuarantineResetItem = Pick<
  WorkItemRecord,
  "budget" | "attemptsUsed" | "fixRoundsUsed" | "turnsUsed" | "costUsdUsed"
>;

export interface QuarantineResetValidationResult {
  budgetOverride: Partial<WorkItemBudget> | null;
  fieldErrors: Partial<Record<QuarantineResetField, string>>;
}

export interface QuarantineResetFieldConfig {
  readonly field: QuarantineResetField;
  readonly label: string;
  readonly min: number;
  readonly max: number;
  readonly step: number;
  readonly inputmode: "numeric" | "decimal";
  readonly integer: boolean;
  readonly counterKey: keyof Pick<
    QuarantineResetItem,
    "attemptsUsed" | "fixRoundsUsed" | "turnsUsed" | "costUsdUsed"
  >;
  readonly breachMode: "gte" | "gt";
}

export const QUARANTINE_RESET_FIELD_CONFIGS: readonly QuarantineResetFieldConfig[] = [
  {
    field: "maxAttempts",
    label: "New Max Attempts",
    min: 1,
    max: 100,
    step: 1,
    inputmode: "numeric",
    integer: true,
    counterKey: "attemptsUsed",
    breachMode: "gte",
  },
  {
    field: "maxFixRounds",
    label: "New Max Fix Rounds",
    min: 1,
    max: 100,
    step: 1,
    inputmode: "numeric",
    integer: true,
    counterKey: "fixRoundsUsed",
    breachMode: "gte",
  },
  {
    field: "maxAgentTurns",
    label: "New Max Agent Turns",
    min: 1,
    max: 10_000,
    step: 1,
    inputmode: "numeric",
    integer: true,
    counterKey: "turnsUsed",
    breachMode: "gt",
  },
  {
    field: "maxCostUsd",
    label: "New Max Cost USD",
    min: 0.01,
    max: 10_000,
    step: 0.5,
    inputmode: "decimal",
    integer: false,
    counterKey: "costUsdUsed",
    breachMode: "gt",
  },
] as const;

export const QUARANTINE_RESET_HELPER_TEXT =
  "Leave a field blank to keep its cap and reset that counter to 0.";

const FIELD_KEYS = new Set<QuarantineResetField>([
  "maxAttempts",
  "maxFixRounds",
  "maxAgentTurns",
  "maxCostUsd",
]);

function isBreached(used: number, cap: number, mode: "gte" | "gt"): boolean {
  return mode === "gte" ? used >= cap : used > cap;
}

function getRangeErrorMessage(cfg: QuarantineResetFieldConfig): string {
  if (cfg.field === "maxCostUsd") {
    return "Must be greater than 0 and at most 10000.";
  }
  return `Must be a whole number between ${cfg.min} and ${cfg.max}.`;
}

function getBreachedErrorMessage(field: QuarantineResetField, used: number): string {
  switch (field) {
    case "maxAttempts":
      return `Must be greater than attempts used (${used}), or leave blank to reset to 0.`;
    case "maxFixRounds":
      return `Must be greater than fix rounds used (${used}), or leave blank to reset to 0.`;
    case "maxAgentTurns":
      return `Must be at least turns used (${used}), or leave blank to reset to 0.`;
    case "maxCostUsd":
      return `Must be at least spend used ($${used.toFixed(2)}), or leave blank to reset to 0.`;
  }
}

export function getDefaultQuarantineResetInputs(item: QuarantineResetItem): QuarantineResetInputs {
  const { maxAttempts, maxFixRounds, maxAgentTurns, maxCostUsd } = item.budget;
  const { attemptsUsed, fixRoundsUsed, turnsUsed, costUsdUsed } = item;

  const attemptsDefault = isBreached(attemptsUsed, maxAttempts, "gte")
    ? attemptsUsed >= 100
      ? ""
      : String(Math.min(100, Math.max(maxAttempts + 2, attemptsUsed + 1)))
    : String(maxAttempts);

  const fixRoundsDefault = isBreached(fixRoundsUsed, maxFixRounds, "gte")
    ? fixRoundsUsed >= 100
      ? ""
      : String(Math.min(100, Math.max(maxFixRounds + 2, fixRoundsUsed + 1)))
    : String(maxFixRounds);

  const turnsDefault = isBreached(turnsUsed, maxAgentTurns, "gt")
    ? turnsUsed >= 10_000
      ? ""
      : String(Math.min(10_000, Math.max(maxAgentTurns * 2, turnsUsed + 40)))
    : String(maxAgentTurns);

  const costDefault = isBreached(costUsdUsed, maxCostUsd, "gt")
    ? costUsdUsed >= 10_000
      ? ""
      : Math.min(10_000, Math.max(maxCostUsd * 2, costUsdUsed + 3)).toFixed(2)
    : maxCostUsd.toFixed(2);

  return {
    maxAttempts: attemptsDefault,
    maxFixRounds: fixRoundsDefault,
    maxAgentTurns: turnsDefault,
    maxCostUsd: costDefault,
  };
}

export function validateAndBuildBudgetOverride(
  item: QuarantineResetItem,
  inputs: QuarantineResetInputs
): QuarantineResetValidationResult {
  const budgetOverride: Partial<WorkItemBudget> = {};
  const fieldErrors: Partial<Record<QuarantineResetField, string>> = {};

  for (const cfg of QUARANTINE_RESET_FIELD_CONFIGS) {
    const raw = inputs[cfg.field].trim();
    if (raw === "") {
      continue;
    }

    const num = Number(raw);
    if (!Number.isFinite(num) || (cfg.integer && !Number.isInteger(num))) {
      fieldErrors[cfg.field] = getRangeErrorMessage(cfg);
      continue;
    }

    const parsedField = WorkItemBudgetSchema.shape[cfg.field].safeParse(num);
    if (!parsedField.success) {
      fieldErrors[cfg.field] = getRangeErrorMessage(cfg);
      continue;
    }

    const currentCap = item.budget[cfg.field];
    const unchanged =
      cfg.field === "maxCostUsd"
        ? Math.abs(num - currentCap) < 1e-9 || raw === currentCap.toFixed(2)
        : num === currentCap;

    // Leave unchanged caps out of the payload so backend counter resets stay allowed.
    if (unchanged) {
      continue;
    }

    const used = item[cfg.counterKey];
    if (isBreached(used, num, cfg.breachMode)) {
      fieldErrors[cfg.field] = getBreachedErrorMessage(cfg.field, used);
      continue;
    }

    budgetOverride[cfg.field] = parsedField.data;
  }

  if (Object.keys(fieldErrors).length > 0) {
    return { budgetOverride: null, fieldErrors };
  }

  const parsed = WorkItemBudgetPartialSchema.safeParse(budgetOverride);
  if (!parsed.success) {
    for (const issue of parsed.error.issues) {
      const key = issue.path[0];
      if (typeof key === "string" && FIELD_KEYS.has(key as QuarantineResetField)) {
        const field = key as QuarantineResetField;
        if (!fieldErrors[field]) {
          fieldErrors[field] = issue.message;
        }
      }
    }
    return { budgetOverride: null, fieldErrors };
  }

  return { budgetOverride: parsed.data, fieldErrors: {} };
}
