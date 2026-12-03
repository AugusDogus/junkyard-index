import { permitsAnalytics } from "../../telemetry/analytics-consent.ts";
import type { PricingAnalytics } from "./plans.ts";

const selector = 'a[data-pricing-source="pricing"][data-pricing-location]';

function isPricingLocation(value: string | undefined) {
  return value === "pricing_plan" || value === "bottom_start_free" || value === "bottom_search";
}

/** The Vercel pricing viewer supplies the incumbent PostHog project and consent key. */
export function trackPricingClicks({ token, host }: PricingAnalytics) {
  if (!permitsAnalytics(token)) return;
  let client: ReturnType<typeof load> | undefined;

  function load() {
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

  const preload = () => {
    if (permitsAnalytics(token)) client ??= load();
  };

  const capture = (event: MouseEvent) => {
    const link =
      event.target instanceof Element && event.target.closest<HTMLAnchorElement>(selector);

    const location = link ? link.dataset.pricingLocation : undefined;

    if (!isPricingLocation(location) || !permitsAnalytics(token)) return;
    preload();
    void client?.then((posthog) => {
      if (permitsAnalytics(token))
        posthog?.capture("pricing_cta_clicked", {
          source_page: "pricing",
          cta_location: location,
        });
    });
  };

  window.addEventListener("pointerdown", preload, { once: true, passive: true });
  window.addEventListener("keydown", preload, { once: true, passive: true });
  document.addEventListener("click", capture);

  return () => {
    window.removeEventListener("pointerdown", preload);
    window.removeEventListener("keydown", preload);
    document.removeEventListener("click", capture);
  };
}
