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

// --- Live Yard OS Contracts (PR #2) ---

export const YardOsRole = Schema.Literals(["owner", "manager", "intake"]);

export type YardOsRole = typeof YardOsRole.Type;

export const YardOsServiceType = Schema.Literals(["self_service", "full_service", "both"]);

export type YardOsServiceType = typeof YardOsServiceType.Type;

export const YardOsYardStatus = Schema.Literals(["draft", "preview", "active", "paused"]);

export type YardOsYardStatus = typeof YardOsYardStatus.Type;

export const YardOsIntakeStatus = Schema.Literals(["on_lot", "crushed", "removed"]);

export type YardOsIntakeStatus = typeof YardOsIntakeStatus.Type;

export const YardOsPersistedDecodeSource = Schema.Literals([
  "vin_decode_cache",
  "vpic_live",
  "manual",
]);

export type YardOsPersistedDecodeSource = typeof YardOsPersistedDecodeSource.Type;

export const YardOsPhotoContentType = Schema.Literals(["image/jpeg", "image/png", "image/webp"]);

export const YardOsPhotoRef = Schema.Struct({
  id: Schema.String,
  sha256: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u)),
  url: Schema.String,
  contentType: YardOsPhotoContentType,
  bytes: Schema.Int,
  width: Schema.NullOr(Schema.Int),
  height: Schema.NullOr(Schema.Int),
  sortOrder: Schema.Int,
});

export type YardOsPhotoRef = typeof YardOsPhotoRef.Type;

export const YardOsPhotoInput = Schema.Struct({
  sha256: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u)),
  contentType: YardOsPhotoContentType,
  bytes: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 4_000_000 })),
  width: Schema.NullOr(Schema.Int.check(Schema.isGreaterThan(0))),
  height: Schema.NullOr(Schema.Int.check(Schema.isGreaterThan(0))),
});

export type YardOsPhotoInput = typeof YardOsPhotoInput.Type;

export const YardOsLiveVehicle = Schema.Struct({
  id: Schema.String,
  yardId: Schema.String,
  vin: Schema.String,
  status: YardOsIntakeStatus,
  year: Schema.Int,
  make: Schema.String,
  model: Schema.String,
  trim: Schema.NullOr(Schema.String),
  engine: Schema.NullOr(Schema.String),
  transmission: Schema.NullOr(Schema.String),
  driveType: Schema.NullOr(Schema.String),
  bodyClass: Schema.NullOr(Schema.String),
  color: Schema.NullOr(Schema.String),
  stockNumber: Schema.NullOr(Schema.String),
  section: Schema.NullOr(Schema.String),
  row: Schema.NullOr(Schema.String),
  space: Schema.NullOr(Schema.String),
  conditionNotes: Schema.NullOr(Schema.String),
  decodeSource: YardOsPersistedDecodeSource,
  publishedAt: Schema.String,
  crushedAt: Schema.NullOr(Schema.String),
  updatedAt: Schema.String,
  photos: Schema.Array(YardOsPhotoRef),
});

export type YardOsLiveVehicle = typeof YardOsLiveVehicle.Type;

export const YardOsDemandMake = Schema.Struct({
  make: Schema.String,
  count: Schema.Int,
});

export const YardOsDemandSnapshot = Schema.Struct({
  buyersWithin50Mi: Schema.Int,
  buyersWithin100Mi: Schema.Int,
  activeAlertsWithin50Mi: Schema.Int,
  activeAlertsWithin100Mi: Schema.Int,
  topMakes: Schema.Array(YardOsDemandMake),
  computedAt: Schema.String,
});

export type YardOsDemandSnapshot = typeof YardOsDemandSnapshot.Type;

export const YardOsMemberSummary = Schema.Struct({
  id: Schema.String,
  userId: Schema.String,
  name: Schema.String,
  email: Schema.String,
  role: YardOsRole,
  status: Schema.Literals(["active", "revoked"]),
  createdAt: Schema.String,
});

export type YardOsMemberSummary = typeof YardOsMemberSummary.Type;

export const YardOsInviteSummary = Schema.Struct({
  id: Schema.String,
  role: YardOsRole,
  email: Schema.NullOr(Schema.String),
  expiresAt: Schema.String,
  acceptedAt: Schema.NullOr(Schema.String),
  revokedAt: Schema.NullOr(Schema.String),
  createdAt: Schema.String,
});

export type YardOsInviteSummary = typeof YardOsInviteSummary.Type;

export const YardOsYardProfileSummary = Schema.Struct({
  id: Schema.String,
  slug: Schema.String,
  name: Schema.String,
  serviceType: YardOsServiceType,
  address: Schema.NullOr(Schema.String),
  city: Schema.String,
  state: Schema.String,
  postalCode: Schema.NullOr(Schema.String),
  lat: Schema.NullOr(Schema.Number),
  lng: Schema.NullOr(Schema.Number),
  phone: Schema.NullOr(Schema.String),
  websiteUrl: Schema.NullOr(Schema.String),
  status: YardOsYardStatus,
  livePublishingEnabled: Schema.Boolean,
  sections: Schema.Array(Schema.String),
  role: YardOsRole,
});

export type YardOsYardProfileSummary = typeof YardOsYardProfileSummary.Type;

export const YardOsSelectedYard = Schema.Struct({
  profile: YardOsYardProfileSummary,
  vehicles: Schema.Array(YardOsLiveVehicle),
  demand: YardOsDemandSnapshot,
  members: Schema.Array(YardOsMemberSummary),
  invites: Schema.Array(YardOsInviteSummary),
});

