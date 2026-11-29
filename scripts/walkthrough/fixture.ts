import { readFileSync } from "node:fs";
import { join } from "node:path";

/** Canned vehicles, built by build-fixture.ts from live rows as Algolia stores them. */
export const FIXTURE_PATH = join(import.meta.dir, "fixture", "vehicles.json");

/** One vehicle record: the fields the mock search reads, plus the whole record. */
export type FixtureVehicle = {
  objectID: string;
  year: number;
  make: string;
  model: string;
  color: string;
  source: string;
  state: string;
  stateAbbr: string;
  locationName: string;
  yardTypes: string[];
  availableDateTs: number;
  arrivalDateKnown: number;
  lat: number;
  lng: number;
  /** Every attribute as Algolia returns it. */
  record: Readonly<Record<string, unknown>>;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function text(record: Record<string, unknown>, key: string): string {
  const value = record[key];
  return typeof value === "string" ? value : "";
}

function number(record: Record<string, unknown>, key: string): number {
  const value = record[key];
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

export const FixtureVehicle = {
  /** Reads one record, or null when it lacks an ID, year, make or model. */
  parse(value: unknown): FixtureVehicle | null {
    if (!isRecord(value)) return null;
    const objectID = text(value, "objectID");
    const year = number(value, "year");
    const make = text(value, "make");
    const model = text(value, "model");
    if (!objectID || !year || !make || !model) return null;
    const geoloc = isRecord(value._geoloc) ? value._geoloc : {};
    const yardTypes = Array.isArray(value.yardTypes)
      ? value.yardTypes.filter(
          (type): type is string => typeof type === "string",
        )
      : [];
    return {
      objectID,
      year,
      make,
      model,
      color: text(value, "color"),
      source: text(value, "source"),
      state: text(value, "state"),
      stateAbbr: text(value, "stateAbbr"),
      locationName: text(value, "locationName"),
      yardTypes,
      availableDateTs: number(value, "availableDateTs"),
      arrivalDateKnown: number(value, "arrivalDateKnown"),
      lat: number(geoloc, "lat"),
      lng: number(geoloc, "lng"),
      record: value,
    };
  },

  /** The committed fixture. Throws if the file is missing or holds no vehicles. */
  load(path: string = FIXTURE_PATH): FixtureVehicle[] {
    const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
    const records =
      isRecord(parsed) && Array.isArray(parsed.records) ? parsed.records : [];
    const vehicles = records
      .map(FixtureVehicle.parse)
      .filter((vehicle): vehicle is FixtureVehicle => vehicle !== null);
    if (vehicles.length === 0)
      throw new Error(
        `${path} holds no usable vehicles, so the mock search would answer every query with nothing. Rebuild it with scripts/walkthrough/build-fixture.ts (see the README).`,
      );
    return vehicles;
  },
} as const;
