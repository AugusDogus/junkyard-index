import { milesBetween } from "./distance.ts";
import type { SearchCard } from "./search-card.ts";
import type { VehicleDestination } from "./vehicle-destination.ts";
import { VehicleName } from "./vehicle-name.ts";

const monthDayUtc = new Intl.DateTimeFormat("en-US", {
  month: "short",
  day: "numeric",
  timeZone: "UTC",
});

const monthDayYearUtc = new Intl.DateTimeFormat("en-US", {
  month: "short",
  day: "numeric",
  year: "numeric",
  timeZone: "UTC",
});

const dayKeyFormatters = new Map<string, Intl.DateTimeFormat>();

function dayKeyFormatter(timeZone: string): Intl.DateTimeFormat {
  let formatter = dayKeyFormatters.get(timeZone);

  if (!formatter) {
    formatter = new Intl.DateTimeFormat("en-CA", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    });
    dayKeyFormatters.set(timeZone, formatter);
  }

  return formatter;
}

const STATE_TIME_ZONES = new Map<string, string>(
  Object.entries({
    // US states & DC
    AL: "America/Chicago",
    AK: "America/Anchorage",
    AZ: "America/Phoenix",
    AR: "America/Chicago",
    CA: "America/Los_Angeles",
    CO: "America/Denver",
    CT: "America/New_York",
    DE: "America/New_York",
    DC: "America/New_York",
    FL: "America/New_York",
    GA: "America/New_York",
    HI: "Pacific/Honolulu",
    ID: "America/Boise",
    IL: "America/Chicago",
    IN: "America/Indiana/Indianapolis",
    IA: "America/Chicago",
    KS: "America/Chicago",
    KY: "America/New_York",
    LA: "America/Chicago",
    ME: "America/New_York",
    MD: "America/New_York",
    MA: "America/New_York",
    MI: "America/Detroit",
    MN: "America/Chicago",
    MS: "America/Chicago",
    MO: "America/Chicago",
    MT: "America/Denver",
    NE: "America/Chicago",
    NV: "America/Los_Angeles",
    NH: "America/New_York",
    NJ: "America/New_York",
    NM: "America/Denver",
    NY: "America/New_York",
    NC: "America/New_York",
    ND: "America/Chicago",
    OH: "America/New_York",
    OK: "America/Chicago",
    OR: "America/Los_Angeles",
    PA: "America/New_York",
    RI: "America/New_York",
    SC: "America/New_York",
    SD: "America/Chicago",
    TN: "America/Chicago",
    TX: "America/Chicago",
    UT: "America/Denver",
    VT: "America/New_York",
    VA: "America/New_York",
    WA: "America/Los_Angeles",
    WV: "America/New_York",
    WI: "America/Chicago",
    WY: "America/Denver",
    // Canadian provinces & territories
    AB: "America/Edmonton",
    BC: "America/Vancouver",
    MB: "America/Winnipeg",
    NB: "America/Moncton",
    NL: "America/St_Johns",
    NS: "America/Halifax",
    NT: "America/Yellowknife",
    NU: "America/Iqaluit",
    ON: "America/Toronto",
    PE: "America/Halifax",
    QC: "America/Toronto",
    SK: "America/Regina",
    YT: "America/Whitehorse",
  }),
);

function yardTimeZone(input: {
  readonly state?: string | null | undefined;
  readonly lng?: number | null | undefined;
}): string {
  const code = input.state?.trim().toUpperCase() ?? "";
  const lng = input.lng;

  if (lng != null && Number.isFinite(lng)) {
    if (code === "TX" && lng < -104.5) return "America/Denver";

    if (code === "FL" && lng < -85.2) return "America/Chicago";

    if (code === "TN" && lng > -85.1) return "America/New_York";

    if (code === "KY" && lng < -86) return "America/Chicago";

    if (code === "ID" && lng < -116.5) return "America/Los_Angeles";

    if (code === "IN" && lng < -87) return "America/Chicago";

    if (code === "SD" && lng < -100.5) return "America/Denver";

    if (code === "ND" && lng < -101.5) return "America/Denver";

    if (code === "NE" && lng < -100.5) return "America/Denver";

    if (code === "KS" && lng < -101) return "America/Denver";

    if (code === "OR" && lng > -118) return "America/Boise";
  }

  return STATE_TIME_ZONES.get(code) ?? "UTC";
}

/** ISO calendar day (`YYYY-MM-DD`) in the yard's timezone (or UTC when omitted). */
function yardDayKey(at: number, timeZone = "UTC"): string {
  return dayKeyFormatter(timeZone).format(new Date(at));
}

function isFutureYardDate(
  addedBy: "yard" | "observed" | "first-seen",
  addedAt: number,
  now: number,
  timeZone = "UTC",
): boolean {
  const todayKey = yardDayKey(now, timeZone);

  if (addedBy === "yard") {
    // Yard available dates are stored as date-only calendar days at UTC midnight.
    return yardDayKey(addedAt, "UTC") > todayKey;
  }

  return addedAt > now && yardDayKey(addedAt, timeZone) > todayKey;
}

