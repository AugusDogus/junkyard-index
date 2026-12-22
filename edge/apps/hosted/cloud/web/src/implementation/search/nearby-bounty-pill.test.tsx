import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { buildNearbyBountyPill, NearbyBountyPillView } from "./nearby-bounty-pill.tsx";

test("renders nothing when there are 0 matching bounties or no active ZIP", () => {
  expect(
    renderToStaticMarkup(
      <NearbyBountyPillView
        data={{ count: 0, maxBountyCents: 0, maxPullerPayoutCents: 0, topBounty: null }}
        zipCode="60448"
      />,
    ),
  ).toBe("");

  expect(
    renderToStaticMarkup(
      <NearbyBountyPillView
        data={{
          count: 1,
          maxBountyCents: 10000,
          maxPullerPayoutCents: 8500,
          topBounty: { id: "b-1", bountyCents: 10000, pullerPayoutCents: 8500 },
        }}
        zipCode={null}
      />,
    ),
  ).toBe("");
});

test("renders compact 1-match and multi-match inline pills using net puller payout", () => {
  const single = buildNearbyBountyPill(
    {
      count: 1,
      maxBountyCents: 10000,
      maxPullerPayoutCents: 8500,
      topBounty: { id: "b-1", bountyCents: 10000, pullerPayoutCents: 8500 },
    },
    "60448",
    50,
  );

  expect(single).toEqual({
    label: "$85 pull near 60448",
    href: "/bounties?zip=60448&radius=50&bounty=b-1",
  });

  const multiHtml = renderToStaticMarkup(
    <NearbyBountyPillView
      data={{
        count: 2,
        maxBountyCents: 10000,
        maxPullerPayoutCents: 8500,
        topBounty: { id: "b-2", bountyCents: 10000, pullerPayoutCents: 8500 },
      }}
      zipCode="18202"
    />,
  );

  expect(multiHtml).toContain("2 pulls near 18202 · up to $85");
  expect(multiHtml).not.toContain("$100");
  expect(multiHtml).toContain('href="/bounties?zip=18202&amp;radius=50"');
  expect(multiHtml).toContain("guest-nearby-bounty-pill");
});

test("falls back cleanly to bountyCents when rollout payload omits pullerPayoutCents", () => {
  expect(
    buildNearbyBountyPill(
      { count: 1, maxBountyCents: 10000, topBounty: { id: "b-1", bountyCents: 10000 } },
      "60448",
      50,
    ),
  ).toEqual({
    label: "$100 pull near 60448",
    href: "/bounties?zip=60448&radius=50&bounty=b-1",
  });

  expect(
    buildNearbyBountyPill(
      { count: 2, maxBountyCents: 10000, topBounty: { id: "b-2", bountyCents: 10000 } },
      "18202",
      50,
    ),
  ).toEqual({
    label: "2 pulls near 18202 · up to $100",
    href: "/bounties?zip=18202&radius=50",
  });
});
