import { Schema } from "effect";
import { email } from "./input.ts";

const zipPattern = /^[0-9]{5}$/u;
const vinPattern = /^[A-HJ-NPR-Z0-9]{11,17}$/iu;

const zip = Schema.Trim.check(
  Schema.isPattern(zipPattern, { message: "ZIP code must be 5 digits" }),
);

const ProRole = Schema.Literals([
  "parts_flipper",
  "mobile_puller",
  "auto_shop",
  "enthusiast",
  "other",
]);

const ProPriceBand = Schema.Literals(["29_mo", "39_mo", "49_mo", "unsure"]);

const ProTopFeature = Schema.Literals([
  "vin_filters",
  "instant_alerts",
  "bulk_watchlists",
  "csv_export",
  "high_value_feed",
]);

const ProSourcePage = Schema.Literals(["pro", "pricing", "search"]);

export const ProWaitlist = Schema.Struct({
  email: Schema.Trim.check(email, Schema.isMaxLength(320)),
  role: ProRole,
  targetPrice: ProPriceBand,
  topFeature: ProTopFeature,
  donorFocus: Schema.optional(
    Schema.Trim.check(
      Schema.isMaxLength(300, { message: "Donor focus must be at most 300 characters" }),
    ),
  ),
  sourcePage: ProSourcePage,
});

const PullBudgetRange = Schema.Literals(["under_150", "150_350", "350_750", "750_plus", "unsure"]);

const DeliveryPreference = Schema.Literals(["ship_to_me", "local_pickup", "either"]);

export const PartPullRequest = Schema.Struct({
  requesterName: Schema.Trim.check(
    Schema.isMinLength(1, { message: "Name is required" }),
    Schema.isMaxLength(100, { message: "Name must be at most 100 characters" }),
  ),
  requesterEmail: Schema.Trim.check(email, Schema.isMaxLength(320)),
  vehicleSummary: Schema.Trim.check(
    Schema.isMinLength(3, { message: "Vehicle year, make, and model are required" }),
    Schema.isMaxLength(200, { message: "Vehicle summary must be at most 200 characters" }),
  ),
  partNeeded: Schema.Trim.check(
    Schema.isMinLength(3, { message: "Describe the part you need pulled" }),
    Schema.isMaxLength(500, { message: "Part description must be at most 500 characters" }),
  ),
  destinationZip: zip,
  budgetRange: PullBudgetRange,
  deliveryPreference: DeliveryPreference,
  referenceVin: Schema.optional(
    Schema.Trim.check(
      Schema.isPattern(vinPattern, {
        message: "Reference VIN must be 11 to 17 letters and numbers",
      }),
    ),
  ),
  notes: Schema.optional(
    Schema.Trim.check(
      Schema.isMaxLength(1500, { message: "Notes must be at most 1500 characters" }),
    ),
  ),
});

export const PullerApplication = Schema.Struct({
  name: Schema.Trim.check(
    Schema.isMinLength(1, { message: "Name is required" }),
    Schema.isMaxLength(100, { message: "Name must be at most 100 characters" }),
  ),
  email: Schema.Trim.check(email, Schema.isMaxLength(320)),
  homeZip: zip,
  metroArea: Schema.Trim.check(
    Schema.isMinLength(2, { message: "Metro area is required" }),
    Schema.isMaxLength(120, { message: "Metro area must be at most 120 characters" }),
  ),
  frequentYards: Schema.Trim.check(
    Schema.isMinLength(2, { message: "List at least one salvage yard you visit" }),
    Schema.isMaxLength(500, { message: "Yards list must be at most 500 characters" }),
  ),
  canShip: Schema.Boolean,
  specialties: Schema.optional(
    Schema.Trim.check(
      Schema.isMaxLength(500, { message: "Specialties must be at most 500 characters" }),
    ),
  ),
});

export const normalizedReferenceVin = (value: string | undefined): string | null => {
  const trimmed = value?.trim().toUpperCase();

  return trimmed ? trimmed : null;
};
