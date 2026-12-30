import { describe, expect, it } from "vitest";
import { DECLARE_BLOCKER_EVENT_CAUSE } from "../../../../src/domain/types";
import { declaredBlockerReason } from "./declareBlocker";

function transition(
  seq: number,
  payload: Record<string, unknown>,
  eventType = "work_item_transitioned"
) {
  return { eventType, payload: { ...payload, seq } };
}

describe("declaredBlockerReason", () => {
  it("returns the trimmed reason only for a declare_blocker transition into blocked", () => {
    const reason = declaredBlockerReason("blocked", [
      transition(4, {
        toStatus: "blocked",
        reason: "  Need a credential  ",
        cause: DECLARE_BLOCKER_EVENT_CAUSE,
      }),
      transition(3, { toStatus: "ready", reason: "work_item_updated" }),
      transition(2, { toStatus: "blocked", reason: "Blocked by 01OLDER" }),
    ]);
    expect(reason).toBe("Need a credential");
  });

  it("ignores DAG, webhook, and status-edit transitions into blocked", () => {
    const cases = [
      { toStatus: "blocked", reason: "Blocked by 01MB38KTFME3ECFJD9ZSPV33SM" },
      { toStatus: "blocked", reason: "Webhook moved the item to blocked" },
      { toStatus: "blocked", reason: "work_item_updated" },
    ];
    for (const payload of cases) {
      expect(
        declaredBlockerReason("blocked", [
          transition(3, payload),
          transition(2, {
            toStatus: "blocked",
            reason: "Need a credential",
            cause: DECLARE_BLOCKER_EVENT_CAUSE,
          }),
        ])
      ).toBeNull();
    }
  });

  it("does not fall through a blank declare or a later exit from blocked", () => {
    expect(
      declaredBlockerReason("blocked", [
        transition(3, { toStatus: "blocked", reason: "   ", cause: DECLARE_BLOCKER_EVENT_CAUSE }),
        transition(2, {
          toStatus: "blocked",
          reason: "Need a credential",
          cause: DECLARE_BLOCKER_EVENT_CAUSE,
        }),
      ])
    ).toBeNull();
    expect(
      declaredBlockerReason("blocked", [
        transition(4, { toStatus: "ready", reason: "work_item_updated" }),
        transition(3, {
          toStatus: "blocked",
          reason: "Need a credential",
          cause: DECLARE_BLOCKER_EVENT_CAUSE,
        }),
      ])
    ).toBeNull();
  });

  it("returns null unless the item is blocked", () => {
    expect(declaredBlockerReason("leased", [])).toBeNull();
    expect(declaredBlockerReason("blocked", undefined)).toBeNull();
    expect(
      declaredBlockerReason("blocked", [
        transition(2, { toStatus: "blocked", reason: "Need a credential" }, "work_item_updated"),
      ])
    ).toBeNull();
  });
});
