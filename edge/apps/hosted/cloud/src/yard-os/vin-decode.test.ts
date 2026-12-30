import { describe, expect, test } from "bun:test";
import { YardOsVin } from "@junkyard-index/hosted-cloud-web/yard-os";
import { Effect, Option } from "effect";
import {
  decodeYardOsVin,
  formatEngineSpec,
  formatTransmissionSpec,
  parseVpicResponseText,
} from "./vin-decode.ts";

describe("YardOsVin", () => {
  test("normalizes and validates 17-character VINs", () => {
    expect(YardOsVin.normalize(" 1hgcm-82633 a004352 ")).toBe("1HGCM82633A004352");
    expect(YardOsVin.isValidFormat("1HGCM82633A004352")).toBe(true);
    expect(YardOsVin.isValidFormat("1HGCM82633A00435")).toBe(false);
    expect(YardOsVin.isValidFormat("1IGCM82633A004352")).toBe(false);
  });

  test("validates ISO 3779 check digit", () => {
    expect(YardOsVin.hasValidCheckDigit("1HGCM82633A004352")).toBe(true);
    expect(YardOsVin.hasValidCheckDigit("1HGCM82643A004352")).toBe(false);
  });

  test("infers model year across the 1980-2009 and 2010-2039 cycles", () => {
    expect(YardOsVin.inferModelYear("1HGCM82633A004352", 2026)).toBe(2003);
    expect(YardOsVin.inferModelYear("1FTEW1EP5JFA12345", 2026)).toBe(2018);
  });

  test("extracts VIN from 18-character door-jamb Code 39 barcodes with leading I", () => {
    expect(YardOsVin.extractFromScan("I1HGCM82633A004352")).toBe("1HGCM82633A004352");
    expect(YardOsVin.extractFromScan("VIN:1HGCM82633A004352|ROW14")).toBe("1HGCM82633A004352");
    expect(YardOsVin.extractFromScan("not-a-vin")).toBeNull();
  });
});

describe("vPIC parsing and formatting", () => {
  test("formats engine and transmission specs concisely for yard cards", () => {
    expect(
      formatEngineSpec({
        displacementL: "2.400000",
        cylinders: "4",
        configuration: "In-Line",
        fuelType: "Gasoline",
      }),
    ).toBe("2.4L I4");

    expect(
      formatEngineSpec({
        displacementL: "5.0",
        cylinders: "8",
        configuration: "V-Shaped",
        fuelType: "Gasoline",
      }),
    ).toBe("5.0L V8");

    expect(
      formatTransmissionSpec({
        speeds: "6",
        style: "Automatic",
      }),
    ).toBe("6-Speed Automatic");

    expect(
      formatTransmissionSpec({
        speeds: null,
        style: "Continuously Variable Transmission (CVT)",
      }),
    ).toBe("CVT");
  });

  test("parses NHTSA vPIC response into canonical JYI make and model", () => {
    const sample = JSON.stringify({
      Results: [
        {
          ErrorCode: "0",
          Make: "FORD",
          Model: "F-150",
          ModelYear: "2018",
          Trim: "XLT",
          Series: "SuperCrew",
          DriveType: "4WD/4-Wheel Drive/4x4",
          DisplacementL: "2.7",
          EngineCylinders: "6",
          EngineConfiguration: "V-Shaped",
          TransmissionStyle: "Automatic",
          TransmissionSpeeds: "10",
          BodyClass: "Pickup",
          FuelTypePrimary: "Gasoline",
        },
      ],
    });

    const parsed = parseVpicResponseText(sample);

    expect(parsed).toEqual({
      year: 2018,
      make: "Ford",
      model: "F-150",
      trim: "XLT",
      engine: "2.7L V6",
      transmission: "10-Speed Automatic",
      driveType: "4WD",
      bodyClass: "Pickup",
      fuelType: "Gasoline",
    });
  });

  test("falls back to vin_decode_cache when live vPIC is unavailable", async () => {
    const outcome = await Effect.runPromise(
      decodeYardOsVin("1HGCM82633A004352", {
        lookupCache: () =>
          Effect.succeed(
            Option.some({
              make: "Honda",
              model: "Accord",
              year: 2003,
              trim: "EX",
              driveType: "FWD/Front-Wheel Drive",
            }),
          ),
        fetchVpic: () => Effect.succeed(Option.none()),
      }),
    );

    expect(outcome.ok).toBe(true);

    if (outcome.ok) {
      expect(outcome.result.make).toBe("Honda");
      expect(outcome.result.model).toBe("Accord");
      expect(outcome.result.trim).toBe("EX");
      expect(outcome.result.driveType).toBe("FWD");
      expect(outcome.result.source).toBe("cache_only");
    }
  });

  test("resolves Lincoln Mark VIII from vPIC series and from 1993-1998 model year when series is absent", async () => {
    const vpic = parseVpicResponseText(
      JSON.stringify({
        Results: [
          {
            ErrorCode: "0",
            Make: "LINCOLN",
            Model: "Mark",
            ModelYear: "1998",
            Series: "VIII",
            Trim: "Base",
          },
        ],
      }),
    );

    expect(vpic?.model).toBe("Mark VIII");

    const cached = await Effect.runPromise(
      decodeYardOsVin("1LNLM91V6PY778312", {
        lookupCache: () =>
          Effect.succeed(
            Option.some({
              make: "Lincoln",
              model: "Mark",
              year: 1993,
              series: null,
              trim: "Base",
            }),
          ),
        fetchVpic: () => Effect.succeed(Option.none()),
      }),
    );

    expect(cached.ok).toBe(true);

    if (cached.ok) expect(cached.result.model).toBe("Mark VIII");
  });
});
