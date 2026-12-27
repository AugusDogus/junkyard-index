import { z } from "zod";
import { inventoryVin } from "./inventory-vin";
import { PULLSAVEWA_MAX_RECORDS } from "./pullsavewa-parser";
import type { PullsavewaCanonicalVehicle } from "./pullsavewa-transform";
import { SourceValidationPolicy } from "./source-validation";

export const PULLSAVEWA_PHOTO_PREFIX =
  "https://newautopart.net/includes/pullandsave/";
export const PULLSAVEWA_PHOTO_KEY_PATTERN =
  /^(?:mead|spokane)_photos\/[1-9]\d{0,11}_01\.jpg$/;
export const PULLSAVEWA_PHOTO_MISS_BACKOFF_DAYS = [1, 2, 4, 7, 30] as const;
const DAY_MS = 24 * 60 * 60 * 1000;

export function pullsavewaPhotoKey(url: string): string | null {
  if (!url.startsWith(PULLSAVEWA_PHOTO_PREFIX)) return null;
  const key = url.slice(PULLSAVEWA_PHOTO_PREFIX.length);
  return PULLSAVEWA_PHOTO_KEY_PATTERN.test(key) ? key : null;
}

export function nextPullsavewaPhotoRetryAt(
  misses: number,
  nowMs: number,
): number {
  const index = Math.min(
    Math.max(0, misses - 1),
    PULLSAVEWA_PHOTO_MISS_BACKOFF_DAYS.length - 1,
  );
  const days = PULLSAVEWA_PHOTO_MISS_BACKOFF_DAYS[index] ?? 30;
  return Math.trunc(nowMs) + days * DAY_MS;
}

export const PullsavewaPhotoCacheEntrySchema = z.union([
  z.literal("ok"),
  z
    .object({
      misses: z.number().int().min(1).max(1000),
      retryAfter: z.number().int().nonnegative(),
    })
    .strict(),
]);
export type PullsavewaPhotoCacheEntry = z.infer<
  typeof PullsavewaPhotoCacheEntrySchema
>;
export const PullsavewaPhotoCacheSchema = z.record(
  z.string().regex(PULLSAVEWA_PHOTO_KEY_PATTERN),
  PullsavewaPhotoCacheEntrySchema,
);
export type PullsavewaPhotoCache = z.infer<typeof PullsavewaPhotoCacheSchema>;

const photoKey = z.string().regex(PULLSAVEWA_PHOTO_KEY_PATTERN);
const PullsavewaPendingVehicleSchema = z
  .object({
    source: z.literal("pullsavewa"),
    vin: z.string().min(5).max(17),
    year: z.number().int().min(1886).max(2100),
    make: z.string().min(1),
    model: z.string().min(1),
    color: z.string().nullable(),
    stockNumber: z.string().nullable(),
    imageUrl: z.string().nullable(),
    availableDate: z.string().nullable(),
    locationCode: z
      .string()
      .refine((code): boolean => code === "mead" || code === "spokane"),
    locationName: z.string().min(1),
    locationCity: z.string().min(1),
    state: z.string().refine((value): boolean => value === "Washington"),
    stateAbbr: z.string().refine((value): boolean => value === "WA"),
    lat: z.number().finite(),
    lng: z.number().finite(),
    row: z.string().nullable(),
    section: z.string().nullable(),
    space: z.string().nullable(),
    detailsUrl: z.string().nullable(),
    partsUrl: z.string().nullable(),
    pricesUrl: z.string().nullable(),
    engine: z.string().nullable(),
    trim: z.string().nullable(),
    transmission: z.string().nullable(),
  })
  .strict() satisfies z.ZodType<PullsavewaCanonicalVehicle>;

const count = z.number().int().min(0).max(PULLSAVEWA_MAX_RECORDS);
export const PullsavewaCursorSchema = z
  .discriminatedUnion("phase", [
    z
      .object({ source: z.literal("pullsavewa"), phase: z.literal("start") })
      .strict(),
    z
      .object({
        source: z.literal("pullsavewa"),
        phase: z.literal("checking"),
        yardIndex: z.union([z.literal(0), z.literal(1)]),
        processed: count,
        emitted: count,
        rejected: count,
        vins: z
          .array(z.string().min(5).max(17))
          .min(1)
          .max(PULLSAVEWA_MAX_RECORDS * 2),
        pendingVehicles: z
          .array(PullsavewaPendingVehicleSchema)
          .min(1)
          .max(PULLSAVEWA_MAX_RECORDS),
        photoCache: PullsavewaPhotoCacheSchema,
        activePhotoKeys: z.array(photoKey).max(PULLSAVEWA_MAX_RECORDS * 2),
      })
      .strict(),
    z
      .object({
        source: z.literal("pullsavewa"),
        phase: z.literal("yards"),
        nextYard: z.literal(1),
        processed: count,
        emitted: count,
        rejected: count,
        vins: z
          .array(z.string().min(5).max(17))
          .min(1)
          .max(PULLSAVEWA_MAX_RECORDS),
        photoCache: PullsavewaPhotoCacheSchema.optional(),
        activePhotoKeys: z
          .array(photoKey)
          .max(PULLSAVEWA_MAX_RECORDS * 2)
          .optional(),
      })
      .strict(),
    z
      .object({
        source: z.literal("pullsavewa"),
        phase: z.literal("complete"),
        photoCache: PullsavewaPhotoCacheSchema.optional(),
      })
      .strict(),
  ])
  .superRefine((cursor, context) => {
    if (cursor.phase === "yards") {
      if (
        cursor.emitted < 1 ||
        cursor.processed !== cursor.emitted + cursor.rejected ||
        cursor.rejected / cursor.processed >
          SourceValidationPolicy.maximumRejectionRatio ||
        cursor.vins.length < cursor.emitted ||
        cursor.vins.length > cursor.processed ||
        new Set(cursor.vins).size !== cursor.vins.length ||
        cursor.vins.some(
          (vin) =>
            inventoryVin(vin, vin.length === 17 ? "1981" : "1980") !== vin,
        )
      )
        context.addIssue({
          code: z.ZodIssueCode.custom,
          message:
            "Pull & Save checkpoint identities or per-yard accounting are inconsistent; retain the last validated checkpoint",
        });
    } else if (cursor.phase === "checking") {
      if (
        cursor.emitted < 1 ||
        cursor.processed !== cursor.emitted + cursor.rejected ||
        cursor.rejected / cursor.processed >
          SourceValidationPolicy.maximumRejectionRatio ||
        cursor.pendingVehicles.length > cursor.emitted ||
        cursor.vins.length < cursor.emitted ||
        new Set(cursor.vins).size !== cursor.vins.length ||
        cursor.vins.some(
          (vin) =>
            inventoryVin(vin, vin.length === 17 ? "1981" : "1980") !== vin,
        )
      )
        context.addIssue({
          code: z.ZodIssueCode.custom,
          message:
            "Pull & Save photo-checking checkpoint is inconsistent; retain the last validated checkpoint",
        });
    }
  });
export type PullsavewaCursor = z.infer<typeof PullsavewaCursorSchema>;
export const PullsavewaCursor = {
  initial: { source: "pullsavewa", phase: "start" },
} as const satisfies { initial: PullsavewaCursor };
