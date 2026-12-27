import { siteOrigin } from "./site-origin.ts";

interface GuideStep {
  readonly name: string;
  readonly detail: string;
}

interface GuideSection {
  readonly heading: string;
  readonly paragraphs: readonly string[];
  readonly bullets?: readonly string[];
}

interface GuideFaq {
  readonly question: string;
  readonly answer: string;
}

interface GuideLink {
  readonly label: string;
  readonly href: string;
  readonly note: string;
}

export interface GuideArticle {
  readonly slug: string;
  readonly path: string;
  readonly kind: "guide";
  readonly eyebrow: string;
  readonly title: string;
  readonly metaTitle: string;
  readonly description: string;
  readonly updatedAt: string;
  readonly updatedLabel: string;
  readonly tldr: string;
  readonly steps?: readonly GuideStep[];
  readonly sections: readonly GuideSection[];
  readonly faqs: readonly GuideFaq[];
  readonly relatedLinks: readonly GuideLink[];
  readonly ctaHeading: string;
  readonly ctaBody: string;
  readonly ctaPrimary: { readonly label: string; readonly href: string };
  readonly ctaSecondary: { readonly label: string; readonly href: string };
}

export const GUIDE_ARTICLES: readonly GuideArticle[] = [
  {
    slug: "salvage-yard-arrival-alerts",
    path: "/guides/salvage-yard-arrival-alerts",
    kind: "guide",
    eyebrow: "Guide",
    title: "How to Get Alerts When a Donor Car Arrives at a Salvage Yard",
    metaTitle: "How to Get Salvage Yard Arrival Alerts (Email & Discord Guide)",
    description:
      "Set up automated email and Discord alerts when a matching donor vehicle arrives at LKQ Pick Your Part, Pick-n-Pull, Pull-A-Part, or regional salvage yards.",
    updatedAt: "2026-12-27",
    updatedLabel: "Dec 27, 2026",
    tldr: "To get notified as soon as a donor car hits a salvage yard near you, run a filtered search on Junkyard Index (year range, make, model, radius, and optional drivetrain, transmission, engine, or trim), save the search, and toggle email or Discord alerts with full access ($7/mo or $60/yr, with a 7-day free trial). Alerts fire whenever newly indexed vehicles match your criteria across 400+ tracked yards.",
    steps: [
      {
        name: "Check compatible donor years and trims",
        detail:
          "Before setting a narrow filter, check which model years share your part (for example, a full chassis generation rather than a single year) so you do not miss compatible donor cars.",
      },
      {
        name: "Search across all yards within your driving radius",
        detail:
          "Open Junkyard Index search, enter your make and model, set your year range, and pick your distance radius. One search covers LKQ Pick Your Part, Pick-n-Pull, Pull-A-Part, Wrench-A-Part, Harry's U-Pull It, and local regionals.",
      },
      {
        name: "Narrow by mechanical specs if needed",
        detail:
          "If your part depends on a specific powertrain or body style, narrow results by VIN-decoded drivetrain, transmission, engine, trim, or specific yard locations.",
      },
      {
        name: "Save the search and enable email or Discord alerts",
        detail:
          "Save your search criteria and turn on email alerts, Discord alerts, or both with full access ($7/mo or $60/yr, starting with a 7-day free trial for first-time subscribers).",
      },
      {
        name: "Verify arrival date and row before heading to the yard",
        detail:
          "When an alert arrives, open the listing to check the VIN, arrival date, photo, and row number, and confirm availability with the yard before making a long drive.",
      },
    ],
    sections: [
      {
        heading: "Why speed matters at self-service salvage yards",
        paragraphs: [
          "At busy self-service lots, desirable donor vehicles do not stay intact for long. Manual transmissions, AWD differentials, clean fenders, OEM headlights, infotainment modules, and enthusiast trims are routinely pulled within the first 48 hours.",
          "Manually refreshing four or five yard websites every evening is easy to forget. Automated saved-search alerts watch every tracked yard in your radius daily and notify you only when a fresh matching vehicle appears.",
        ],
      },
      {
        heading: "Email vs Discord alerts",
        paragraphs: [
          "Junkyard Index supports both email digests and Discord notifications per saved search. Email works well for occasional project builds, while Discord is popular with frequent pullers, restoration builders, and local car clubs who want instant mobile push notifications.",
        ],
      },
    ],
    faqs: [
      {
        question: "How fast do salvage yard arrival alerts fire?",
        answer:
          "Junkyard Index refreshes tracked yard inventories daily and delivers email or Discord alerts after newly indexed vehicles match your saved search. New cars typically appear within a day or two of the yard publishing them.",
      },
      {
        question: "Which salvage yard chains support arrival alerts?",
        answer:
          "Alerts work across all 400+ yards tracked on Junkyard Index, including LKQ Pick Your Part, Pick-n-Pull, Pull-A-Part, Wrench-A-Part, Harry's U-Pull It, BYOT Auto Parts, and regional independents.",
      },
      {
        question: "How much do salvage yard alerts cost?",
        answer:
          "Email and Discord arrival alerts are included with full access at $7/month or $60/year, with a 7-day free trial for first-time subscribers. Free accounts include 1 saved search without arrival alerts.",
      },
    ],
    relatedLinks: [
      {
        label: "Start a 7-day free trial for alerts",
        href: "/pricing",
        note: "See Free and full access plans",
      },
      {
        label: "Search live salvage inventory",
        href: "/search",
        note: "Build your first donor vehicle search across 400+ yards",
      },
      {
        label: "Browse salvage yard chains",
        href: "/chains",
        note: "View live inventory counts across tracked yard networks",
      },
      {
        label: "How to search junkyard inventory online",
        href: "/guides/how-to-search-junkyard-inventory",
        note: "Learn how to inspect VINs, arrival dates, and yard rows",
      },
    ],
    ctaHeading: "Stop missing fresh donor cars",
    ctaBody:
      "Save your vehicle criteria once and let Junkyard Index watch every tracked salvage yard in your radius with email and Discord alerts.",
    ctaPrimary: { label: "See alert plans", href: "/pricing" },
    ctaSecondary: { label: "Search live inventory", href: "/search" },
  },
  {
    slug: "how-to-search-junkyard-inventory",
    path: "/guides/how-to-search-junkyard-inventory",
    kind: "guide",
    eyebrow: "Guide",
    title: "How to Search Junkyard Inventory Online Before You Go",
    metaTitle: "How to Search Junkyard Inventory Online: VIN, Row & Arrival Guide",
    description:
      "Step-by-step guide to searching live salvage yard inventory across LKQ, Pick-n-Pull, Pull-A-Part, and regional yards using VINs, arrival dates, and row numbers.",
    updatedAt: "2026-12-27",
    updatedLabel: "Dec 27, 2026",
    tldr: "To search junkyard inventory effectively online, look up compatible donor vehicle years (not individual parts) across all local yard chains at once, sort by newest arrival date to avoid picked-over cars, verify trim and powertrain using the 17-character VIN, and note the section and row number before driving to the lot.",
    steps: [
      {
        name: "Search by donor vehicle, not by part name",
        detail:
          "Self-service yards publish whole vehicles rather than individual parts. Search for the year range, make, and model of cars that share the exact part you need.",
      },
      {
        name: "Check every chain and independent yard in one pass",
        detail:
          "Use Junkyard Index to search LKQ Pick Your Part, Pick-n-Pull, Pull-A-Part, Wrench-A-Part, and regional independents together by ZIP code and distance radius.",
      },
      {
        name: "Check the arrival date first",
        detail:
          "Prioritize cars marked New or set out in the last 7 to 14 days. A car sitting in a busy yard for 45 days is often stripped of headlights, alternators, catalytic components, and clean trim.",
      },
      {
        name: "Verify the VIN and photo before driving",
        detail:
          "Confirm the 17-character VIN, decoded drivetrain, engine, transmission, and exterior color in the listing photo so you know the donor actually matches your build.",
      },
      {
        name: "Write down the section, row, and stock number",
        detail:
          "Note the yard's row and section number before you leave home, bring your own metric/SAE tools and a wheelbarrow or wagon, and double-check yard hours and entry fees.",
      },
    ],
    sections: [
      {
        heading: "How to tell if a donor car is fresh or picked over",
        paragraphs: [
          "Every yard page on Junkyard Index lists vehicles newest-first and marks listings added in the last 7 days when the yard supplies reliable arrival dates. Checking both the arrival date and the yard's last-checked timestamp prevents wasted drives.",
          "If a yard has not updated its feed recently, Junkyard Index flags the stale check date directly on the yard page and vehicle cards so you know to call the yard first.",
        ],
      },
      {
        heading: "Finding yards in major metro areas",
        paragraphs: [
          "If you live near a major metro with multiple competing salvage yards, browse by state or city directory to compare live vehicle totals side by side and inspect each yard's newest arrivals.",
        ],
      },
    ],
    faqs: [
      {
        question: "Can I look up a junkyard car by VIN?",
        answer:
          "Yes. You can paste a full or partial VIN directly into Junkyard Index search, and every vehicle listing displays its 17-character VIN alongside decoded drivetrain, transmission, engine, and trim details when available.",
      },
      {
        question: "Why does a junkyard listing not show the exact part I need?",
        answer:
          "Self-service salvage yards do not catalog individual parts because customers pull parts directly from vehicles on the lot. Instead, yards publish whole-vehicle inventory with arrival dates and row locations.",
      },
      {
        question: "What should I bring to a self-service salvage yard?",
        answer:
          "Bring closed-toe shoes, work gloves, basic sockets and ratchets (metric and SAE depending on make), screwdrivers, pry tools, sun/weather protection, and cash or a card for the yard admission fee.",
      },
    ],
    relatedLinks: [
      {
        label: "Search live donor vehicles",
        href: "/search",
        note: "Filter by year, make, model, VIN, distance, and arrival window",
      },
      {
        label: "Browse junkyards by state",
        href: "/junkyards",
        note: "See all tracked yards and multi-yard metro hubs",
      },
      {
        label: "Browse cars by make and model",
        href: "/cars",
        note: "Check live donor counts across 100+ makes",
      },
      {
        label: "How to get donor car arrival alerts",
        href: "/guides/salvage-yard-arrival-alerts",
        note: "Get emailed or pinged on Discord when a fresh match arrives",
      },
    ],
    ctaHeading: "Ready to search live salvage yard inventory?",
    ctaBody: "Search by year, make, model, or VIN across 400+ yards in seconds, completely free.",
    ctaPrimary: { label: "Search live inventory", href: "/search" },
    ctaSecondary: { label: "Open interactive yard map", href: "/map" },
  },
];

