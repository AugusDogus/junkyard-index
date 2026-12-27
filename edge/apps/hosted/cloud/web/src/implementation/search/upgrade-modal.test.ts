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
      "Unlock Salvage yard & all filters",
      "Unlock power filters & all results",
      "Unlock Advanced search & all filters",
      "See all 476 remaining results",
      "Save unlimited searches & get alerts",
      "Get daily vehicle arrival alerts",
      "Get daily vehicle arrival alerts",
    ]);
  });

  test("eligible first-time subscriber sees $0 due today and Start 7-day free trial", () => {
    const copy = upgradeModalCopy({
      tier: "full",
      interval: "annual",
      signedIn: true,
      overview: "stripe-checkout",
      trialEligible: true,
      sessionCreated: false,
    });

    expect(copy.confirmedTrial).toBe(true);
    expect(copy.ineligibleReturning).toBe(false);
    expect(copy.subline).toContain("$0 due today");
    expect(copy.subline).toContain("$60/yr");
    expect(copy.ctaLabel).toBe("Start 7\u2011day free trial");
    expect(copy.subline).not.toContain("\u2014");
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

    expect(copy.confirmedTrial).toBe(false);
    expect(copy.ineligibleReturning).toBe(true);
    expect(copy.subline).toContain("$7/mo");
    expect(copy.subline).not.toContain("$0");
    expect(copy.subline.toLowerCase()).not.toContain("trial");
    expect(copy.ctaLabel).toBe("Continue to Full checkout");
  });

  test("signed-out guest or unknown eligibility qualifies the trial and uses Continue to Full checkout", () => {
    for (const scenario of [
      { signedIn: false, overview: null, trialEligible: null },
      { signedIn: true, overview: "stripe-checkout" as const, trialEligible: null },
    ]) {
      const copy = upgradeModalCopy({
        tier: "full",
        interval: "annual",
        ...scenario,
        sessionCreated: false,
      });

      expect(copy.confirmedTrial).toBe(false);
      expect(copy.subline).toContain("7\u2011day free trial for first\u2011time subscribers");
      expect(copy.subline).not.toContain("$0");
      expect(copy.ctaLabel).toBe("Continue to Full checkout");
    }
  });

  test("Full plan copy applies even for legacy lite callers and post-signup retry label works", () => {
    const legacyCopy = upgradeModalCopy({
      tier: "lite",
      interval: "annual",
      signedIn: true,
      overview: "stripe-checkout",
      trialEligible: true,
      sessionCreated: false,
    });

    expect(legacyCopy.subline).toContain("$60/yr ($5/mo)");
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
