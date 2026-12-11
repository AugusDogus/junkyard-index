import { permitsAnalytics } from "../../telemetry/analytics-consent.ts";
import type { PricingAnalytics } from "./plans.ts";

const selector = 'a[data-pricing-source="pricing"][data-pricing-location]';
const pendingKey = "junkyard-pricing-cta";

let analytics: PricingAnalytics | undefined;
let client: ReturnType<typeof load> | undefined;

function isPricingLocation(value: string | undefined) {
  return value === "pricing_plan" || value === "bottom_start_free" || value === "bottom_search";
}

function load({ token, host }: PricingAnalytics) {
  return import("posthog-js")
    .then(({ default: posthog }) => {
      posthog.init(token, {
        api_host: host,
        defaults: "2026-01-30",
        autocapture: false,
        capture_pageview: false,
        capture_pageleave: false,
        disable_session_recording: true,
        disable_surveys: true,
        capture_dead_clicks: false,
        capture_performance: false,
        advanced_disable_flags: true,
        disable_external_dependency_loading: true,
      });

      return posthog;
    })
    .catch(() => undefined);
}

/** The Vercel pricing viewer supplies the incumbent PostHog project and consent key. */
export function configurePricingAnalytics(settings: PricingAnalytics) {
  analytics = settings;
}

function holdNavigation(event: MouseEvent, link: HTMLAnchorElement, location: string): boolean {
  if (
    event.defaultPrevented ||
    event.metaKey ||
    event.ctrlKey ||
    event.shiftKey ||
    event.altKey ||
    (link.target && link.target !== "_self") ||
    link.origin !== window.location.origin
  )
    return false;

  try {
    sessionStorage.setItem(
      pendingKey,
      JSON.stringify({ path: link.pathname + link.search, location, at: Date.now() }),
    );

    return true;
  } catch {
    return false;
  }
}

/** Same-tab links can leave before the SDK imports. The Next destination owns their event. */
export function startPricingTelemetry() {
  if (window.location.pathname !== "/pricing") return;

  document.addEventListener("click", (event) => {
    const link =
      event.target instanceof Element && event.target.closest<HTMLAnchorElement>(selector);

    if (!link) return;

    const location = link.dataset.pricingLocation;
    const settings = analytics;

    if (!isPricingLocation(location) || !permitsAnalytics(settings?.token)) return;

    if (holdNavigation(event, link, location) || !settings) return;

    client ??= load(settings);
    void client.then((posthog) => {
      if (permitsAnalytics(settings.token))
        posthog?.capture("pricing_cta_clicked", {
          source_page: "pricing",
          cta_location: location,
        });
    });
  });
}
