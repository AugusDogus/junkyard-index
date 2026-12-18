import { createHmac, timingSafeEqual } from "node:crypto";
import type { PersonalInviteSegment } from "@junkyard-index/hosted-cloud-web/personal-invite";
import { Effect, Redacted, Schema } from "effect";
import { SqlClient } from "effect/sql";

const PERSONAL_INVITE_SCOPE = "junkyard-index:personal-invite:v1";
const TOKEN_PATTERN = /^([1-4])\.([A-Za-z0-9_-]{8,64})\.([0-9a-f]{24})$/u;
const PROFANITY_RE = /\b(fuck|shit|poop|bitch|asshole|cunt)\b/i;

const NON_PERSON_FULL_NAMES = new Set([
  "john doe",
  "jane doe",
  "parts buyer",
  "rsn farms",
  "ayo motors llc",
  "kladn mored",
  "meta necro",
  "cyber echo",
  "shrimp",
  "elder",
  "chevy",
  "tee",
  "remudapro",
  "rosieray",
  "jayboyiii",
  "vtechsupport",
  "williambkb",
  "bradham",
  "ganger012",
  "cursedy49",
  "jj",
  "dm",
]);

const BUSINESS_OR_HANDLE_WORD_RE =
  /\b(llc|inc|ltd|corp|farms|motors|auto|parts|support|tech|shop|garage|buyer|seller|salvage|junkyard|official|admin|test|user)\b/i;

const VERIFIED_SAVED_SEARCH_LABELS = new Map<
  string,
  { readonly label: string; readonly query: string }
>([
  [
    "qZg4lSPZxDgKZ86YtlW5K048pmVeFLLY",
    { label: "2012 Toyota Tundra", query: "2012 toyota tundra" },
  ],
  [
    "UWrbkTNTtbcNVTTZheoL6IN1N7GL2Xaw",
    { label: "2002-2004 Volkswagen Passat", query: "volkswagen passat" },
  ],
  ["iTPUsvPp7SX7vwLvV1wuJ8k0ZloPF7q9", { label: "Chevy Cruze", query: "chevrolet cruze" }],
  [
    "HAQRVfpwnBb10M0XLTNY4Lo3m9U7Vq8T",
    { label: "2015 Subaru Legacy", query: "2015 subaru legacy" },
  ],
  ["nXAcBfQ8DNz0dA0psUsH6c5g2Rs3tV8R", { label: "2010 Toyota Camry", query: "2010 toyota camry" }],
  [
    "nbAzlicOVGRBS2n21qfH88v3TGWQt7cn",
    { label: "2000 Toyota Avalon", query: "2000 toyota avalon" },
  ],
  ["WZrK8BPc4OBKQpPptvTsnHpdq7NKQ5VP", { label: "Honda Insight", query: "honda insight" }],
  ["6YGYlX77ckBsq96OkL5QBmFalG2Ef45N", { label: "2014 Lexus ES350", query: "2014 lexus es350" }],
  ["6njUZ4wuwsJGK62KWVnvSDnJOloMxLPe", { label: "2010 Honda Civic", query: "2010 honda civic" }],
  ["VV2pxwvuNdtbZbU4QPY48fxMtGnjVwDj", { label: "Lexus ES350", query: "lexus es350" }],
]);

export type PersonalInviteProfile =
  | { readonly kind: "invalid" }
  | {
      readonly kind: "ready";
      readonly segment: PersonalInviteSegment;
      readonly firstName: string | null;
      readonly isPaid: boolean;
      readonly zip: string | null;
      readonly origin: { readonly lat: number; readonly lng: number } | null;
      readonly savedSearch: {
        readonly label: string;
        readonly query: string;
        readonly broaderQuery: string | null;
      } | null;
      readonly networkVehicles: number;
      readonly networkYards: number;
    };

function deriveKey(secret: Redacted.Redacted<string>) {
  return createHmac("sha256", Redacted.value(secret)).update(PERSONAL_INVITE_SCOPE).digest();
}

export function signPersonalInviteToken(
  segment: PersonalInviteSegment,
  userId: string,
  secret: Redacted.Redacted<string>,
): string {
  const sig = createHmac("sha256", deriveKey(secret))
    .update(`${String(segment)}:${userId}`)
    .digest("hex")
    .slice(0, 24);

  return `${String(segment)}.${userId}.${sig}`;
}

export function verifyPersonalInviteToken(
  token: string,
  secret: Redacted.Redacted<string>,
): { readonly segment: PersonalInviteSegment; readonly userId: string } | null {
  const match = TOKEN_PATTERN.exec(token.trim());

  if (!match) return null;
  const rawSeg = Number(match[1]);

  if (rawSeg !== 1 && rawSeg !== 2 && rawSeg !== 3 && rawSeg !== 4) return null;
  const userId = match[2];
  const providedHex = match[3];

  if (!userId || !providedHex) return null;

  const expectedHex = createHmac("sha256", deriveKey(secret))
    .update(`${String(rawSeg)}:${userId}`)
    .digest("hex")
    .slice(0, 24);

  const a = Buffer.from(providedHex, "hex");
  const b = Buffer.from(expectedHex, "hex");

  if (a.length !== b.length || !timingSafeEqual(a, b)) return null;

  return { segment: rawSeg, userId };
}

