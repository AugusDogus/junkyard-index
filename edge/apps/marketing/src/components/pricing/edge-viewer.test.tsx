import { afterEach, expect, test } from "bun:test";
import { renderToString } from "react-dom/server";
import { rewritePricingViewer } from "./edge-viewer.ts";
import { buildGeoProofCatalog } from "./geo-proof.ts";
import { BillingOverview, type PricingViewer } from "./plans.ts";
import PricingPlans from "./PricingPlans.tsx";

const proofCatalog = {
  ...buildGeoProofCatalog(null),
  totalYards: 9,
  regions: [{ code: "TX", name: "Texas", yards: 5, vehicles: 900, weekly: 40 }],
};

const islands = [
  <PricingPlans sourcePage="pricing" proofCatalog={proofCatalog} />,
  <PricingPlans sourcePage="home" />,
];

const viewers: readonly PricingViewer[] = [
  { kind: "guest", region: "TX" },
  ...BillingOverview.literals.flatMap((billing): readonly PricingViewer[] => [
    { kind: "account", billing, region: "TX" },
    { kind: "account", billing, trialEligible: true },
    { kind: "account", billing, trialEligible: false },
  ]),
];

/** Attribute order, empty values and how "&" is escaped do not reach the DOM. */
function canonical(html: string): string {
  return html
    .replaceAll("&amp;", "&")
    .replace(/(<[a-z0-9]+)((?: [^\s=>/]+(?:="[^"]*")?)+)/gu, (_, tag: string, attributes: string) =>
      [tag, ...(attributes.match(/[^\s=]+(?:="[^"]*")?/gu) ?? []).toSorted()]
        .join(" ")
        .replaceAll('=""', ""),
    );
}

afterEach(() => {
  Reflect.deleteProperty(globalThis, "document");
});

test("the first render matches the page the Worker serves to each signed-in visitor", () => {
  for (const island of islands) {
    const guestPage = `<html><head></head><body>${renderToString(island)}</body></html>`;

    for (const viewer of viewers) {
      const served = rewritePricingViewer(new HTMLRewriter(), viewer).transform(guestPage);
      const textContent = /<script id="jyi-pricing-viewer"[^>]*>(.*?)<\/script>/u.exec(served)?.[1];
      const body = /<body>(.*)<\/body>/su.exec(served)?.[1] ?? "";

      expect(textContent).toBe(JSON.stringify(viewer));

      Object.defineProperty(globalThis, "document", {
        configurable: true,
        value: { getElementById: () => ({ textContent }) },
      });
      const firstRender = renderToString(island);
      Reflect.deleteProperty(globalThis, "document");

      expect(canonical(body)).toBe(canonical(firstRender));
    }
  }
});
