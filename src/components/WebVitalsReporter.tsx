"use client";

import { useParams, usePathname } from "next/navigation";
import { useReportWebVitals } from "next/web-vitals";
import { useCallback, useState } from "react";

import { Analytics } from "~/lib/analytics";
import { AnalyticsEvents } from "~/lib/analytics-events";
import { WebVitalSample } from "~/lib/web-vital-sample";

/**
 * Sends a sampled share of page loads' web vitals to analytics. The route is
 * fixed at the first render: the readings describe the page load, though CLS,
 * INP and LCP report later, when the visitor interacts or hides the page.
 */
export function WebVitalsReporter() {
  const pathname = usePathname();
  const params = useParams();
  // The route template for a sampled load, or null when this load is not sampled.
  const [route] = useState(() =>
    Math.random() < WebVitalSample.rate
      ? WebVitalSample.routeTemplate(pathname, params)
      : null,
  );
  const report = useCallback(
    (metric: { name: string; value: number; rating: string }) => {
      if (route === null) return;
      const sample = WebVitalSample.from(metric, {
        route,
        userAgent: navigator.userAgent,
        maxTouchPoints: navigator.maxTouchPoints,
      });
      // Deferred, so a reading never loads analytics before the page settles
      // and skews the readings that follow.
      if (sample) Analytics.captureDeferred(AnalyticsEvents.WEB_VITAL, sample);
    },
    [route],
  );
  useReportWebVitals(report);
  return null;
}
