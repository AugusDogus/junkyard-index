import { expect, test } from "bun:test";
import { Schema } from "effect";
import {
  annualSavingsPercent,
  FullTrial,
  maxAnnualSavingsPercent,
  planAction,
  plans,
  price,
  pricingStructuredData,
  tiers,
  Viewer,
} from "./plans.ts";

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
  for (const kind of ["pending", "unavailable"] as const) {
    for (const tier of tiers) expect(planAction({ kind }, tier, "annual").kind).toBe("disabled");
  }

  for (const billing of [
    undefined,
    "none",
    "active-lite",
    "active-full",
    "needs_attention",
    "unavailable",
  ] as const) {
    for (const tier of tiers) {
      const action = planAction(
        billing === undefined ? { kind: "account" } : { kind: "account", billing },
        tier,
        "annual",
      );

      if (action.kind === "link") expect(action.href.startsWith("/auth/sign-up")).toBe(false);
    }
  }
});

test("signed-in accounts get direct checkout links when free and billing portal links when subscribed", () => {
  expect(planAction({ kind: "account", billing: "none" }, "free", "annual")).toEqual({
    kind: "disabled",
    label: "Current plan",
  });
  expect(planAction({ kind: "account", billing: "none" }, "lite", "annual")).toEqual({
    kind: "link",
    label: "Get Lite",
    href: "/subscribe?tier=lite&interval=annual",
  });
  expect(planAction({ kind: "account", billing: "none" }, "full", "monthly")).toEqual({
    kind: "link",
    label: "Start 7\u2011day free trial",
    href: "/subscribe?tier=full&interval=monthly",
  });

  expect(planAction({ kind: "account", billing: "active-lite" }, "free", "annual").kind).toBe(
    "disabled",
  );
  expect(planAction({ kind: "account", billing: "active-lite" }, "lite", "annual")).toEqual({
    kind: "link",
    label: "Manage Lite",
    href: "/settings/billing",
  });
  expect(planAction({ kind: "account", billing: "active-lite" }, "full", "annual")).toEqual({
    kind: "link",
    label: "Change to full access",
    href: "/settings/billing",
  });

  expect(planAction({ kind: "account", billing: "active-full" }, "full", "annual")).toEqual({
    kind: "link",
    label: "Manage subscription",
    href: "/settings/billing",
  });
  expect(planAction({ kind: "account", billing: "active-full" }, "lite", "annual")).toEqual({
    kind: "link",
    label: "Change to Lite",
    href: "/settings/billing",
  });

  expect(planAction({ kind: "account", billing: "needs_attention" }, "full", "annual")).toEqual({
    kind: "link",
    label: "Manage Subscription",
    href: "/settings/billing",
  });
  expect(planAction({ kind: "account", billing: "unavailable" }, "full", "annual")).toEqual({
    kind: "disabled",
    label: "Subscription unavailable",
  });
});

test("a verified free account reviews its selected plan without signing up again", () => {
  const noneViewer = Schema.decodeUnknownSync(Viewer)({ kind: "account", billing: "none" });

  for (const interval of ["monthly", "annual"] as const) {
    for (const tier of ["lite", "full"] as const) {
      expect(planAction(noneViewer, tier, interval)).toEqual({
        kind: "link",
        href: "/subscribe?tier=" + tier + "&interval=" + interval,
        label: tier === "full" ? "Start 7\u2011day free trial" : "Get " + plans[tier].name,
      });
    }
  }

  expect(planAction(noneViewer, "free", "annual").kind).toBe("disabled");

  const eligibleStripe = Schema.decodeUnknownSync(Viewer)({
    kind: "account",
    billing: "stripe-checkout",
    trialEligible: true,
  });

  expect(planAction(eligibleStripe, "full", "annual")).toEqual({
    kind: "link",
    href: "/subscribe?tier=full&interval=annual",
    label: "Start 7\u2011day free trial",
  });

  const returningStripe = Schema.decodeUnknownSync(Viewer)({
    kind: "account",
    billing: "stripe-checkout",
    trialEligible: false,
  });

  expect(planAction(returningStripe, "full", "annual")).toEqual({
    kind: "link",
    href: "/subscribe?tier=full&interval=annual",
    label: "Continue to checkout",
  });

  const unconfirmedStripe = Schema.decodeUnknownSync(Viewer)({
    kind: "account",
    billing: "stripe-checkout",
  });

  expect(planAction(unconfirmedStripe, "full", "annual")).toEqual({
    kind: "link",
    href: "/subscribe?tier=full&interval=annual",
    label: "Continue to checkout",
  });
});