export function guideStructuredData(article: GuideArticle) {
  const url = new URL(article.path, siteOrigin).href;

  const crumbs = {
    "@type": "BreadcrumbList" as const,
    itemListElement: [
      { "@type": "ListItem" as const, position: 1, name: "Home", item: siteOrigin },
      {
        "@type": "ListItem" as const,
        position: 2,
        name: "Guides",
        item: new URL("/guides", siteOrigin).href,
      },
      { "@type": "ListItem" as const, position: 3, name: article.title, item: url },
    ],
  };

  const articleNode = {
    "@type": "Article" as const,
    headline: article.title,
    description: article.description,
    datePublished: article.updatedAt,
    dateModified: article.updatedAt,
    mainEntityOfPage: url,
    author: { "@type": "Organization" as const, name: "Junkyard Index", url: siteOrigin },
    publisher: { "@type": "Organization" as const, name: "Junkyard Index", url: siteOrigin },
  };

  const faqNode = {
    "@type": "FAQPage" as const,
    mainEntity: article.faqs.map((faq) => ({
      "@type": "Question" as const,
      name: faq.question,
      acceptedAnswer: {
        "@type": "Answer" as const,
        text: faq.answer,
      },
    })),
  };

  const howToNode = article.steps
    ? [
        {
          "@type": "HowTo" as const,
          name: article.title,
          description: article.tldr,
          step: article.steps.map((step, index) => ({
            "@type": "HowToStep" as const,
            position: index + 1,
            name: step.name,
            text: step.detail,
          })),
        },
      ]
    : [];

  return {
    "@context": "https://schema.org",
    "@graph": [crumbs, articleNode, ...howToNode, faqNode],
  };
}
