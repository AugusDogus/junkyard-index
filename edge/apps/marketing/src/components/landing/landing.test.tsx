import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { HomeFaq } from "./HomeFaq.tsx";
import { HomeSearchHero } from "./HomeSearchHero.tsx";
import { HomeStateIndex } from "./HomeStateIndex.tsx";
import { homeMetadata, homeStructuredData } from "./home-metadata.ts";
import { RecentVehicles } from "./RecentVehicles.tsx";

test("server-rendered arrivals keep their yard destinations, indexed UTC date and a stale-yard label", () => {
  const arrival = {
    year: 2004,
    make: "Honda",
    model: "Civic",
    city: "Omaha",
    state: "NE",
    imageUrl: null,
    indexedAt: "2026-11-20T23:30:00.000Z",
    yardHref: "/junkyards/nebraska/omaha",
    lastChecked: "Last checked Nov 17",
  };

  const html = renderToStaticMarkup(
    <RecentVehicles
      vehicles={[arrival, { ...arrival, model: "Accord", yardHref: null, lastChecked: null }]}
    />,
  );

  expect(html).toContain('href="/junkyards/nebraska/omaha"');
  expect(html).toContain('href="/search?q=2004%20Honda%20Accord" rel="nofollow"');
  expect(html.match(/Last checked Nov 17/g)).toHaveLength(1);
  expect(html.match(/No photo/g)).toHaveLength(2);
  expect(html.match(/Nov 20/g)).toHaveLength(2);
  expect(html).toContain('aria-label="Pause recent vehicles"');
});

test("arrival photos carry what their script falls back to: the yard's own copy, then the empty panel", () => {
  const photo = "https://photos.example.test/civic.jpg";

  const html = renderToStaticMarkup(
    <RecentVehicles
      vehicles={[
        {
          year: 2004,
          make: "Honda",
          model: "Civic",
          city: "Omaha",
          state: "NE",
          imageUrl: photo,
          indexedAt: "2026-11-20T23:30:00.000Z",
          yardHref: null,
          lastChecked: null,
        },
      ]}
    />,
  );

  expect(html).toContain(`data-original="${photo}"`);
  expect(html).toContain('src="https://wsrv.nl/?');
  expect(html).toMatch(/<template data-missing-photo="true">.*No photo.*<\/template>/u);
});

test("empty arrivals and every state and chain remain navigable before hydration", () => {
  const arrivals = renderToStaticMarkup(<RecentVehicles vehicles={[]} />);
  expect(arrivals).toContain("No recent vehicles to show.");
  expect(arrivals).toContain('href="/search"');
  expect(arrivals).not.toContain('aria-label="Pause recent vehicles"');

  const states = renderToStaticMarkup(
    <HomeStateIndex
      regions={[{ name: "Alberta", href: "/junkyards/alberta", yards: 1 }]}
      chains={[{ name: "Example", href: "/chains/example", yards: 3 }]}
      topYards={[
        {
          name: "LKQ Pick Your Part - Austin",
          place: "Austin, TX",
          href: "/junkyards/texas/pick-your-part-austin",
          vehicles: 1420,
        },
      ]}
      topModels={[
        {
          title: "Ford F-150",
          href: "/cars/ford/f-150",
          count: 14955,
        },
      ]}
    />,
  );

  for (const href of [
    "/junkyards",
    "/chains",
    "/cars",
    "/junkyards/alberta",
    "/chains/example",
    "/junkyards/texas/pick-your-part-austin",
    "/cars/ford/f-150",
  ])
    expect(states).toContain(`href="${href}"`);
  expect(states).toContain("Example inventory");
  expect(states).toContain("Most common cars");
  expect(states).toContain("1 yard");
  expect(states).toContain("1,420 vehicles");
  expect(states).toContain("14,955 vehicles");
});

test("landing metadata, mobile text entry, nearby search and native FAQ disclosures keep their production contracts", () => {
  expect(homeMetadata(399).pageTitle).toBe("Search Junkyard Inventory at 399 Salvage Yards");
  expect(homeMetadata(399, 214500).pageTitle).toBe(
    "Junkyard Search: 214,500 Vehicles at 399 Yards",
  );
  expect(homeMetadata(399, 214500).description).toContain("214,500 live vehicles");
  expect(homeStructuredData["@graph"].map((node) => node["@type"])).toEqual([
    "Organization",
    "WebSite",
    "FAQPage",
  ]);
  const form = renderToStaticMarkup(<HomeSearchHero />);
  expect(form).toContain('href="/search?arrivalWindow%5B%5D=7d&amp;radius=50"');
  // The search works without a script, so text typed before one loads is kept.
  expect(form).toMatch(/<form [^>]*action="\/search"[^>]*>.*<input[^>]* name="q"/u);
  expect(form).toContain('autoCorrect="off"');
  expect(form).toContain('autoCapitalize="none"');
  expect(renderToStaticMarkup(<HomeFaq />).match(/<details /g)).toHaveLength(6);
});