test("FullTrial never promises $0 today unless trial eligibility is confirmed and uses non-breaking hyphens", () => {
  expect(FullTrial.pricingProofLine("confirmed")).toContain("$0 due today");
  expect(FullTrial.pricingProofLine("unconfirmed")).not.toContain("$0");
  expect(FullTrial.pricingProofLine("unconfirmed")).toContain(
    "7\u2011day free trial for first\u2011time subscribers",
  );
  expect(FullTrial.pricingProofLine("ineligible")).not.toContain("$0");
  expect(FullTrial.pricingProofLine("ineligible")).not.toContain("free trial");
  expect(plans.full.features.some((f) => f.toLowerCase().includes("free trial"))).toBe(false);

  expect(FullTrial.pricingCardOffersTrial({ kind: "guest" }, "unconfirmed")).toBe(true);
  expect(FullTrial.pricingCardSubline({ kind: "guest" }, "unconfirmed")).toBe(
    "For first\u2011time subscribers. Cancel anytime.",
  );

  expect(
    FullTrial.pricingCardOffersTrial(
      { kind: "account", billing: "stripe-checkout", trialEligible: true },
      "confirmed",
    ),
  ).toBe(true);
  expect(
    FullTrial.pricingCardSubline(
      { kind: "account", billing: "stripe-checkout", trialEligible: true },
      "confirmed",
    ),
  ).toBe("$0 due today. Cancel anytime.");

  expect(
    FullTrial.pricingCardOffersTrial(
      { kind: "account", billing: "stripe-checkout", trialEligible: false },
      "ineligible",
    ),
  ).toBe(false);
  expect(
    FullTrial.pricingCardSubline(
      { kind: "account", billing: "stripe-checkout", trialEligible: false },
      "ineligible",
    ),
  ).toBe("Cancel anytime.");

  expect(
    FullTrial.pricingCardOffersTrial({ kind: "account", billing: "active-full" }, "unconfirmed"),
  ).toBe(false);
  expect(
    FullTrial.pricingCardSubline({ kind: "account", billing: "active-full" }, "unconfirmed"),
  ).toBeNull();
});

test("paid and recoverable subscriptions go to billing, and paused sales cannot start", () => {
  for (const billing of ["active-full", "active-lite", "needs_attention"]) {
    const viewer = Schema.decodeUnknownSync(Viewer)({ kind: "account", billing });

    for (const tier of ["lite", "full"] as const)
      expect(planAction(viewer, tier, "monthly")).toMatchObject({
        kind: "link",
        href: "/settings/billing",
      });
  }

  for (const billing of ["checkout-paused", "unavailable"]) {
    const viewer = Schema.decodeUnknownSync(Viewer)({ kind: "account", billing });
    expect(planAction(viewer, "full", "monthly").kind).toBe("disabled");
  }
});

test("the viewer endpoint must explicitly distinguish an account from a guest", () => {
  for (const kind of ["guest", "account"]) expect(Schema.is(Viewer)({ kind })).toBe(true);

  for (const input of [null, {}, { paid: true }, { kind: "admin" }])
    expect(Schema.is(Viewer)(input)).toBe(false);
});

test("only the Full plan advertises email and Discord alerts, and Free includes 1 saved search", () => {
  expect(plans.full.features).toContain("Daily email and Discord arrival alerts");
  expect(plans.free.features).toContain("1 saved search (no alerts)");
  expect(plans.free.features.some((feature) => feature.includes("Daily email"))).toBe(false);
  expect(plans.lite.features.some((feature) => feature.includes("alerts"))).toBe(false);
});

test("annual savings percentages match the difference between monthly and annual totals", () => {
  expect(annualSavingsPercent("free")).toBe(0);
  expect(annualSavingsPercent("lite")).toBe(17);
  expect(annualSavingsPercent("full")).toBe(29);
  expect(maxAnnualSavingsPercent()).toBe(29);
});

test("pricing structured data lists SoftwareApplication offers for Free and full access only", () => {
  const data = pricingStructuredData("https://junkyardindex.com");
  expect(data["@type"]).toBe("SoftwareApplication");
  expect(data.url).toBe("https://junkyardindex.com/pricing");
  expect(data.offers.map((offer) => [offer.name, offer.price])).toEqual([
    ["Junkyard Index Free", "0"],
    ["Junkyard Index full access", "7"],
  ]);
});
