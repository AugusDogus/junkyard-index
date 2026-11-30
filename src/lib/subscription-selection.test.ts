import { describe, expect, test } from "bun:test";
import {
  parseSubscriptionSelection,
  subscriptionReturnTo,
  subscriptionSelectionAfter,
} from "./subscription-selection";

describe("subscription selection", () => {
  test("preserves a validated direct-link selection through authentication", () => {
    const selection = parseSubscriptionSelection({
      tier: "lite",
      interval: "annual",
    });

    expect(subscriptionReturnTo(selection)).toBe(
      "/subscribe?tier=lite&interval=annual",
    );
  });

  test("normalizes invalid selections to the default checkout", () => {
    const selection = parseSubscriptionSelection({
      tier: "enterprise",
      interval: ["annual"],
    });

    expect(selection).toEqual({ tier: "full", interval: "monthly" });
  });

  test("reads the plan a sign-up continues to checkout for", () => {
    expect(
      subscriptionSelectionAfter("/subscribe?tier=full&interval=annual"),
    ).toEqual({ tier: "full", interval: "annual" });
    expect(subscriptionSelectionAfter("/subscribe?tier=lite")).toEqual({
      tier: "lite",
      interval: "monthly",
    });
    expect(subscriptionSelectionAfter("/search?tier=full")).toBeNull();
    expect(subscriptionSelectionAfter("/subscribers")).toBeNull();
  });
});
