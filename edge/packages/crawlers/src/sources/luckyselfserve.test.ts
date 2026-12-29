import { describe, expect, test } from "bun:test";
import { VehicleResult } from "../engine/public.ts";
import { LUCKYSELFSERVE_SOURCE } from "./luckyselfserve.ts";

describe("luckyselfserve unified-engine source", () => {
  test("configures 10s Crawl-delay spacing, normalizes colors, and preserves sourceMake", () => {
    expect(LUCKYSELFSERVE_SOURCE.source).toBe("luckyselfserve");
    expect(LUCKYSELFSERVE_SOURCE.site.limits?.spacingMs?.value).toBe(10_000);
    expect(LUCKYSELFSERVE_SOURCE.site.limits?.notReadMaxRatio?.value).toBe(0.1);
    expect(LUCKYSELFSERVE_SOURCE.yards.kind).toBe("static");

    if (LUCKYSELFSERVE_SOURCE.yards.kind !== "static") return;
    const yard = LUCKYSELFSERVE_SOURCE.yards.yards[0];

    expect(yard?.code).toBe("grand-rapids");
    expect(yard?.initialMinimumCount).toBe(615);

    if (yard === undefined) return;

    const ok = LUCKYSELFSERVE_SOURCE.toVehicle(
      {
        id: "7001",
        url: "https://luckyselfserve.com/listings/2017-ford-mustang/",
        imageUrl: "https://ik.imagekit.io/lucky/7001.jpg",
        dateAdded: "12/27/2026",
        year: "2017",
        make: "CHEVY",
        model: "MALIBU",
        vin: "1FA6P8CFXH5100003",
        color: "DARK BLUE",
        engine: "2.0L",
        transmission: "---",
      },
      yard,
    );

    expect(VehicleResult.$is("Accepted")(ok)).toBe(true);

    if (VehicleResult.$is("Accepted")(ok)) {
      expect(ok.vehicle.make).toBe("Chevrolet");
      expect(ok.vehicle.sourceMake).toBe("CHEVY");
      expect(ok.vehicle.sourceModel).toBe("MALIBU");
      expect(ok.vehicle.color).toBe("Dark Blue");
      expect(ok.vehicle.transmission).toBeNull();
    }

    const missingVin = LUCKYSELFSERVE_SOURCE.toVehicle(
      {
        id: "7002",
        url: "https://luckyselfserve.com/listings/2017-ford-focus/",
        imageUrl: null,
        dateAdded: null,
        year: "2017",
        make: "FORD",
        model: "FOCUS",
        vin: null,
        color: null,
        engine: null,
        transmission: null,
      },
      yard,
    );

    expect(VehicleResult.$is("Rejected")(missingVin)).toBe(true);
  });
});
