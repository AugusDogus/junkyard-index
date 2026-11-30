import { GuestPricingPlans } from "~/components/marketing/PricingPlanGrid";

export function HomePricing() {
  return (
    <section
      id="pricing"
      aria-labelledby="home-pricing-title"
      className="border-rule-strong border-t"
    >
      <div className="shell py-24 sm:py-32">
        <div className="mb-10 grid gap-4 lg:grid-cols-12 lg:items-end lg:gap-8">
          <h2
            id="home-pricing-title"
            className="text-section leading-[1.02] font-medium lg:col-span-5"
          >
            Pricing
          </h2>
          <p className="text-ink-2 text-lead text-pretty lg:col-span-6 lg:col-start-7">
            Search for free. Add filters, saved searches, or alerts when you
            need them.
          </p>
        </div>
        {/* src/proxy.ts sends signed-in visitors to /search, so only
        guests see the landing page. */}
        <GuestPricingPlans sourcePage="home" />
      </div>
    </section>
  );
}
