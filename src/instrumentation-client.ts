// Runs in the browser before the app hydrates. Analytics and error reporting
// load once the page is idle, so neither delays the first render; see
// `src/lib/analytics.ts` and `src/lib/error-reporting.ts`.
import { Analytics } from "~/lib/analytics";
import { AnalyticsEvents } from "~/lib/analytics-events";
import { ErrorReporting } from "~/lib/error-reporting";
import { takePricingCta } from "~/lib/pricing-cta-handoff";
import {
  RouterTransitions,
  type RouterTransition,
} from "~/lib/router-transitions";
import { SearchQueryMeter, searchQueryMeter } from "~/lib/search-query-meter";

ErrorReporting.start();
Analytics.start();

const pricingAnalyticsToken = process.env.NEXT_PUBLIC_POSTHOG_KEY;
if (pricingAnalyticsToken) {
  const location = takePricingCta(
    new URL(window.location.href),
    pricingAnalyticsToken,
  );
  if (location)
    Analytics.capture(AnalyticsEvents.PRICING_CTA_CLICKED, {
      source_page: "pricing",
      cta_location: location,
    });
}

// One event per page view with the Algolia requests and queries the browser
// sent, so quota spend is attributable (docs/runbooks/search-quota.md).
const reportSearchQueries = SearchQueryMeter.reportPageViews({
  meter: searchQueryMeter,
  capture: (usage) =>
    Analytics.capture(AnalyticsEvents.SEARCH_QUERIES_METERED, usage),
  window,
  document,
});

/**
 * Client navigations end the previous page view, and stop the search page's
 * URL writes, which would cancel them (`RouterTransitions`).
 */
export function onRouterTransitionStart(
  href: string,
  type: RouterTransition["type"],
) {
  reportSearchQueries();
  RouterTransitions.start({ href, type });
}
