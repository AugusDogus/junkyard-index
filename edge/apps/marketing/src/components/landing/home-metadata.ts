import { FullTrial } from "../pricing/plans.ts";
import { siteOrigin } from "../../content/site-origin.ts";

export const HOME_FAQ_ENTRIES = [
  {
    question: "What is Junkyard Index?",
    answerText:
      "Junkyard Index brings vehicle listings from multiple salvage yards into one search. Look up a year, make, model, or VIN to find matching vehicles, then check the yard listing for details before you visit.",
  },
  {
    question: "Can I search for a specific part?",
    answerText:
      "We index vehicles, not individual parts. Search for a vehicle that may have the part you need, then confirm compatibility and availability with the yard. A listed vehicle does not guarantee that a particular part is still on it.",
  },
  {
    question: "Which junkyards are included?",
    answerText:
      "We index inventory from chains including LKQ Pick Your Part, Pick-n-Pull, and Pull-A-Part, plus regional yards. Browse the map and yard directory above, or see every yard by state with its full inventory. If a yard is missing, you can request it.",
  },
  {
    question: "How often is the inventory updated?",
    answerText:
      "We refresh inventory daily. How soon a vehicle appears depends on when its yard publishes the listing. Vehicles and parts can be removed between updates, so confirm availability with the yard before making a trip.",
  },
  {
    question: "Is Junkyard Index free to use?",
    answerText: `Yes. Searches are free and unlimited, each shows its first 24 results, and free accounts include 1 saved search. ${FullTrial.planName} adds every result, advanced filters, unlimited saved searches, and email and Discord arrival alerts. See the plan comparison for details.`,
  },
  {
    question: "Can I get an alert when a vehicle arrives?",
    answerText: `Yes. With ${FullTrial.planLabel}, save a search and enable email or Discord alerts. We notify you when newly indexed vehicles match it. You can choose which saved searches send alerts and how you receive them.`,
  },
] as const;

export function homeMetadata(yardCount: number, vehicleCount?: number) {
  const yards = yardCount.toLocaleString("en-US");
  const vehicles = vehicleCount && vehicleCount > 0 ? vehicleCount.toLocaleString("en-US") : null;

  const pageTitle = vehicles
    ? `Junkyard Search: ${vehicles} Vehicles at ${yards} Yards`
    : `Search Junkyard Inventory at ${yards} Salvage Yards`;

  const description = vehicles
    ? `Search ${vehicles} live vehicles across ${yards} salvage yards, including LKQ Pick Your Part, Pick-n-Pull, and Pull-A-Part. Updated daily with VINs, photos, and arrival alerts.`
    : `Search live inventory at ${yards} salvage yards, including LKQ Pick Your Part, Pick-n-Pull, and Pull-A-Part. Updated daily, with alerts when a match arrives.`;

  return {
    pageTitle,
    socialTitle: pageTitle,
    canonicalPath: "/",
    description,
  };
}

export const homeStructuredData = {
  "@context": "https://schema.org",
  "@graph": [
    {
      "@type": "Organization",
      "@id": siteOrigin + "/#organization",
      name: "Junkyard Index",
      url: siteOrigin,
      logo: siteOrigin + "/favicon.svg",
      sameAs: ["https://github.com/AugusDogus/junkyard-index"],
    },
    {
      "@type": "WebSite",
      "@id": siteOrigin + "/#website",
      name: "Junkyard Index",
      url: siteOrigin,
      publisher: { "@id": siteOrigin + "/#organization" },
      potentialAction: {
        "@type": "SearchAction",
        target: {
          "@type": "EntryPoint",
          urlTemplate: siteOrigin + "/search?q={search_term_string}",
        },
        "query-input": "required name=search_term_string",
      },
    },
    {
      "@type": "FAQPage",
      "@id": siteOrigin + "/#faq",
      mainEntity: HOME_FAQ_ENTRIES.map((item) => ({
        "@type": "Question",
        name: item.question,
        acceptedAnswer: {
          "@type": "Answer",
          text: item.answerText,
        },
      })),
    },
  ],
};
