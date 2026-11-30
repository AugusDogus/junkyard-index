/**
 * One field Core Web Vitals reading, as sent to analytics. Readings carry the
 * route template rather than the URL, so they group by page type across
 * yards, makes and search queries.
 */
export type WebVitalSample = {
  metric: WebVitalName;
  /** Milliseconds, or the unitless layout shift score for CLS. */
  value: number;
  rating: "good" | "needs-improvement" | "poor";
  route: string;
  browser: BrowserFamily;
  device: DeviceClass;
};

type WebVitalName = "LCP" | "INP" | "CLS" | "FCP" | "TTFB";
type BrowserFamily =
  | "safari"
  | "chrome"
  | "firefox"
  | "edge"
  | "samsung"
  | "other";
type DeviceClass = "phone" | "tablet" | "desktop";

/** What the web-vitals library reports; anything else is dropped. */
type ReportedMetric = {
  readonly name: string;
  readonly value: number;
  readonly rating: string;
};

type RouteParams = Readonly<Record<string, string | string[] | undefined>>;

const NAMES: ReadonlySet<string> = new Set<WebVitalName>([
  "LCP",
  "INP",
  "CLS",
  "FCP",
  "TTFB",
]);

function isName(name: string): name is WebVitalName {
  return NAMES.has(name);
}

function isRating(rating: string): rating is WebVitalSample["rating"] {
  return (
    rating === "good" || rating === "needs-improvement" || rating === "poor"
  );
}

/** Whether a path segment holds a param value, encoded or decoded. */
function holds(segment: string, value: string): boolean {
  if (segment === value) return true;
  try {
    return decodeURIComponent(segment) === value;
  } catch {
    return false;
  }
}

/**
 * The route's file-system template ("/junkyards/[state]/[yard]") from the
 * pathname and its dynamic params, so readings group by page type.
 */
function routeTemplate(pathname: string, params: RouteParams): string {
  const segments = pathname.split("/");
  for (const [name, value] of Object.entries(params)) {
    if (value === undefined) continue;
    if (typeof value === "string") {
      const index = segments.findIndex((segment) => holds(segment, value));
      if (index !== -1) segments[index] = `[${name}]`;
      continue;
    }
    if (value.length === 0) continue;
    const start = segments.findIndex((_, index) =>
      value.every((part, offset) =>
        holds(segments[index + offset] ?? "", part),
      ),
    );
    if (start !== -1) segments.splice(start, value.length, `[...${name}]`);
  }
  return segments.join("/") || "/";
}

/** The browser, with iOS's Chrome, Firefox and Edge kept apart from Safari. */
function browserFamily(userAgent: string): BrowserFamily {
  if (/\bEdg(?:e|A|iOS)?\//.test(userAgent)) return "edge";
  if (/\bSamsungBrowser\//.test(userAgent)) return "samsung";
  if (/\b(?:Firefox|FxiOS)\//.test(userAgent)) return "firefox";
  if (/\b(?:Chrome|CriOS)\//.test(userAgent)) return "chrome";
  if (/\bSafari\//.test(userAgent)) return "safari";
  return "other";
}

/**
 * Phone, tablet or desktop. iPadOS asks for desktop sites with a Mac user
 * agent, so a Mac with a touch screen is an iPad.
 */
function deviceClass(userAgent: string, maxTouchPoints: number): DeviceClass {
  if (/\biP(?:hone|od)\b/.test(userAgent)) return "phone";
  if (/\bAndroid\b/.test(userAgent))
    return /\bMobile\b/.test(userAgent) ? "phone" : "tablet";
  if (/\biPad\b/.test(userAgent)) return "tablet";
  if (/\bMacintosh\b/.test(userAgent) && maxTouchPoints > 1) return "tablet";
  return "desktop";
}

export const WebVitalSample = {
  /**
   * Share of page loads that report. About 5,400 page views a month (Vercel
   * Analytics, Nov 2026) at up to five readings each is at most 13,500
   * events at this rate, about 1.4% of PostHog's 1M free monthly events.
   */
  rate: 0.5,
  routeTemplate,
  browserFamily,
  deviceClass,

  from(
    metric: ReportedMetric,
    context: {
      route: string;
      userAgent: string;
      maxTouchPoints: number;
    },
  ): WebVitalSample | null {
    if (!isName(metric.name) || !isRating(metric.rating)) return null;
    return {
      metric: metric.name,
      value:
        metric.name === "CLS"
          ? Math.round(metric.value * 1000) / 1000
          : Math.round(metric.value),
      rating: metric.rating,
      route: context.route,
      browser: browserFamily(context.userAgent),
      device: deviceClass(context.userAgent, context.maxTouchPoints),
    };
  },
} as const;