function isNewYardArrival(input: {
  readonly addedBy: "yard" | "observed" | "first-seen";
  readonly addedAt: number;
  readonly badgesUntil: number | null;
  readonly stale: string | null;
  readonly timeZone?: string | undefined;
}): boolean {
  if (input.stale !== null || input.badgesUntil === null || input.addedBy === "first-seen") {
    return false;
  }

  if (isFutureYardDate(input.addedBy, input.addedAt, input.badgesUntil, input.timeZone ?? "UTC")) {
    return false;
  }

  return input.addedAt >= input.badgesUntil - 7 * 86_400_000 && input.addedAt <= input.badgesUntil;
}

function text(value: string | null | undefined): string | null {
  const trimmed = value?.trim();

  return trimmed && !/^(unknown|n\/?a|-)$/i.test(trimmed) ? trimmed : null;
}

function compareKey(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]/g, "");
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export interface VehicleTitleParts {
  readonly base: string;
  readonly trim: string | null;
  readonly full: string;
}

export interface YardPlaceParts {
  readonly yard: string | null;
  readonly suffix: string | null;
  readonly full: string | null;
}

function trimWithoutModel(model: string, trim: string): string | null {
  const normalizedModel = model.replace(/\s+/g, " ").trim();
  const normalizedTrim = trim.replace(/\s+/g, " ").trim();

  if (!normalizedTrim) return null;

  if (!normalizedModel) return normalizedTrim;

  if (normalizedTrim.toLowerCase() === normalizedModel.toLowerCase()) return null;

  const prefix = new RegExp(`^${escapeRegExp(normalizedModel)}\\s+(.+)$`, "i");
  const match = prefix.exec(normalizedTrim);

  if (!match) return normalizedTrim;

  const remainder = match[1]?.trim() ?? "";

  return remainder || null;
}

function titleParts(input: {
  readonly year: number;
  readonly make: string;
  readonly model: string;
  readonly trim?: string | null | undefined;
}): VehicleTitleParts {
  const make = VehicleName.display(input.make.trim());
  const model = VehicleName.display(input.model.trim());
  const base = [String(input.year), make, model].filter(Boolean).join(" ");
  const rawTrim = text(input.trim);
  const trim = rawTrim ? trimWithoutModel(model, VehicleName.display(rawTrim)) : null;

  return { base, trim, full: trim ? `${base} ${trim}` : base };
}

/**
 * Formats yard name and city/state on one line without repeating a city already
 * at the end of the yard name ("Pick Your Part - Victorville" + "Victorville, CA"
 * becomes "Pick Your Part Victorville, CA").
 */
function yardPlace(input: {
  readonly name?: string | null | undefined;
  readonly city?: string | null | undefined;
  readonly state?: string | null | undefined;
}): YardPlaceParts {
  const rawName = text(input.name);
  const yard = rawName ? rawName.replace(/\s+[-\u2013]\s+/g, " ") : null;
  const city = text(input.city);
  const state = text(input.state);
  const place = [city, state].filter(Boolean).join(", ") || null;

  if (!yard) return { yard: null, suffix: null, full: place };

  if (!city && !state) return { yard, suffix: null, full: yard };

  if (city && state) {
    const cityStateEnd = new RegExp(
      `(?:^|\\b)${escapeRegExp(city)}(?:,\\s*|\\s+)${escapeRegExp(state)}[.,\\s]*$`,
      "i",
    );

    if (cityStateEnd.test(yard)) {
      return { yard, suffix: null, full: yard };
    }
  }

  if (city) {
    const cityEnd = new RegExp(`(?:^|\\b)${escapeRegExp(city)}[.,\\s]*$`, "i");

    if (cityEnd.test(yard)) {
      const suffix = state ? `, ${state}` : null;

      return { yard, suffix, full: suffix ? `${yard}${suffix}` : yard };
    }
  }

  const suffix = place ? `, ${place}` : null;

  return { yard, suffix, full: suffix ? `${yard}${suffix}` : yard };
}

function position(vehicle: Pick<SearchCard, "section" | "row" | "space">): string {
  return [
    ["Section", vehicle.section],
    ["Row", vehicle.row],
    ["Space", vehicle.space],
  ]
    .flatMap(([label, value]) => {
      const raw = text(value);

      if (!raw) return [];

      const detail = raw.replace(new RegExp(`^${label}\\s+`, "i"), "").trim();

      if (!detail) return [];

      // Yards without row numbers export row 0; it is not a place to look.
      if (label === "Row" && /^0+$/.test(detail)) return [];

      return [`${label} ${detail}`];
    })
    .join(", ");
}

/** Fixes all-caps colors ("GRAY" -> "Gray", "DARK BLUE" -> "Dark blue") while keeping mixed case. */
function color(value: string | null | undefined): string | null {
  const cleaned = text(value);

  if (!cleaned) return null;

  if (cleaned === cleaned.toUpperCase() && /[A-Z]/.test(cleaned)) {
    return cleaned
      .toLowerCase()
      .replace(/(^|\/\s*)([a-z])/g, (_, prefix: string, ch: string) => prefix + ch.toUpperCase());
  }

  return cleaned;
}

