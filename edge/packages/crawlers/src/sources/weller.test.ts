import { describe, expect, test } from "bun:test";
import { VehicleResult } from "../engine/public.ts";
import { WELLER_SOURCE } from "./weller.ts";

describe("weller unified-engine source", () => {
  test("configures 10s Crawl-delay spacing, weller-bot UA profile, WY/MI yard metadata, and check-digit VIN validation", () => {
    expect(WELLER_SOURCE.source).toBe("weller");
    expect(WELLER_SOURCE.site.userAgentProfile).toBe("weller-bot");
    expect(WELLER_SOURCE.site.limits?.spacingMs?.value).toBe(10_000);
    expect(WELLER_SOURCE.site.limits?.notReadMaxRatio?.value).toBe(0.1);
    expect(WELLER_SOURCE.yards.kind).toBe("static");

    if (WELLER_SOURCE.yards.kind !== "static") return;
    const yard = WELLER_SOURCE.yards.yards[0];

    expect(yard?.code).toBe("wyoming");
    expect(yard?.initialMinimumCount).toBe(453);

    if (yard === undefined) return;

    const ok = WELLER_SOURCE.toVehicle(
      {
        id: "9001",
        url: "https://www.wellerselfserve.com/listings/2014-honda-accord/",
        imageUrl: "https://ik.imagekit.io/weller/car.jpg",
        dateAdded: "12/28/2026",
        year: "2014",
        make: "HONDA",
        model: "ACCORD",
        vin: "1HGCM82633A004352",
        color: "DARK BLUE",
        engine: "2.4L",
        transmission: "Auto",
      },
      yard,
    );

    expect(VehicleResult.$is("Accepted")(ok)).toBe(true);

    if (VehicleResult.$is("Accepted")(ok)) {
      expect(ok.vehicle.color).toBe("DARK BLUE");
      expect(ok.vehicle.sourceMake).toBeUndefined();
      expect(ok.vehicle.sourceModel).toBeUndefined();
      expect(ok.vehicle.availableDate).toBe("2026-12-28");
      expect(ok.vehicle.detailsUrl).toBe(
        "https://www.wellerselfserve.com/listings/2014-honda-accord/",
      );
    }

    const badCheckDigit = WELLER_SOURCE.toVehicle(
      {
        id: "9002",
        url: "https://www.wellerselfserve.com/listings/2014-honda-civic/",
        imageUrl: null,
        dateAdded: "12/28/2026",
        year: "2014",
        make: "HONDA",
        model: "CIVIC",
        vin: "1HGCM82603A100002",
        color: null,
        engine: null,
        transmission: null,
      },
      yard,
    );

    expect(VehicleResult.$is("Rejected")(badCheckDigit)).toBe(true);
  });
});
