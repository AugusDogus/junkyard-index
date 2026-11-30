import { expect, test } from "bun:test";
import { Schema } from "effect";
import { planAction, plans, price, tiers, Viewer } from "./plans.ts";

test("each guest tier retains its annual and monthly sign-up return path", () => {
  for (const interval of ["monthly", "annual"] as const) {
    for (const tier of tiers) {
      const action = planAction({ kind: "guest" }, tier, interval);
      expect(action.kind).toBe("link");

      if (action.kind !== "link") continue;
      const href = new URL(action.href, "https://junkyardindex.com");
      expect(href.pathname).toBe("/auth/sign-up");
      expect(href.searchParams.get("returnTo")).toBe(
        tier === "free" ? null : "/subscribe?tier=" + tier + "&interval=" + interval,
      );
    }
  }
});

test("annual comparisons display the monthly equivalent and the amount actually billed", () => {
  expect(price("lite", "annual")).toEqual({ amount: "$2.50", detail: "$30 billed annually" });
  expect(price("full", "annual")).toEqual({ amount: "$5", detail: "$60 billed annually" });
  expect(price("lite", "monthly")).toEqual({ amount: "$3", detail: "$36 / year, billed monthly" });
  expect(price("full", "monthly")).toEqual({ amount: "$7", detail: "$84 / year, billed monthly" });
  expect(price("free", "annual")).toEqual(price("free", "monthly"));
});

test("an account check never gives a signed-in or unknown visitor a guest checkout intent", () => {
  for (const kind of ["pending", "account", "unavailable"] as const) {
    for (const tier of tiers) expect(planAction({ kind }, tier, "annual").kind).toBe("disabled");
  }
});

test("the viewer endpoint must explicitly distinguish an account from a guest", () => {
  for (const kind of ["guest", "account"]) expect(Schema.is(Viewer)({ kind })).toBe(true);

  for (const input of [null, {}, { paid: true }, { kind: "admin" }])
    expect(Schema.is(Viewer)(input)).toBe(false);
});

test("only the Full plan advertises email and Discord alerts", () => {
  expect(plans.full.features).toContain("New vehicle alerts by email");
  expect(plans.full.features).toContain("New vehicle alerts in Discord");

  for (const tier of ["free", "lite"] as const)
    expect(plans[tier].features.some((feature) => feature.includes("alerts"))).toBe(false);
});
