import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { NearbyBountiesCard } from "./nearby-bounties.tsx";

test("lists nearby requests with their payout, and nothing when there are none", () => {
  const html = renderToStaticMarkup(
    <NearbyBountiesCard
      bounties={[
        {
          id: "b-nearby",
          partName: "Oil pump plate and gears",
          yearMin: 2006,
          yearMax: 2006,
          make: "Subaru",
          model: "B9 Tribeca",
          pullerPayoutCents: 8500,
          shippingCents: 3500,
          distanceMiles: 14,
        },
      ]}
    />,
  );

  expect(html).toContain("Open parts requests near your yards");
  expect(html).toContain("Oil pump plate and gears");
  expect(html).toContain("$85");
  expect(html).toContain("+ $35 shipping");
  expect(html).toContain('href="/bounties?bounty=b-nearby"');
  expect(renderToStaticMarkup(<NearbyBountiesCard bounties={[]} />)).toBe("");
});