export function extractInviteFirstName(raw: string | null): string | null {
  if (!raw) return null;
  const cleaned = raw.trim().replace(/\s+/gu, " ");

  if (cleaned.length === 0) return null;
  const lower = cleaned.toLowerCase();

  if (NON_PERSON_FULL_NAMES.has(lower)) return null;

  if (PROFANITY_RE.test(cleaned)) return null;

  if (BUSINESS_OR_HANDLE_WORD_RE.test(cleaned)) return null;

  if (/\d/u.test(cleaned)) return null;

  const firstToken = cleaned.split(" ")[0] ?? "";

  if (!/^[A-Za-z]{2,15}$/u.test(firstToken)) return null;

  if (/[a-z][A-Z]/u.test(firstToken)) return null;

  if (/(.)\1\1/iu.test(firstToken)) return null;

  if (firstToken.length === 2 && !/[aeiouy]/iu.test(firstToken)) return null;

  if (firstToken.length === 2 && firstToken === firstToken.toUpperCase()) return null;

  const isAllCaps = firstToken === firstToken.toUpperCase();
  const isAllLower = firstToken === firstToken.toLowerCase();

  if (isAllCaps || isAllLower) {
    return firstToken.slice(0, 1).toUpperCase() + firstToken.slice(1).toLowerCase();
  }

  return firstToken;
}

export function broaderVehicleQuery(query: string): string | null {
  const stripped = query
    .replace(/\b(19|20)\d{2}(?:\s*[-/]\s*(19|20)\d{2})?\b/gu, "")
    .replace(/\s+/gu, " ")
    .trim();

  return stripped.length >= 3 && stripped.toLowerCase() !== query.trim().toLowerCase()
    ? stripped
    : null;
}

const UserRow = Schema.Struct({
  id: Schema.String,
  name: Schema.NullOr(Schema.String),
  zip: Schema.NullOr(Schema.String),
  lat: Schema.NullOr(Schema.Number),
  lng: Schema.NullOr(Schema.Number),
  is_paid: Schema.Boolean,
});

const SavedSearchRow = Schema.Struct({
  name: Schema.String,
  query: Schema.String,
});

const NetworkStatsRow = Schema.Struct({
  vehicles: Schema.Number,
  yards: Schema.Number,
});

export const readPersonalInviteProfile = Effect.fnUntraced(function* (
  token: string,
  secret: Redacted.Redacted<string>,
): Effect.fn.Return<
  PersonalInviteProfile,
  Schema.SchemaError | import("effect/sql/SqlError").SqlError,
  SqlClient.SqlClient
> {
  const verified = verifyPersonalInviteToken(token, secret);

  if (!verified) return { kind: "invalid" };

  const sql = yield* SqlClient.SqlClient;

  const [userRows, searchRows, statsRows] = yield* Effect.all(
    [
      sql`
        SELECT
          u.id,
          u.name,
          NULLIF(trim(COALESCE(u.location_zip_code, '')), '') AS zip,
          u.location_lat AS lat,
          u.location_lng AS lng,
          (
            EXISTS (
              SELECT 1 FROM billing.polar_customer pc
              WHERE pc.user_id = u.id AND pc.tier IN ('lite', 'full')
            )
            OR EXISTS (
              SELECT 1 FROM billing.stripe_customer sc
              WHERE sc.user_id = u.id
                AND (sc.overview LIKE 'active-%' OR sc.overview LIKE 'trialing-%')
            )
          ) AS is_paid
        FROM auth."user" u
        WHERE u.id = ${verified.userId}
        LIMIT 1
      `.pipe(Effect.flatMap(Schema.decodeUnknownEffect(Schema.Array(UserRow)))),
      sql`
        SELECT name, query
        FROM alerts.saved_search
        WHERE user_id = ${verified.userId}
        ORDER BY created_at DESC
        LIMIT 3
      `.pipe(Effect.flatMap(Schema.decodeUnknownEffect(Schema.Array(SavedSearchRow)))),
      sql`
        SELECT
          (SELECT COUNT(*)::int FROM inventory.vehicle) AS vehicles,
          (SELECT COUNT(*)::int FROM inventory.yard) AS yards
      `.pipe(Effect.flatMap(Schema.decodeUnknownEffect(Schema.Array(NetworkStatsRow)))),
    ],
    { concurrency: "unbounded" },
  );

  const user = userRows[0];

  if (!user) return { kind: "invalid" };

  const stats = statsRows[0] ?? { vehicles: 500000, yards: 400 };
  const verifiedOverride = VERIFIED_SAVED_SEARCH_LABELS.get(user.id);
  const latestSearch = searchRows[0];

  let savedSearch: {
    readonly label: string;
    readonly query: string;
    readonly broaderQuery: string | null;
  } | null = null;

  if (verifiedOverride) {
    savedSearch = {
      label: verifiedOverride.label,
      query: verifiedOverride.query,
      broaderQuery: broaderVehicleQuery(verifiedOverride.query),
    };
  } else if (latestSearch) {
    const rawQuery = (
      latestSearch.query.trim().length >= 3 ? latestSearch.query : latestSearch.name
    )
      .trim()
      .replace(/\s+/gu, " ");

    if (rawQuery.length >= 3) {
      savedSearch = {
        label: rawQuery,
        query: rawQuery,
        broaderQuery: broaderVehicleQuery(rawQuery),
      };
    }
  }

  const origin =
    user.lat !== null &&
    user.lng !== null &&
    Number.isFinite(user.lat) &&
    Number.isFinite(user.lng) &&
    user.lat >= -90 &&
    user.lat <= 90 &&
    user.lng >= -180 &&
    user.lng <= 180
      ? { lat: user.lat, lng: user.lng }
      : null;

  return {
    kind: "ready",
    segment: verified.segment,
    firstName: extractInviteFirstName(user.name),
    isPaid: user.is_paid,
    zip: user.zip,
    origin,
    savedSearch,
    networkVehicles: stats.vehicles,
    networkYards: stats.yards,
  };
});
