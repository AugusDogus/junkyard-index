import { siteOrigin } from "../../content/site-origin.ts";

export function homeMetadata(yardCount: number) {
  const count = yardCount.toLocaleString("en-US");
  const pageTitle = `Search Junkyard Inventory at ${count} Salvage Yards`;

  return {
    pageTitle,
    socialTitle: pageTitle,
    canonicalPath: "/",
    description: `Search live inventory at ${count} salvage yards, including LKQ Pick Your Part, Pick-n-Pull, and Pull-A-Part. Updated daily, with alerts when a match arrives.`,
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
  ],
};
