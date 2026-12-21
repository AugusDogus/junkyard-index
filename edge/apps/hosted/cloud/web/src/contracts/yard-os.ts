import { Schema } from "effect";

const VIN_PATTERN = /^[A-HJ-NPR-Z0-9]{17}$/u;
const YEAR_CODES = "ABCDEFGHJKLMNPRSTVWXY123456789";

const CHECK_DIGIT_VALUES = new Map<string, number>(
  Object.entries({
    A: 1,
    B: 2,
    C: 3,
    D: 4,
    E: 5,
    F: 6,
    G: 7,
    H: 8,
    J: 1,
    K: 2,
    L: 3,
    M: 4,
    N: 5,
    P: 7,
    R: 9,
    S: 2,
    T: 3,
    U: 4,
    V: 5,
    W: 6,
    X: 7,
    Y: 8,
    Z: 9,
  }),
);

const CHECK_DIGIT_WEIGHTS = [8, 7, 6, 5, 4, 3, 2, 10, 0, 9, 8, 7, 6, 5, 4, 3, 2] as const;

function normalize(raw: string): string {
  return raw
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9]/gu, "");
}

function isValidFormat(vin: string): boolean {
  return VIN_PATTERN.test(vin);
}

function hasValidCheckDigit(vin: string): boolean {
  if (!isValidFormat(vin)) return false;

  let sum = 0;

  for (let index = 0; index < 17; index += 1) {
    const ch = vin[index] ?? "";
    const value = CHECK_DIGIT_VALUES.get(ch) ?? Number(ch);
    const weight = CHECK_DIGIT_WEIGHTS[index] ?? 0;
    sum += value * weight;
  }

  const remainder = sum % 11;
  const expected = remainder === 10 ? "X" : String(remainder);

  return vin[8] === expected;
}

/**
 * Decode model year from VIN position 10 using the 30-year cycle.
 * Per ISO 3779 / 49 CFR 565, position 7 is numeric for 1980-2009
 * and alphabetic for 2010-2039.
 */
function inferModelYear(vin: string, currentYear = new Date().getUTCFullYear()): number | null {
  if (!isValidFormat(vin)) return null;

  const code = vin[9] ?? "";
  const offset = YEAR_CODES.indexOf(code);

  if (offset < 0) return null;

  const pos7 = vin[6] ?? "";
  const isModernCycle = /[A-Z]/u.test(pos7);
  const candidate = (isModernCycle ? 2010 : 1980) + offset;

  if (candidate > currentYear + 1) return candidate - 30;

  return candidate;
}

/**
 * Extract a 17-character VIN from a raw camera barcode scan.
 * Automotive door-jamb Code 39 stickers frequently prepend an "I" import flag
 * (producing 18 characters like "I1HGCM82633A004352").
 */
function extractFromScan(raw: string): string | null {
  const cleaned = raw.trim().toUpperCase();

  if (cleaned.length === 18 && cleaned.startsWith("I")) {
    const stripped = cleaned.slice(1);

    if (isValidFormat(stripped)) return stripped;
  }

  const compact = normalize(cleaned);

  if (isValidFormat(compact)) return compact;

  const embedded = /[A-HJ-NPR-Z0-9]{17}/gu;
  let firstFormatMatch: string | null = null;

  for (const match of cleaned.matchAll(embedded)) {
    const candidate = match[0];

    if (hasValidCheckDigit(candidate)) return candidate;

    if (firstFormatMatch === null) firstFormatMatch = candidate;
  }

  return firstFormatMatch;
}

export const YardOsVin = {
  normalize,
  isValidFormat,
  hasValidCheckDigit,
  inferModelYear,
  extractFromScan,
} as const;

export const YardOsVinDecodeSource = Schema.Literals([
  "cache_plus_vpic",
  "vpic_live",
  "cache_only",
]);

export type YardOsVinDecodeSource = typeof YardOsVinDecodeSource.Type;

export const YardOsVinDecodeResult = Schema.Struct({
  vin: Schema.String,
  year: Schema.Int,
  make: Schema.String,
  model: Schema.String,
  trim: Schema.NullOr(Schema.String),
  engine: Schema.NullOr(Schema.String),
  transmission: Schema.NullOr(Schema.String),
  driveType: Schema.NullOr(Schema.String),
  bodyClass: Schema.NullOr(Schema.String),
  fuelType: Schema.NullOr(Schema.String),
  checkDigitValid: Schema.Boolean,
  source: YardOsVinDecodeSource,
  latencyMs: Schema.Int,
});

export type YardOsVinDecodeResult = typeof YardOsVinDecodeResult.Type;

export const YardOsVinDecodeErrorCode = Schema.Literals([
  "invalid_vin",
  "not_found",
  "upstream_unavailable",
]);

export const YardOsVinDecodeError = Schema.Struct({
  error: Schema.String,
  code: YardOsVinDecodeErrorCode,
});

export type YardOsVinDecodeError = typeof YardOsVinDecodeError.Type;