export type YardOsSelectedYard = typeof YardOsSelectedYard.Type;

export const YardOsWorkspaceResponse = Schema.Struct({
  authenticated: Schema.Boolean,
  isAdmin: Schema.Boolean,
  user: Schema.NullOr(
    Schema.Struct({
      id: Schema.String,
      name: Schema.String,
      email: Schema.String,
    }),
  ),
  yards: Schema.Array(YardOsYardProfileSummary),
  selectedYard: Schema.NullOr(YardOsSelectedYard),
});

export type YardOsWorkspaceResponse = typeof YardOsWorkspaceResponse.Type;

export const YardOsInvitePreviewResponse = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("valid"),
    yardId: Schema.String,
    yardName: Schema.String,
    city: Schema.String,
    state: Schema.String,
    role: YardOsRole,
    expiresAt: Schema.String,
    authenticated: Schema.Boolean,
    alreadyMember: Schema.Boolean,
    emailRestricted: Schema.Boolean,
  }),
  Schema.Struct({
    kind: Schema.Literal("invalid"),
    reason: Schema.String,
  }),
]);

export type YardOsInvitePreviewResponse = typeof YardOsInvitePreviewResponse.Type;

export const CreateYardProfileInput = Schema.Struct({
  slug: Schema.String.check(Schema.isPattern(/^[a-z0-9]+(?:-[a-z0-9]+)*$/u)),
  name: Schema.NonEmptyString,
  serviceType: YardOsServiceType,
  address: Schema.NullOr(Schema.String),
  city: Schema.NonEmptyString,
  state: Schema.String.check(Schema.isPattern(/^[A-Za-z]{2}$/u)),
  postalCode: Schema.NullOr(Schema.String),
  lat: Schema.NullOr(Schema.Finite.check(Schema.isBetween({ minimum: -90, maximum: 90 }))),
  lng: Schema.NullOr(Schema.Finite.check(Schema.isBetween({ minimum: -180, maximum: 180 }))),
  phone: Schema.NullOr(Schema.String),
  websiteUrl: Schema.NullOr(Schema.String),
  status: YardOsYardStatus,
  sections: Schema.Array(Schema.NonEmptyString),
});

export type CreateYardProfileInput = typeof CreateYardProfileInput.Type;

export const CreateYardInviteInput = Schema.Struct({
  yardId: Schema.NonEmptyString,
  role: YardOsRole,
  email: Schema.NullOr(Schema.String),
  expiresInHours: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 168 })),
});

export type CreateYardInviteInput = typeof CreateYardInviteInput.Type;

export const CreateYardInviteResponse = Schema.Struct({
  invite: YardOsInviteSummary,
  token: Schema.String,
  invitePath: Schema.String,
});

export type CreateYardInviteResponse = typeof CreateYardInviteResponse.Type;

export const RevokeYardMemberInput = Schema.Struct({
  yardId: Schema.NonEmptyString,
  memberId: Schema.NonEmptyString,
});

export type RevokeYardMemberInput = typeof RevokeYardMemberInput.Type;

export const RevokeYardInviteInput = Schema.Struct({
  yardId: Schema.NonEmptyString,
  inviteId: Schema.NonEmptyString,
});

export type RevokeYardInviteInput = typeof RevokeYardInviteInput.Type;

export const PublishVehicleInput = Schema.Struct({
  yardId: Schema.NonEmptyString,
  vin: Schema.NonEmptyString,
  year: Schema.Int.check(Schema.isBetween({ minimum: 1886, maximum: 2100 })),
  make: Schema.NonEmptyString,
  model: Schema.NonEmptyString,
  trim: Schema.NullOr(Schema.String),
  engine: Schema.NullOr(Schema.String),
  transmission: Schema.NullOr(Schema.String),
  driveType: Schema.NullOr(Schema.String),
  bodyClass: Schema.NullOr(Schema.String),
  color: Schema.NullOr(Schema.String),
  stockNumber: Schema.NullOr(Schema.String),
  section: Schema.NullOr(Schema.String),
  row: Schema.NonEmptyString,
  space: Schema.NullOr(Schema.String),
  conditionNotes: Schema.NullOr(Schema.String),
  decodeSource: YardOsPersistedDecodeSource,
  clientIdempotencyKey: Schema.NonEmptyString,
  photos: Schema.Array(YardOsPhotoInput).check(Schema.isMaxLength(4)),
});

export type PublishVehicleInput = typeof PublishVehicleInput.Type;

export const MoveVehicleRowInput = Schema.Struct({
  yardId: Schema.NonEmptyString,
  vehicleId: Schema.NonEmptyString,
  section: Schema.NullOr(Schema.String),
  row: Schema.NonEmptyString,
  space: Schema.NullOr(Schema.String),
});

export type MoveVehicleRowInput = typeof MoveVehicleRowInput.Type;

export const CrushVehicleInput = Schema.Struct({
  yardId: Schema.NonEmptyString,
  vehicleId: Schema.NonEmptyString,
  reason: Schema.Literals(["crushed", "removed"]),
});

export type CrushVehicleInput = typeof CrushVehicleInput.Type;

export const RestoreVehicleInput = Schema.Struct({
  yardId: Schema.NonEmptyString,
  vehicleId: Schema.NonEmptyString,
});

export type RestoreVehicleInput = typeof RestoreVehicleInput.Type;

export const UploadedPhotoResponse = Schema.Struct({
  sha256: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u)),
  contentType: YardOsPhotoContentType,
  bytes: Schema.Int,
  url: Schema.String,
});

export type UploadedPhotoResponse = typeof UploadedPhotoResponse.Type;
