import { Option, Schema } from "effect";

/**
 * Whether the site itself is up, from the Better Stack status page. The page
 * also lists every provider's ingestion heartbeat, and its aggregate state
 * turns "degraded" or "downtime" whenever a yard's crawl is late. Visitors
 * can still search then, so the footer reads only the page's first section,
 * which holds the site's own monitors (as of Dec 2026: "Current status by
 * service", then "Providers"). Ported from the Next app's `SiteStatus`.
 */
export type SiteStatus = "operational" | "degraded" | "downtime" | "unknown";

export const statusPageUrl = "https://status.junkyardindex.com";

/** The status page's JSON:API document; only `included` is read. */
const StatusPage = Schema.Struct({ included: Schema.Array(Schema.Unknown) });

type StatusPage = typeof StatusPage.Type;

const Section = Schema.Struct({
  type: Schema.Literal("status_page_section"),
  id: Schema.String,
  attributes: Schema.Struct({ position: Schema.Number }),
});

const Resource = Schema.Struct({
  type: Schema.Literal("status_page_resource"),
  attributes: Schema.Struct({ status_page_section_id: Schema.Number, status: Schema.String }),
});

const isSection = Schema.is(Section);
const isResource = Schema.is(Resource);
const decodePage = Schema.decodeUnknownOption(StatusPage);

function parse(page: StatusPage): SiteStatus {
  // Status updates, reports, and anything else the page includes are skipped.
  const sections = page.included.filter(isSection);

  const first = sections.reduce<(typeof sections)[number] | null>(
    (best, section) =>
      !best || section.attributes.position < best.attributes.position ? section : best,
    null,
  );

  const site = page.included
    .filter(isResource)
    .filter(
      (resource) =>
        first !== null && String(resource.attributes.status_page_section_id) === first.id,
    )
    .map((resource) => resource.attributes.status);

  if (site.includes("downtime")) return "downtime";

  if (site.includes("degraded")) return "degraded";

  if (site.length > 0 && site.every((status) => status === "operational")) return "operational";

  return "unknown";
}

const labels = {
  operational: "All systems operational",
  degraded: "Degraded performance",
  downtime: "Service disruption",
  unknown: "System status",
} as const satisfies Record<SiteStatus, string>;

/** The footer chip's label for a status. */
const label = (status: SiteStatus): string => labels[status];

/** Reads the status page, giving "unknown" when it is slow, down or changed. */
async function load(signal: AbortSignal): Promise<SiteStatus> {
  try {
    const response = await fetch(`${statusPageUrl}/index.json`, { signal, cache: "no-store" });

    if (!response.ok) return "unknown";
    const page = decodePage(await response.json());

    return Option.isSome(page) ? parse(page.value) : "unknown";
  } catch {
    return "unknown";
  }
}

/**
 * Reports the status once the chip is near the screen. The status page's JSON is
 * about 200 KB, and most visits never reach the footer. Returns a cleanup function.
 */
function whenNear(chip: Element, report: (status: SiteStatus) => void): () => void {
  let cancelled = false;

  const observer = new IntersectionObserver(
    (entries) => {
      if (!entries.some((entry) => entry.isIntersecting)) return;
      observer.disconnect();
      void load(AbortSignal.timeout(3000)).then((status) => {
        if (!cancelled) report(status);
      });
    },
    { rootMargin: "300px" },
  );

  observer.observe(chip);

  return () => {
    cancelled = true;
    observer.disconnect();
  };
}

export const SiteStatus = { parse, label, whenNear } as const;
