import { expect, test } from "bun:test";
import { ordinaryProviderTargetAllowed } from "./ordinary-provider-target";
import { PONTIAC_ORIGIN as origin } from "./pontiac-yard-metadata";

test("Pontiac receipts accept only canonical requests for the Pontiac store", () => {
  const valid = (path: string, yard = "105") =>
    ordinaryProviderTargetAllowed(
      "pontiac",
      origin,
      origin + path,
      "GET",
      false,
      yard,
    );
  for (const path of [
    "/used-car-parts-pontiac",
    "/api/vehicles/recent/105",
    "/api/vehicles/years",
    "/api/vehicles/make/2007",
    "/api/vehicles/model/2007/Make%20",
    "/api/vehicles/search/?store=105&year=2007&make=Make+&model=Model",
    "/api/vehicles/123",
  ])
    expect(valid(path)).toBe(true);
  for (const path of [
    "/anything",
    "/api/vehicles/001",
    "/api/vehicles/9007199254740992",
    "/api/vehicles/recent/106",
    "/api/vehicles/123?unused",
    "/api/vehicles/model/2007/%ZZ",
    "/api/vehicles/search/?store=106&year=2007&make=A&model=B",
    "/api/vehicles/search/?store=105&year=2007&make=A&model=B&extra=1",
  ])
    expect(valid(path)).toBe(false);
  expect(valid("/api/vehicles/123", "106")).toBe(false);
});
