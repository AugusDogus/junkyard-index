import { describe, expect, test } from "bun:test";
import {
  resolveActiveUpgradeTrigger,
  upgradeModalCopy,
  upgradeModalHeading,
  upgradeTriggerKey,
} from "./upgrade-modal.tsx";

describe("UpgradeModal helpers", () => {
  test("produces contextual headings without em dashes for every search paywall trigger", () => {
    const headings = [
      upgradeModalHeading({ kind: "locked_filter", facet: "Salvage yard" }),
      upgradeModalHeading({ kind: "filters_unlock" }),
      upgradeModalHeading({ kind: "advanced_search" }),
      upgradeModalHeading({ kind: "result_cap", remaining: 476 }),
      upgradeModalHeading({ kind: "save_search" }),
      upgradeModalHeading({ kind: "alert_cta", surface: "search_zero" }),
      upgradeModalHeading({
        kind: "alert_cta",
        surface: "search_saved",
        returnTo: "/saved-searches/s1/edit?focus=alerts",
      }),
    ];

    expect(headings).toEqual([
      "Unlock all filters",
      "Unlock power filters & all results",
      "Unlock Advanced search & all filters",
      "See all 476 remaining results",
      "Save unlimited searches & get alerts",
      "Get daily vehicle arrival alerts",
      "Get daily vehicle arrival alerts",
    ]);
  });

  test("eligible first-time subscriber sees $0 due today under Start 7-day free trial and clean price subline", () => {
    const annual = upgradeModalCopy({
      tier: "full",
      interval: "annual",
      signedIn: true,
      overview: "stripe-checkout",
      trialEligible: true,
      sessionCreated: false,
    });

    expect(annual.offersTrial).toBe(true);
    expect(annual.confirmedTrial).toBe(true);
    expect(annual.ineligibleReturning).toBe(false);
    expect(annual.priceMain).toBe("$5 a month");
    expect(annual.priceDetail).toBe("billed $60 a year");
    expect(annual.subline).toBe("$5 a month, billed $60 a year.");
    expect(annual.ctaLabel).toBe("Start 7\u2011day free trial");
    expect(annual.ctaSubline).toBe("$0 due today. Cancel anytime.");
    expect(annual.consentRenewal).toBe(
      "and to $60 a year after the 7\u2011day free trial until I cancel.",
    );

    const monthly = upgradeModalCopy({
      tier: "full",
      interval: "monthly",
      signedIn: true,
      overview: "stripe-checkout",
      trialEligible: true,
      sessionCreated: false,
    });

    expect(monthly.priceMain).toBe("$7 a month");
    expect(monthly.priceDetail).toBe("billed monthly");
    expect(monthly.subline).toBe("$7 a month, billed monthly.");
    expect(monthly.consentRenewal).toBe(
      "and to $7 a month after the 7\u2011day free trial until I cancel.",
    );
  });

  test("returning Stripe or former Polar subscriber never sees $0 due today or a trial promise", () => {
    const copy = upgradeModalCopy({
      tier: "full",
      interval: "monthly",
      signedIn: true,
      overview: "stripe-checkout",
      trialEligible: false,
      sessionCreated: false,
    });

    expect(copy.offersTrial).toBe(false);
    expect(copy.confirmedTrial).toBe(false);
    expect(copy.ineligibleReturning).toBe(true);
    expect(copy.priceMain).toBe("$7 a month");
    expect(copy.priceDetail).toBe("billed monthly");
    expect(copy.subline).toBe("$7 a month, billed monthly.");
    expect(copy.ctaLabel).toBe("Continue to checkout");
    expect(copy.ctaSubline).toBe("Cancel anytime.");
    expect(copy.consentRenewal).toBe("and to $7 a month until I cancel.");
    expect(copy.consentRenewal.toLowerCase()).not.toContain("trial");
  });

  test("signed-out guest matches /pricing trial button and qualifier; unknown signed-in stays on Continue to checkout", () => {
    const guest = upgradeModalCopy({
      tier: "full",
      interval: "annual",
      signedIn: false,
      overview: null,
      trialEligible: null,
      sessionCreated: false,
    });

    expect(guest.offersTrial).toBe(true);
    expect(guest.confirmedTrial).toBe(false);
    expect(guest.priceMain).toBe("$5 a month");
    expect(guest.priceDetail).toBe("billed $60 a year");
    expect(guest.subline).toBe("$5 a month, billed $60 a year.");
    expect(guest.ctaLabel).toBe("Start 7\u2011day free trial");
    expect(guest.ctaSubline).toBe("For first\u2011time subscribers. Cancel anytime.");
    expect(guest.ctaSubline).not.toContain("$0");
    expect(guest.consentRenewal).toBe(
      "and to $60 a year after the 7\u2011day free trial until I cancel.",
    );

    const unknownSignedIn = upgradeModalCopy({
      tier: "full",
      interval: "annual",
      signedIn: true,
      overview: "stripe-checkout",
      trialEligible: null,
      sessionCreated: false,
    });

    expect(unknownSignedIn.offersTrial).toBe(false);
    expect(unknownSignedIn.confirmedTrial).toBe(false);
    expect(unknownSignedIn.ctaLabel).toBe("Continue to checkout");
    expect(unknownSignedIn.ctaSubline).toBe("Cancel anytime.");
  });

  test("Full access copy applies even for legacy lite callers and post-signup retry label works", () => {
    const legacyCopy = upgradeModalCopy({
      tier: "lite",
      interval: "annual",
      signedIn: true,
      overview: "stripe-checkout",
      trialEligible: true,
      sessionCreated: false,
    });

    expect(legacyCopy.subline).toBe("$5 a month, billed $60 a year.");
    expect(legacyCopy.ctaLabel).toBe("Start 7\u2011day free trial");
    expect(legacyCopy.features.some((item) => item.toLowerCase().includes("alerts"))).toBe(true);

    const retryCopy = upgradeModalCopy({
      tier: "full",
      interval: "annual",
      signedIn: true,
      overview: null,
      trialEligible: null,
      sessionCreated: true,
    });

    expect(retryCopy.ctaLabel).toBe("Retry Stripe checkout");
  });

  test("suppresses URL-driven paywall modals while plan entitlement is still confirming", () => {
    expect(
      resolveActiveUpgradeTrigger({
        upgradeTrigger: null,
        advancedOpen: true,
        saveSearchLocked: false,
        paid: false,
        confirmingPlan: true,
        criteriaSummary: "Honda Civic",
      }),
    ).toBeNull();

    expect(
      resolveActiveUpgradeTrigger({
        upgradeTrigger: null,
        advancedOpen: false,
        saveSearchLocked: true,
        paid: false,
        confirmingPlan: true,
        criteriaSummary: "Honda Civic",
      }),
    ).toBeNull();

    expect(
      resolveActiveUpgradeTrigger({
        upgradeTrigger: null,
        advancedOpen: true,
        saveSearchLocked: false,
        paid: true,
        confirmingPlan: false,
        criteriaSummary: "Honda Civic",
      }),
    ).toBeNull();

    expect(
      resolveActiveUpgradeTrigger({
        upgradeTrigger: null,
        advancedOpen: true,
        saveSearchLocked: false,
        paid: false,
        confirmingPlan: false,
        criteriaSummary: "Honda Civic",
      }),
    ).toEqual({ kind: "advanced_search" });

    expect(
      resolveActiveUpgradeTrigger({
        upgradeTrigger: null,
        advancedOpen: false,
        saveSearchLocked: true,
        paid: false,
        confirmingPlan: false,
        criteriaSummary: "Honda Civic",
      }),
    ).toEqual({ kind: "save_search", criteriaSummary: "Honda Civic" });
  });

  test("upgradeTriggerKey stays stable across fresh trigger objects so upgrade_modal_opened fires once per window", () => {
    const first = resolveActiveUpgradeTrigger({
      upgradeTrigger: null,
      advancedOpen: false,
      saveSearchLocked: true,
      paid: false,
      confirmingPlan: false,
      criteriaSummary: "Honda Civic",
    });

    const second = resolveActiveUpgradeTrigger({
      upgradeTrigger: null,
      advancedOpen: false,
      saveSearchLocked: true,
      paid: false,
      confirmingPlan: false,
      criteriaSummary: "Honda Civic · 50 mi",
    });

    expect(first).not.toBe(second);
    expect(upgradeTriggerKey(first)).toBe("save_search");
    expect(upgradeTriggerKey(second)).toBe("save_search");
    expect(upgradeTriggerKey(null)).toBeNull();
    expect(upgradeTriggerKey({ kind: "locked_filter", facet: "Make" })).toBe("locked_filter:Make");
    expect(upgradeTriggerKey({ kind: "alert_cta", surface: "search_zero" })).toBe(
      "alert_cta:search_zero",
    );
    expect(upgradeTriggerKey({ kind: "result_cap", remaining: 12 })).toBe("result_cap");
    expect(upgradeTriggerKey({ kind: "result_cap", remaining: 18 })).toBe("result_cap");
  });
});
