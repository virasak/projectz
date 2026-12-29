import { describe, expect, it } from "vitest";
import { checkBudgetBreach } from "../../../src/domain/state-machine";
import {
  getDefaultQuarantineResetInputs,
  QUARANTINE_RESET_FIELD_CONFIGS,
  type QuarantineResetItem,
  validateAndBuildBudgetOverride,
} from "./budgetReset";

function makeItem(overrides: Partial<QuarantineResetItem> = {}): QuarantineResetItem {
  return {
    budget: {
      maxAttempts: 3,
      maxFixRounds: 3,
      maxAgentTurns: 100,
      maxCostUsd: 5,
    },
    attemptsUsed: 0,
    fixRoundsUsed: 0,
    turnsUsed: 0,
    costUsdUsed: 0,
    ...overrides,
  };
}

describe("budgetReset", () => {
  describe("getDefaultQuarantineResetInputs", () => {
    it("keeps current caps and formats maxCostUsd to 2 decimals when unbreached", () => {
      const item = makeItem({
        budget: {
          maxAttempts: 3,
          maxFixRounds: 2,
          maxAgentTurns: 10,
          maxCostUsd: 2.5,
        },
        attemptsUsed: 2,
        fixRoundsUsed: 1,
        turnsUsed: 10,
        costUsdUsed: 2.5,
      });

      expect(checkBudgetBreach(item, item.budget).breached).toBe(false);
      expect(getDefaultQuarantineResetInputs(item)).toEqual({
        maxAttempts: "3",
        maxFixRounds: "2",
        maxAgentTurns: "10",
        maxCostUsd: "2.50",
      });
    });

    it("raises only the breached attempts dimension", () => {
      const item = makeItem({ attemptsUsed: 3 });
      expect(checkBudgetBreach(item, item.budget).breached).toBe(true);
      expect(getDefaultQuarantineResetInputs(item)).toEqual({
        maxAttempts: "5",
        maxFixRounds: "3",
        maxAgentTurns: "100",
        maxCostUsd: "5.00",
      });

      const higherUsed = makeItem({ attemptsUsed: 6 });
      expect(getDefaultQuarantineResetInputs(higherUsed).maxAttempts).toBe("7");
    });

    it("raises only the breached fix rounds dimension", () => {
      const item = makeItem({ fixRoundsUsed: 3 });
      expect(checkBudgetBreach(item, item.budget).breached).toBe(true);
      expect(getDefaultQuarantineResetInputs(item)).toEqual({
        maxAttempts: "3",
        maxFixRounds: "5",
        maxAgentTurns: "100",
        maxCostUsd: "5.00",
      });

      const higherUsed = makeItem({ fixRoundsUsed: 8 });
      expect(getDefaultQuarantineResetInputs(higherUsed).maxFixRounds).toBe("9");
    });

    it("raises only the breached agent turns dimension", () => {
      const item = makeItem({ turnsUsed: 101 });
      expect(checkBudgetBreach(item, item.budget).breached).toBe(true);
      expect(getDefaultQuarantineResetInputs(item)).toEqual({
        maxAttempts: "3",
        maxFixRounds: "3",
        maxAgentTurns: "200",
        maxCostUsd: "5.00",
      });

      const highTurns = makeItem({
        budget: { maxAttempts: 3, maxFixRounds: 3, maxAgentTurns: 10, maxCostUsd: 5 },
        turnsUsed: 11,
      });
      expect(getDefaultQuarantineResetInputs(highTurns).maxAgentTurns).toBe("51");
    });

    it("raises only the breached cost dimension", () => {
      const item = makeItem({ costUsdUsed: 5.01 });
      expect(checkBudgetBreach(item, item.budget).breached).toBe(true);
      expect(getDefaultQuarantineResetInputs(item)).toEqual({
        maxAttempts: "3",
        maxFixRounds: "3",
        maxAgentTurns: "100",
        maxCostUsd: "10.00",
      });

      const smallCap = makeItem({
        budget: { maxAttempts: 3, maxFixRounds: 3, maxAgentTurns: 100, maxCostUsd: 2 },
        costUsdUsed: 2.5,
      });
      expect(getDefaultQuarantineResetInputs(smallCap).maxCostUsd).toBe("5.50");
    });

    it("returns blank defaults when usage has reached the schema ceiling", () => {
      expect(
        getDefaultQuarantineResetInputs(
          makeItem({
            budget: {
              maxAttempts: 100,
              maxFixRounds: 100,
              maxAgentTurns: 10_000,
              maxCostUsd: 10_000,
            },
            attemptsUsed: 100,
            fixRoundsUsed: 100,
            turnsUsed: 10_001,
            costUsdUsed: 10_000.5,
          })
        )
      ).toEqual({
        maxAttempts: "",
        maxFixRounds: "",
        maxAgentTurns: "",
        maxCostUsd: "",
      });

      expect(
        getDefaultQuarantineResetInputs(
          makeItem({
            budget: {
              maxAttempts: 100,
              maxFixRounds: 100,
              maxAgentTurns: 9_999,
              maxCostUsd: 9_999,
            },
            attemptsUsed: 99,
            fixRoundsUsed: 99,
            turnsUsed: 10_000,
            costUsdUsed: 10_000,
          })
        )
      ).toEqual({
        maxAttempts: "100",
        maxFixRounds: "100",
        maxAgentTurns: "",
        maxCostUsd: "",
      });
    });

    it("clamps breached defaults to schema maxima when below ceiling", () => {
      const item = makeItem({
        budget: { maxAttempts: 99, maxFixRounds: 99, maxAgentTurns: 9_000, maxCostUsd: 9_000 },
        attemptsUsed: 99,
        fixRoundsUsed: 99,
        turnsUsed: 9_990,
        costUsdUsed: 9_999,
      });

      expect(getDefaultQuarantineResetInputs(item)).toEqual({
        maxAttempts: "100",
        maxFixRounds: "100",
        maxAgentTurns: "10000",
        maxCostUsd: "10000.00",
      });
    });

    it("matches checkBudgetBreach semantics for all four fields", () => {
      for (const cfg of QUARANTINE_RESET_FIELD_CONFIGS) {
        const cap = cfg.field === "maxCostUsd" ? 5 : 10;
        const item = makeItem({
          budget: {
            maxAttempts: 10,
            maxFixRounds: 10,
            maxAgentTurns: 10,
            maxCostUsd: 5,
          },
          [cfg.counterKey]: cap,
        });
        const expectedBreach = cfg.breachMode === "gte";
        expect(checkBudgetBreach(item, item.budget).breached).toBe(expectedBreach);
        const defaults = getDefaultQuarantineResetInputs(item);
        const defaultNum = Number(defaults[cfg.field]);
        if (expectedBreach) {
          expect(defaultNum).toBeGreaterThan(cap);
        } else {
          expect(defaultNum).toBe(cap);
        }
      }
    });
  });

  describe("validateAndBuildBudgetOverride", () => {
    it("omits unchanged and blank fields from budgetOverride", () => {
      const item = makeItem({
        budget: { maxAttempts: 3, maxFixRounds: 3, maxAgentTurns: 100, maxCostUsd: 5 },
      });

      expect(
        validateAndBuildBudgetOverride(item, {
          maxAttempts: "3",
          maxFixRounds: "3",
          maxAgentTurns: "100",
          maxCostUsd: "5.00",
        })
      ).toEqual({ budgetOverride: {}, fieldErrors: {} });

      expect(
        validateAndBuildBudgetOverride(item, {
          maxAttempts: "",
          maxFixRounds: "   ",
          maxAgentTurns: "",
          maxCostUsd: "",
        })
      ).toEqual({ budgetOverride: {}, fieldErrors: {} });

      expect(
        validateAndBuildBudgetOverride(item, {
          maxAttempts: "5",
          maxFixRounds: "3",
          maxAgentTurns: "",
          maxCostUsd: "5.00",
        })
      ).toEqual({ budgetOverride: { maxAttempts: 5 }, fieldErrors: {} });
    });

    it("treats maxCostUsd formatting variants and micro-USD rounded strings as unchanged", () => {
      const exact = makeItem({
        budget: { maxAttempts: 3, maxFixRounds: 3, maxAgentTurns: 100, maxCostUsd: 2.5 },
      });
      expect(
        validateAndBuildBudgetOverride(exact, {
          maxAttempts: "",
          maxFixRounds: "",
          maxAgentTurns: "",
          maxCostUsd: "2.50",
        })
      ).toEqual({ budgetOverride: {}, fieldErrors: {} });

      const microRounded = makeItem({
        budget: { maxAttempts: 3, maxFixRounds: 3, maxAgentTurns: 100, maxCostUsd: 2.500001 },
      });
      expect(
        validateAndBuildBudgetOverride(microRounded, {
          maxAttempts: "",
          maxFixRounds: "",
          maxAgentTurns: "",
          maxCostUsd: "2.50",
        })
      ).toEqual({ budgetOverride: {}, fieldErrors: {} });
    });

    it("allows unchanged or blank breached fields so backend counter reset works", () => {
      const item = makeItem({
        attemptsUsed: 3,
        fixRoundsUsed: 4,
        turnsUsed: 120,
        costUsdUsed: 7.5,
      });

      expect(
        validateAndBuildBudgetOverride(item, {
          maxAttempts: "3",
          maxFixRounds: "",
          maxAgentTurns: "100",
          maxCostUsd: "5.00",
        })
      ).toEqual({ budgetOverride: {}, fieldErrors: {} });
    });

    it("rejects non-integers, out-of-range values, non-positive cost, and NaN/Infinity", () => {
      const item = makeItem();

      const nonInt = validateAndBuildBudgetOverride(item, {
        maxAttempts: "3.5",
        maxFixRounds: "2.1",
        maxAgentTurns: "10.5",
        maxCostUsd: "abc",
      });
      expect(nonInt.budgetOverride).toBeNull();
      expect(nonInt.fieldErrors).toEqual({
        maxAttempts: "Must be a whole number between 1 and 100.",
        maxFixRounds: "Must be a whole number between 1 and 100.",
        maxAgentTurns: "Must be a whole number between 1 and 10000.",
        maxCostUsd: "Must be greater than 0 and at most 10000.",
      });

      const outOfRange = validateAndBuildBudgetOverride(item, {
        maxAttempts: "0",
        maxFixRounds: "101",
        maxAgentTurns: "10001",
        maxCostUsd: "0",
      });
      expect(outOfRange.budgetOverride).toBeNull();
      expect(outOfRange.fieldErrors).toEqual({
        maxAttempts: "Must be a whole number between 1 and 100.",
        maxFixRounds: "Must be a whole number between 1 and 100.",
        maxAgentTurns: "Must be a whole number between 1 and 10000.",
        maxCostUsd: "Must be greater than 0 and at most 10000.",
      });

      const nonFinite = validateAndBuildBudgetOverride(item, {
        maxAttempts: "Infinity",
        maxFixRounds: "NaN",
        maxAgentTurns: "-5",
        maxCostUsd: "10000.01",
      });
      expect(nonFinite.budgetOverride).toBeNull();
      expect(nonFinite.fieldErrors.maxAttempts).toBeDefined();
      expect(nonFinite.fieldErrors.maxFixRounds).toBeDefined();
      expect(nonFinite.fieldErrors.maxAgentTurns).toBeDefined();
      expect(nonFinite.fieldErrors.maxCostUsd).toBeDefined();
    });

    it("rejects modified values that remain breached", () => {
      const item = makeItem({
        budget: { maxAttempts: 3, maxFixRounds: 3, maxAgentTurns: 100, maxCostUsd: 5 },
        attemptsUsed: 5,
        fixRoundsUsed: 6,
        turnsUsed: 150,
        costUsdUsed: 8.25,
      });

      const res = validateAndBuildBudgetOverride(item, {
        maxAttempts: "5",
        maxFixRounds: "6",
        maxAgentTurns: "149",
        maxCostUsd: "8.24",
      });
      expect(res.budgetOverride).toBeNull();
      expect(res.fieldErrors).toEqual({
        maxAttempts: "Must be greater than attempts used (5), or leave blank to reset to 0.",
        maxFixRounds: "Must be greater than fix rounds used (6), or leave blank to reset to 0.",
        maxAgentTurns: "Must be at least turns used (150), or leave blank to reset to 0.",
        maxCostUsd: "Must be at least spend used ($8.25), or leave blank to reset to 0.",
      });

      const validBoundary = validateAndBuildBudgetOverride(item, {
        maxAttempts: "6",
        maxFixRounds: "7",
        maxAgentTurns: "150",
        maxCostUsd: "8.25",
      });
      expect(validBoundary).toEqual({
        budgetOverride: {
          maxAttempts: 6,
          maxFixRounds: 7,
          maxAgentTurns: 150,
          maxCostUsd: 8.25,
        },
        fieldErrors: {},
      });
    });
  });
});
