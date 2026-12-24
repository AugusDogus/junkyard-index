import { siteOrigin } from "./site-origin.ts";

interface ComparisonTable {
  readonly heading: string;
  readonly leftLabel: string;
  readonly rightLabel: string;
  readonly rows: readonly {
    readonly criterion: string;
    readonly left: string;
    readonly right: string;
  }[];
}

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
  readonly kind: "compare" | "guide";
  readonly eyebrow: string;
  readonly title: string;
  readonly metaTitle: string;
  readonly description: string;
  readonly updatedAt: string;
  readonly updatedLabel: string;
  readonly tldr: string;
  readonly comparison?: ComparisonTable;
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
    slug: "row52-vs-junkyard-index",
    path: "/compare/row52-vs-junkyard-index",
    kind: "compare",
    eyebrow: "Comparison",
    title: "Row52 vs Junkyard Index",
    metaTitle: "Row52 vs Junkyard Index: Salvage Yard Inventory Search Compared",
    description:
      "Compare Row52 and Junkyard Index across yard networks (Pick-n-Pull, LKQ, Pull-A-Part, regionals), VIN spec filters, arrival alerts, and pricing.",
    updatedAt: "2026-12-21",
    updatedLabel: "Dec 21, 2026",
    tldr: "Row52 specializes in Pick-n-Pull and partner self-service yards with a built-in community parts-puller marketplace. Junkyard Index aggregates over 400 salvage yards across LKQ Pick Your Part, Pick-n-Pull, Pull-A-Part, Wrench-A-Part, Harry's U-Pull It, and regional independents into one search with VIN-decoded spec filters plus automated email and Discord arrival alerts.",
    comparison: {
      heading: "Row52 vs Junkyard Index at a glance",
      leftLabel: "Junkyard Index",
      rightLabel: "Row52",
      rows: [
        {
          criterion: "Salvage yard networks",
          left: "400+ yards across LKQ Pick Your Part, Pick-n-Pull, Pull-A-Part, Wrench-A-Part, Harry's U-Pull It, BYOT, and regional independents",
          right: "Pick-n-Pull locations plus participating partner self-service yards",
        },
        {
          criterion: "Search filters",
          left: "Year, make, model, VIN, distance radius, arrival window, color, state, yard, and VIN-decoded drivetrain, transmission, engine, and trim",
          right: "Year, make, model, VIN, ZIP radius, and yard selection",
        },
        {
          criterion: "New arrival alerts",
          left: "Automated email and Discord alerts per saved search (Full plan: $7/mo or $60/yr, 7-day free trial)",
          right: "Email vehicle alerts on supported Row52 yards",
        },
        {
          criterion: "Parts pullers",
          left: "Pilot parts-puller request intake available; primary focus is live cross-chain vehicle search",
          right: "Established community Parts Puller network for hiring local pullers",
        },
        {
          criterion: "Pricing",
          left: "Free (unlimited searches, first 24 results, 1 saved search), Full ($7/mo or $60/yr, 7-day free trial)",
          right: "Free vehicle search; fees apply when hiring a Parts Puller",
        },
      ],
    },
    sections: [
      {
        heading: "Coverage: single ecosystem vs cross-chain search",
        paragraphs: [
          "The biggest practical difference is which yards show up in your results. Row52 is built tightly around Pick-n-Pull and independent yards that publish directly into Row52. If your local metro is mostly Pick-n-Pull, Row52 covers those lots well.",
          "In most US metros, however, donor cars are split across competing operators. A shopper in Houston, Denver, Phoenix, Orlando, or Baltimore typically has to check LKQ Pick Your Part, Pull-A-Part, Pick-n-Pull, and two or three regional u-pull-it yards separately. Junkyard Index indexes all of those networks together so one query checks every yard within your driving radius.",
        ],
      },
      {
        heading: "Filtering donor cars by real mechanical specs",
        paragraphs: [
          "Salvage yard feeds rarely standardize trim, drivetrain, or transmission labels. One yard lists an F-150 with no drivetrain field while another puts cryptic trim codes in the model string.",
          "Junkyard Index enriches published inventory with VIN-decoded drivetrain, transmission, engine, and trim filters, plus arrival windows (such as arrived in the last 7 days) so you can focus on fresh donor cars before high-demand parts are stripped.",
        ],
      },
      {
        heading: "When Row52 is the better choice",
        paragraphs: [
          "Row52 remains a strong tool when you specifically need a remote puller in an established community marketplace or want to browse Row52's yard check-in history at Pick-n-Pull locations.",
        ],
        bullets: [
          "You want to hire an out-of-state Parts Puller directly inside Row52's existing marketplace.",
          "Every self-service yard near you is already a Pick-n-Pull or Row52 partner yard.",
        ],
      },
      {
        heading: "When Junkyard Index is the better choice",
        paragraphs: [
          "Choose Junkyard Index when you pull your own parts across multiple chains or hunt rare trims that only appear a few times a year.",
        ],
        bullets: [
          "You want to search LKQ Pick Your Part, Pick-n-Pull, Pull-A-Part, and regional yards in one pass.",
          "You want Discord or email notifications as soon as a matching donor vehicle is indexed.",
          "You need to filter by arrival date, yard row, or VIN-decoded mechanical specs.",
        ],
      },
    ],
    faqs: [
      {
        question: "Does Junkyard Index include Pick-n-Pull and Row52 yards?",
        answer:
          "Yes. Junkyard Index indexes Pick-n-Pull and Row52 yards alongside LKQ Pick Your Part, Pull-A-Part, Wrench-A-Part, Harry's U-Pull It, and regional salvage yards in a single search.",
      },
      {
        question: "Is Junkyard Index free to use like Row52?",
        answer:
          "Yes. Searches on Junkyard Index are free and unlimited with year range and distance radius filters, showing the first 24 results per search and 1 saved search. The optional Full plan ($7/mo or $60/yr, with a 7-day free trial for first-time subscribers) adds every result, power filters, unlimited saved searches, and email or Discord alerts.",
      },
      {
        question: "Which tool is better for finding rare donor cars quickly?",
        answer:
          "For rare donor vehicles, searching across all local chains at once and enabling daily email or Discord arrival alerts on Junkyard Index gives broader coverage than checking a single yard network.",
      },
    ],
    relatedLinks: [
      {
        label: "Search all 400+ salvage yards",
        href: "/search",
        note: "Filter live donor vehicles by year, make, model, VIN, and distance",
      },
      {
        label: "Pick-n-Pull inventory directory",
        href: "/chains/pick-n-pull",
        note: "Browse every Pick-n-Pull location with live vehicle counts",
      },
      {
        label: "LKQ Pick Your Part directory",
        href: "/chains/lkq-pick-your-part",
        note: "Browse every LKQ Pick Your Part yard by state",
      },
      {
        label: "How to get salvage yard arrival alerts",
        href: "/guides/salvage-yard-arrival-alerts",
        note: "Step-by-step setup for email and Discord alerts",
      },
    ],
    ctaHeading: "Search Row52, LKQ, and regional yards together",
    ctaBody:
      "Run a free search across every tracked yard in your area, or start a 7-day free trial on Full for daily email and Discord arrival alerts.",
    ctaPrimary: { label: "Search live inventory", href: "/search" },
    ctaSecondary: { label: "Compare plans", href: "/pricing" },
  },
  {
    slug: "pick-n-pull-vs-lkq-pick-your-part",
    path: "/compare/pick-n-pull-vs-lkq-pick-your-part",
    kind: "compare",
    eyebrow: "Comparison",
    title: "Pick-n-Pull vs LKQ Pick Your Part",
    metaTitle: "Pick-n-Pull vs LKQ Pick Your Part: Inventory Lookup & Yard Coverage",
    description:
      "Compare Pick-n-Pull and LKQ Pick Your Part on regional yard coverage, online vehicle inventory lookup, arrival freshness, and how to search both at once.",
    updatedAt: "2026-12-21",
    updatedLabel: "Dec 21, 2026",
    tldr: "LKQ Pick Your Part operates a wide self-service network across California, Florida, the Southeast, Texas, and the Midwest, while Pick-n-Pull has its deepest footprint across Northern California, the Pacific Northwest, Texas, the Midwest, and Western Canada. Both publish vehicle-level inventory online (year, make, model, VIN, row, and date set), and Junkyard Index lets you search both chains in one query.",
    comparison: {
      heading: "Pick-n-Pull vs LKQ Pick Your Part at a glance",
      leftLabel: "LKQ Pick Your Part",
      rightLabel: "Pick-n-Pull",
      rows: [
        {
          criterion: "Strongest regions",
          left: "Southern California, Florida, Texas, Mid-Atlantic, Southeast, and Midwest metros",
          right:
            "Northern California, Pacific Northwest, Nevada, Utah, Texas, Midwest, and Western Canada",
        },
        {
          criterion: "What online inventory shows",
          left: "Year, make, model, VIN, yard section/row, arrival date, and vehicle photos on most listings",
          right:
            "Year, make, model, VIN, row number, date set in yard, and vehicle photos on most listings",
        },
        {
          criterion: "Individual part stock",
          left: "Whole donor vehicles only; confirm part presence in person",
          right: "Whole donor vehicles only; confirm part presence in person",
        },
        {
          criterion: "Searching multiple locations",
          left: "LKQ's site searches LKQ yards only",
          right: "Pick-n-Pull and Row52 search Pick-n-Pull and partner yards only",
        },
        {
          criterion: "Combined lookup & alerts",
          left: "Indexed daily on Junkyard Index with cross-chain search and arrival alerts",
          right: "Indexed daily on Junkyard Index with cross-chain search and arrival alerts",
        },
      ],
    },
    sections: [
      {
        heading: "Where the two chains overlap and where they differ",
        paragraphs: [
          "Both Pick-n-Pull and LKQ Pick Your Part are self-service salvage yard chains: you pay a small admission fee, bring your own tools, pull the part off a donor vehicle, and pay a flat category price at checkout.",
          "Their geographic footprints are largely complementary, with major overlap in California, Texas, and parts of the Midwest. In metros where both operate, checking only one chain's website routinely misses half of the fresh donor vehicles within driving distance.",
        ],
      },
      {
        heading: "Why arrival date matters more than yard brand",
        paragraphs: [
          "At both Pick-n-Pull and LKQ Pick Your Part, high-demand parts such as manual transmissions, OEM headlights, body panels in common colors, and late-model interior trim are often pulled within 24 to 72 hours of a car hitting the lot.",
          "Sorting results by newest arrival date across every nearby yard is the single highest-leverage way to avoid wasted trips. Every yard page on Junkyard Index sorts vehicles newest-first and highlights arrivals from the last 7 days.",
        ],
      },
      {
        heading: "How to search both Pick-n-Pull and LKQ at once",
        paragraphs: [
          "Instead of opening separate tabs for each chain and re-entering your year, make, and model, enter your target vehicle and ZIP radius once on Junkyard Index. Results combine LKQ Pick Your Part, Pick-n-Pull, Pull-A-Part, and independent regional yards in a single distance- and date-sortable feed.",
        ],
      },
    ],
    faqs: [
      {
        question: "Can I search Pick-n-Pull and LKQ Pick Your Part inventory at the same time?",
        answer:
          "Yes. Junkyard Index indexes both LKQ Pick Your Part and Pick-n-Pull daily, letting you search across both chains plus Pull-A-Part and regional salvage yards in a single query.",
      },
      {
        question: "Do Pick-n-Pull or LKQ show whether a specific part is still on the car?",
        answer:
          "No. Both chains publish whole-vehicle inventory (year, make, model, VIN, row, and date added) rather than part-by-part stock. Checking the date the car arrived helps you spot fresh vehicles before they are picked over.",
      },
      {
        question: "How often is Pick-n-Pull and LKQ inventory refreshed on Junkyard Index?",
        answer:
          "Junkyard Index refreshes tracked yard inventories daily. New donor vehicles usually appear within a day or two of the yard publishing them online.",
      },
    ],
    relatedLinks: [
      {
        label: "LKQ Pick Your Part yards",
        href: "/chains/lkq-pick-your-part",
        note: "Live vehicle counts for every tracked LKQ Pick Your Part location",
      },
      {
        label: "Pick-n-Pull yards",
        href: "/chains/pick-n-pull",
        note: "Live vehicle counts for every tracked Pick-n-Pull location",
      },
      {
        label: "Pull-A-Part yards",
        href: "/chains/pull-a-part",
        note: "Live inventory across tracked Pull-A-Part locations",
      },
      {
        label: "Browse all junkyards by state",
        href: "/junkyards",
        note: "Find self-service and full-service yards in 49 states and provinces",
      },
    ],
    ctaHeading: "Check Pick-n-Pull, LKQ, and local yards in one search",
    ctaBody:
      "Stop bouncing between yard websites. Search live inventory across every major chain and regional yard by make, model, year, and distance.",
    ctaPrimary: { label: "Search both chains now", href: "/search" },
    ctaSecondary: { label: "Browse all chains", href: "/chains" },
  },
  {
    slug: "car-part-vs-junkyard-index",
    path: "/compare/car-part-vs-junkyard-index",
    kind: "compare",
    eyebrow: "Comparison",
    title: "Car-Part.com vs Junkyard Index",
    metaTitle: "Car-Part.com vs Junkyard Index: Full-Service Parts vs U-Pull-It Search",
    description:
      "Understand the difference between Car-Part.com (full-service dismantled parts) and Junkyard Index (live self-service donor vehicle inventory across 400+ yards).",
    updatedAt: "2026-12-21",
    updatedLabel: "Dec 21, 2026",
    tldr: "Car-Part.com is a marketplace for individual used parts dismantled and sold by full-service auto recyclers, often with shipping and warranties. Junkyard Index is a live vehicle search engine for self-service (u-pull-it) and regional salvage yards, showing whole donor cars, yard rows, VINs, and arrival dates so DIYers and parts pullers can pull OEM parts for a fraction of retail prices.",
    comparison: {
      heading: "Car-Part.com vs Junkyard Index at a glance",
      leftLabel: "Junkyard Index",
      rightLabel: "Car-Part.com",
      rows: [
        {
          criterion: "What is indexed",
          left: "Whole donor vehicles sitting in self-service and regional salvage yards",
          right: "Individual dismantled parts cataloged by full-service recyclers",
        },
        {
          criterion: "How you get the part",
          left: "Pull it yourself at the yard (bring tools) at flat self-service prices",
          right: "Buy over the counter or have the recycler ship it to you",
        },
        {
          criterion: "Typical cost",
          left: "Lowest OEM cost, especially for body panels, trim, wiring, modules, and interior pieces",
          right: "Higher retail recycler pricing plus shipping on heavy items",
        },
        {
          criterion: "Part availability guarantee",
          left: "Shows vehicle arrival date and row; confirm part condition in person",
          right: "Recycler grades and inventories specific parts (often with warranty)",
        },
        {
          criterion: "Arrival tracking & alerts",
          left: "Daily inventory updates with email and Discord alerts when matching donor cars arrive",
          right: "Manual part search across participating recyclers",
        },
      ],
    },
    sections: [
      {
        heading: "Self-service donor yards vs full-service recyclers",
        paragraphs: [
          "Car-Part.com and Junkyard Index solve two different halves of the used OEM parts market. Full-service recyclers listed on Car-Part.com dismantle vehicles, inventory individual assemblies like engines, transmissions, and doors, and ship them nationwide.",
          "Self-service yards indexed by Junkyard Index (including LKQ Pick Your Part, Pick-n-Pull, Pull-A-Part, Wrench-A-Part, and independent u-pull-it lots) put complete vehicles in rows and let you pull whatever you need for flat category prices. Many of these yards never list small interior clips, trim pieces, wiring harnesses, or sub-assemblies on Car-Part.com.",
        ],
      },
      {
        heading: "When Car-Part.com is the right tool",
        paragraphs: [
          "Use Car-Part.com when you need a verified, pulled major assembly shipped to your shop or home, or when a vehicle is too new to appear in self-service yards.",
        ],
        bullets: [
          "You need a low-mileage engine or transmission with a recycler warranty and freight delivery.",
          "Your vehicle is a late-model car rarely found in self-service u-pull-it lots.",
          "You do not have time or tools to pull the part yourself.",
        ],
      },
      {
        heading: "When Junkyard Index is the right tool",
        paragraphs: [
          "Use Junkyard Index whenever you want genuine OEM parts at self-service prices or need trim, hardware, harnesses, glass, or body panels that recyclers rarely list individually.",
        ],
        bullets: [
          "You want to save 50% to 80% on OEM parts by pulling them yourself locally.",
          "You are hunting specific colors, trims, manuals, or enthusiast chassis donors.",
          "You want automatic email or Discord alerts the day a matching donor car hits a yard near you.",
        ],
      },
    ],
    faqs: [
      {
        question: "Does Junkyard Index list individual parts like Car-Part.com?",
        answer:
          "No. Junkyard Index indexes whole donor vehicles at salvage yards (with year, make, model, VIN, row number, and arrival date), not individual pulled parts.",
      },
      {
        question: "Why use a self-service yard search instead of buying on Car-Part.com?",
        answer:
          "Self-service yards charge flat prices that are often a fraction of full-service recycler prices, and they let you pull small trim pieces, brackets, sensors, and interior parts that recyclers rarely catalog online.",
      },
      {
        question: "Can I use both Car-Part.com and Junkyard Index?",
        answer:
          "Yes. Many DIY mechanics and independent shops check Junkyard Index first to see if a fresh local donor car has arrived at a u-pull-it yard, and fall back to full-service recyclers or online marketplaces when no local donor is available.",
      },
    ],
    relatedLinks: [
      {
        label: "Search live donor vehicles",
        href: "/search",
        note: "Filter 480,000+ donor cars across 400+ salvage yards",
      },
      {
        label: "Browse inventory by make and model",
        href: "/cars",
        note: "See national counts and newest arrivals for over 1,000 models",
      },
      {
        label: "Row52 vs Junkyard Index",
        href: "/compare/row52-vs-junkyard-index",
        note: "Compare cross-chain salvage search tools",
      },
      {
        label: "How to search junkyard inventory online",
        href: "/guides/how-to-search-junkyard-inventory",
        note: "Read arrival dates, VINs, and row numbers before driving",
      },
    ],
    ctaHeading: "Find a local donor car before paying retail prices",
    ctaBody:
      "Search live self-service and regional yard inventory near your ZIP code for free, updated daily.",
    ctaPrimary: { label: "Search donor vehicles", href: "/search" },
    ctaSecondary: { label: "Browse yards by state", href: "/junkyards" },
  },
  {
    slug: "salvage-yard-arrival-alerts",
    path: "/guides/salvage-yard-arrival-alerts",
    kind: "guide",
    eyebrow: "Guide",
    title: "How to Get Alerts When a Donor Car Arrives at a Salvage Yard",
    metaTitle: "How to Get Salvage Yard Arrival Alerts (Email & Discord Guide)",
    description:
      "Set up automated email and Discord alerts when a matching donor vehicle arrives at LKQ Pick Your Part, Pick-n-Pull, Pull-A-Part, or regional salvage yards.",
    updatedAt: "2026-12-21",
    updatedLabel: "Dec 21, 2026",
    tldr: "To get notified as soon as a donor car hits a salvage yard near you, run a filtered search on Junkyard Index (year range, make, model, radius, and optional drivetrain, transmission, engine, or trim), save the search, and toggle email or Discord alerts on the Full plan ($7/mo or $60/yr, with a 7-day free trial). Alerts fire whenever newly indexed vehicles match your criteria across 400+ tracked yards.",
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
          "Save your search criteria and turn on email alerts, Discord alerts, or both on the Full plan ($7/mo or $60/yr, starting with a 7-day free trial for first-time subscribers).",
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
          "Email and Discord arrival alerts are included on the Full plan at $7/month or $60/year, with a 7-day free trial for first-time subscribers. Free accounts include 1 saved search without arrival alerts.",
      },
    ],
    relatedLinks: [
      {
        label: "Start a 7-day free trial for alerts",
        href: "/pricing",
        note: "Compare Free and Full plans",
      },
      {
        label: "Search live salvage inventory",
        href: "/search",
        note: "Build your first donor vehicle search across 400+ yards",
      },
      {
        label: "Row52 vs Junkyard Index",
        href: "/compare/row52-vs-junkyard-index",
        note: "See how cross-chain alerts compare with Row52",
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
    updatedAt: "2026-12-21",
    updatedLabel: "Dec 21, 2026",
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
        label: "Search 480,000+ live donor vehicles",
        href: "/search",
        note: "Filter by year, make, model, VIN, distance, and arrival window",
      },
      {
        label: "Browse junkyards by state",
        href: "/junkyards",
        note: "See all 400+ tracked yards and 52 multi-yard metro hubs",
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

export const COMPARE_ARTICLES = GUIDE_ARTICLES.filter((article) => article.kind === "compare");
export const HOWTO_ARTICLES = GUIDE_ARTICLES.filter((article) => article.kind === "guide");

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