/**
 * Shows "listed as ..." only when it adds information not already in the title,
 * compared after removing case, spaces, and punctuation (S10/S15/SONOMA yes, EQUINOX no).
 */
function yardModel(input: {
  readonly title: string;
  readonly sourceModel: string | null | undefined;
}): string | null {
  const cleaned = text(input.sourceModel);

  if (!cleaned) return null;

  const sourceKey = compareKey(cleaned);

  if (!sourceKey) return null;

  if (compareKey(input.title).includes(sourceKey)) return null;

  return `listed as ${cleaned}`;
}

function shortDate(
  value: number | string | Date,
  referenceYear: number = new Date().getUTCFullYear(),
): string | null {
  const date = value instanceof Date ? value : new Date(value);

  if (!Number.isFinite(date.getTime())) return null;

  return date.getUTCFullYear() === referenceYear
    ? monthDayUtc.format(date)
    : monthDayYearUtc.format(date);
}

export interface VehicleDateLine {
  readonly kind: "available" | "stale" | "missing";
  readonly text: string;
}

function searchDate(
  card: Pick<SearchCard, "isMissing" | "missingSinceAt" | "yardConfirmedAt" | "arrivalDate">,
  referenceYear: number = new Date().getUTCFullYear(),
): VehicleDateLine {
  if (card.isMissing) {
    const missingDate =
      card.missingSinceAt !== null ? shortDate(card.missingSinceAt * 1000, referenceYear) : null;

    return {
      kind: "missing",
      text: missingDate ? `Missing since ${missingDate}` : "Marked missing",
    };
  }

  if (card.yardConfirmedAt !== undefined) {
    const checked = shortDate(card.yardConfirmedAt, referenceYear);

    if (checked) return { kind: "stale", text: `Last checked ${checked}` };
  }

  if (card.arrivalDate.kind === "yard") {
    const available = shortDate(card.arrivalDate.date, referenceYear);

    if (available) return { kind: "available", text: `Available ${available}` };
  }

  if (card.arrivalDate.kind === "seen") {
    const seen = shortDate(card.arrivalDate.date, referenceYear);

    if (seen) return { kind: "available", text: `Seen ${seen}` };
  }

  return { kind: "available", text: "Date unknown" };
}

function yardAddedDate(
  addedBy: "yard" | "observed" | "first-seen",
  addedAt: number,
  options?: {
    readonly now?: number | undefined;
    readonly timeZone?: string | undefined;
    readonly referenceYear?: number | undefined;
    readonly lowercase?: boolean | undefined;
  },
): string | null {
  const now = options?.now ?? Date.now();
  const timeZone = options?.timeZone ?? "UTC";
  const referenceYear = options?.referenceYear ?? Number(yardDayKey(now, timeZone).slice(0, 4));
  const formatted = shortDate(addedAt, referenceYear);

  if (!formatted) return null;

  if (isFutureYardDate(addedBy, addedAt, now, timeZone)) {
    return `${options?.lowercase ? "available " : "Available "}${formatted}`;
  }

  const prefix =
    addedBy === "yard"
      ? options?.lowercase
        ? "in the yard since "
        : "In the yard since "
      : addedBy === "observed"
        ? options?.lowercase
          ? "seen "
          : "Seen "
        : options?.lowercase
          ? "first seen "
          : "First seen ";

  return `${prefix}${formatted}`;
}

function specs(items: ReadonlyArray<string | null | undefined>): string | null {
  const parts = items.flatMap((item) => {
    const cleaned = text(item);

    return cleaned ? [cleaned] : [];
  });

  return parts.length > 0 ? parts.join(", ") : null;
}

function destinationLabel(destination: VehicleDestination): string {
  if (destination.kind === "unavailable") return "Provider link unavailable";

  if (destination.kind === "manual-search") return "Search yard site";

  if (destination.label === "View inventory" || destination.label === "View vehicle") {
    return "View yard listing";
  }

  return destination.label;
}

function miles(distance: number | null): string | null {
  if (distance === null || !Number.isFinite(distance) || distance < 0) return null;

  if (distance > 0 && distance < 1) return "<1 mi";

  return `${Math.round(distance).toLocaleString("en-US")} mi`;
}

function distance(card: SearchCard, origin: { lat: number; lng: number } | null) {
  if (card._rankingInfo)
    return (card._rankingInfo.geoDistance * (card._rankingInfo.geoPrecision ?? 1)) / 1609.344;

  return origin ? milesBetween(origin, card._geoloc) : null;
}

export const VehicleCardDetails = {
  text,
  yardTimeZone,
  yardDayKey,
  isFutureYardDate,
  isNewYardArrival,
  titleParts,
  yardPlace,
  position,
  color,
  yardModel,
  shortDate,
  searchDate,
  yardAddedDate,
  specs,
  destinationLabel,
  miles,
  distance,
} as const;
