import type { APIRoute } from "astro";
import { FullTrial } from "../components/pricing/plans.ts";
import { siteOrigin } from "../content/site-origin.ts";

export function buildLlmsTxt(): string {
  return [
    "# Junkyard Index",
    "",
    "> Live salvage yard and u-pull-it vehicle search engine covering 497,000+ donor vehicles across 450+ yards in the United States and Canada (Pick-n-Pull, Pull-A-Part, LKQ Pick Your Part, Wrench-A-Part, iPull-uPull, and regional full-service yards).",
    "",
    "## Live AI & Agent Access",
    `- Remote MCP Server (Streamable HTTP, anonymous read-only): ${siteOrigin}/mcp`,
    "  - `search_salvage_vehicles`: Search live donor vehicles by year, make, model, ZIP, radius, drivetrain, transmission, engine, and trim.",
    "  - `find_nearby_junkyards`: Find u-pull-it and full-service salvage yards by ZIP, city, or state with live vehicle counts and distances.",
    "  - `get_yard_inventory`: Browse live inventory and top makes at a specific salvage yard.",
    "  - `decode_salvage_vin`: Decode a 17-character VIN via NHTSA data and check matching live salvage donors.",
    `- WebMCP Browser Tools: Progressive enhancement via \`navigator.modelContext\` / \`document.modelContext\` on ${siteOrigin}.`,
    "",
    "## Core Pages",
    `- [Live Salvage Vehicle Search](${siteOrigin}/search): Filter live donor cars by year, make, model, specs, and distance.`,
    `- [Salvage Yard Directory](${siteOrigin}/junkyards): Browse tracked u-pull-it and full-service yards by state and city.`,
    `- [Vehicle Make & Model Directory](${siteOrigin}/cars): Live donor counts by make and model.`,
    `- [Salvage Yard Chains](${siteOrigin}/chains): Directory of major self-service yard networks.`,
    `- [Part Pull Bounties](${siteOrigin}/bounties): Post or claim local salvage part pull bounties.`,
    `- [Arrival Alert Plans](${siteOrigin}/pricing): Free (unlimited search and 1 saved search) and ${FullTrial.planName} ($7/mo or $60/yr, 7-day free trial) with every result, power filters, unlimited saved searches, and email/Discord alerts.`,
    "",
    "## Guides & Comparisons",
    `- [Salvage Yard Guides](${siteOrigin}/guides): Practical guides for finding donor vehicles and setting arrival alerts.`,
    `- [Row52 vs Junkyard Index](${siteOrigin}/compare/row52-vs-junkyard-index): Coverage, alerts, and search comparison.`,
    `- [Pick-n-Pull vs LKQ Pick Your Part](${siteOrigin}/compare/pick-n-pull-vs-lkq-pick-your-part): Self-service chain comparison.`,
    `- [Car-Part.com vs Junkyard Index](${siteOrigin}/compare/car-part-vs-junkyard-index): Whole-vehicle u-pull-it lookup vs full-service part listings.`,
    `- [Salvage Yard Arrival Alerts Guide](${siteOrigin}/guides/salvage-yard-arrival-alerts): How to get notified first when a donor car lands.`,
    `- [How to Search Junkyard Inventory](${siteOrigin}/guides/how-to-search-junkyard-inventory): Tips for searching u-pull-it inventory across chains.`,
    "",
    "## Legal & Support",
    `- [Privacy Policy](${siteOrigin}/privacy)`,
    `- [Terms of Service](${siteOrigin}/terms)`,
    `- [Contact](${siteOrigin}/contact)`,
    "",
  ].join("\n");
}

export const GET: APIRoute = () =>
  new Response(buildLlmsTxt(), {
    headers: { "content-type": "text/plain; charset=utf-8" },
  });
