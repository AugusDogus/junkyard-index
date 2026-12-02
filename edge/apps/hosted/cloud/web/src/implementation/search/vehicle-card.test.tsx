import { expect, test } from "bun:test";
import type { SearchCard } from "@junkyard-index/inventory/search-card";
import { renderToStaticMarkup } from "react-dom/server";
import { VehicleCard } from "./vehicle-card.tsx";

test("a stored Ario search hit renders a link to the exact vehicle", () => {
  const card: SearchCard = {
    objectID: "5488528",
    source: "autorecycler",
    vin: "1G1105S38JU149204",
    year: 2018,
    make: "Chevrolet",
    model: "Impala",
    sourceModel: null,
    color: null,
    trim: null,
    transmission: null,
    engine: null,
    imageUrl: null,
    stockNumber: null,
    detailsUrl: "https://ario.autorecycler.io/search?yard=ez-pull-n-pay-birmingham&inv=5488528",
    locationCode: "birmingham",
    locationName: "Ez Pull N Pay",
    locationCity: "Birmingham",
    stateAbbr: "AL",
    section: null,
    row: null,
    space: null,
    missingSinceAt: null,
    isMissing: false,
    arrivalDate: { kind: "unknown" },
    _geoloc: { lat: 33.5, lng: -86.8 },
  };

  const html = renderToStaticMarkup(<VehicleCard card={card} priority={false} origin={null} />);

  expect(html).toContain(
    'href="https://ario.autorecycler.io/yard/ez-pull-n-pay-birmingham?inventory=5488528"',
  );
  expect(html).toContain(
    'aria-label="View vehicle for the 2018 Chevrolet Impala (opens in a new tab)"',
  );
  expect(html).not.toContain("/search?yard=");
});
