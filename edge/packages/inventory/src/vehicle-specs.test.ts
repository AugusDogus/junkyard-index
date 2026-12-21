import { expect, test } from "bun:test";
import { VehicleSpecs } from "./vehicle-specs.ts";

test("normalizes NHTSA and yard drivetrain labels without guessing on 4x2", () => {
  expect(VehicleSpecs.normalizeDrivetrain("AWD/All-Wheel Drive")).toBe("AWD");
  expect(VehicleSpecs.normalizeDrivetrain("4WD/4-Wheel Drive/4x4")).toBe("4WD");
  expect(VehicleSpecs.normalizeDrivetrain("RWD/Rear-Wheel Drive")).toBe("RWD");
  expect(VehicleSpecs.normalizeDrivetrain("FWD/Front-Wheel Drive")).toBe("FWD");
  expect(VehicleSpecs.normalizeDrivetrain("4x2")).toBeNull();
  expect(VehicleSpecs.normalizeDrivetrain(null)).toBeNull();
});

test("normalizes transmission kinds and skips ambiguous multi-option yard strings", () => {
  expect(VehicleSpecs.normalizeTransmissionKind("6-Speed Manual")).toBe("Manual");
  expect(VehicleSpecs.normalizeTransmissionKind("Manual/Standard")).toBe("Manual");
  expect(VehicleSpecs.normalizeTransmissionKind("0-Speed CVT")).toBe("CVT");
  expect(VehicleSpecs.normalizeTransmissionKind("6-Speed Automatic")).toBe("Automatic");
  expect(VehicleSpecs.normalizeTransmissionKind("4-Speed Automatic | 5-Speed Manual")).toBeNull();
  expect(VehicleSpecs.normalizeTransmissionKind("No data")).toBeNull();
});

test("derives engine spec tags and formats decoded engines and transmissions", () => {
  expect(
    VehicleSpecs.normalizeEngineSpecs({
      engine: "3.5L V6 EcoBoost",
      turbo: true,
      cylinders: 6,
    }),
  ).toEqual(["Turbo", "V6"]);

  expect(
    VehicleSpecs.normalizeEngineSpecs({
      engine: "6.7L Powerstroke",
      fuelType: "Diesel",
      cylinders: 8,
      turbo: true,
    }),
  ).toEqual(["Turbo", "Diesel", "V8+"]);

  expect(
    VehicleSpecs.normalizeEngineSpecs({
      engine: "2.0L I4",
      electrificationLevel: "Strong HEV (Hybrid Electric Vehicle)",
    }),
  ).toEqual(["Hybrid / EV", "4-Cylinder"]);

  expect(
    VehicleSpecs.formatDecodedEngine({
      displacementL: "2.0",
      engineCylinders: 4,
      engineConfiguration: "In-Line",
      turbo: true,
      fuelType: "Gasoline",
    }),
  ).toBe("2.0L I4 Turbo");

  expect(
    VehicleSpecs.formatDecodedTransmission({
      transmissionStyle: "Manual/Standard",
      transmissionSpeeds: 6,
    }),
  ).toBe("6-Speed Manual");
});
