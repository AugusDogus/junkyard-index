import { createHmac, timingSafeEqual } from "node:crypto";
import type { PersonalInviteSegment } from "@junkyard-index/hosted-cloud-web/personal-invite";
import { Effect, Redacted, Schema } from "effect";
import { SqlClient } from "effect/sql";

const PERSONAL_INVITE_SCOPE = "junkyard-index:personal-invite:v1";
const TOKEN_PATTERN = /^([1-4])\.([A-Za-z0-9_-]{8,64})\.([0-9a-f]{24})$/u;
const SLUG_PATTERN = /^([a-z0-9]+(?:-[a-z0-9]+)*)-([1-4])([0-9a-f]{7})$/u;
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

function slugPart(raw: string, maxLen: number): string {
  return raw
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, "-")
    .replace(/^-+|-+$/gu, "")
    .slice(0, maxLen)
    .replace(/-+$/gu, "");
}

function hmacPrefixHex(
  segment: PersonalInviteSegment,
  userId: string,
  secret: Redacted.Redacted<string>,
  hexChars: number,
): string {
  return createHmac("sha256", deriveKey(secret))
    .update(`${String(segment)}:${userId}`)
    .digest("hex")
    .slice(0, hexChars);
}

export function signPersonalInviteSlug(
  input: {
    readonly segment: PersonalInviteSegment;
    readonly userId: string;
    readonly firstName?: string | null | undefined;
    readonly vehicleLabel?: string | null | undefined;
    readonly zip?: string | null | undefined;
  },
  secret: Redacted.Redacted<string>,
): string {
  const parts: string[] = [];
  const nameSlug = input.firstName ? slugPart(input.firstName, 16) : "";
  parts.push(nameSlug || "you");

  if (input.segment === 1 && input.vehicleLabel) {
    const carSlug = slugPart(input.vehicleLabel, 24);

    if (carSlug) parts.push(carSlug);
  } else if (input.zip) {
    const zipSlug = slugPart(input.zip, 5);

    if (zipSlug) parts.push(zipSlug);
  }

  const sig7 = hmacPrefixHex(input.segment, input.userId, secret, 7);

  return `${parts.join("-")}-${String(input.segment)}${sig7}`;
}

export function parsePersonalInviteSlug(token: string): {
  readonly namePrefix: string | null;
  readonly segment: PersonalInviteSegment;
  readonly sig7: string;
} | null {
  const match = SLUG_PATTERN.exec(token.trim().toLowerCase());

  if (!match) return null;
  const rawSeg = Number(match[2]);

  if (rawSeg !== 1 && rawSeg !== 2 && rawSeg !== 3 && rawSeg !== 4) return null;
  const slugBody = match[1];
  const sig7 = match[3];

  if (!slugBody || !sig7) return null;
  const firstSegment = slugBody.split("-")[0] ?? "";

  const namePrefix =
    firstSegment && firstSegment !== "you" && /^[a-z]{2,15}$/u.test(firstSegment)
      ? firstSegment
      : null;

  return { namePrefix, segment: rawSeg, sig7 };
}

export function signPersonalInviteToken(
  segment: PersonalInviteSegment,
  userId: string,
  secret: Redacted.Redacted<string>,
): string {
  const sig = hmacPrefixHex(segment, userId, secret, 24);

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

  const expectedHex = hmacPrefixHex(rawSeg, userId, secret, 24);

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

const CandidateIdRow = Schema.Struct({
  id: Schema.String,
});

function findMatchingUserId(
  rows: readonly { readonly id: string }[],
  segment: PersonalInviteSegment,
  sig7: string,
  secret: Redacted.Redacted<string>,
): string | null {
  const target = Buffer.from(sig7, "utf8");

  for (const row of rows) {
    const expected = Buffer.from(hmacPrefixHex(segment, row.id, secret, 7), "utf8");

    if (expected.length === target.length && timingSafeEqual(expected, target)) {
      return row.id;
    }
  }

  return null;
}

const resolveInviteToken = Effect.fnUntraced(function* (
  token: string,
  secret: Redacted.Redacted<string>,
): Effect.fn.Return<
  { readonly segment: PersonalInviteSegment; readonly userId: string } | null,
  Schema.SchemaError | import("effect/sql/SqlError").SqlError,
  SqlClient.SqlClient
> {
  const legacy = verifyPersonalInviteToken(token, secret);

  if (legacy) return legacy;

  const slug = parsePersonalInviteSlug(token);

  if (!slug) return null;

  const sql = yield* SqlClient.SqlClient;

  if (slug.namePrefix) {
    const narrowed = yield* sql`
      SELECT id
      FROM auth."user"
      WHERE lower(trim(COALESCE(name, ''))) LIKE ${slug.namePrefix + "%"}
        AND lower(COALESCE(email, '')) NOT LIKE 'qa-%@junkyardindex.com'
    `.pipe(Effect.flatMap(Schema.decodeUnknownEffect(Schema.Array(CandidateIdRow))));

    const matched = findMatchingUserId(narrowed, slug.segment, slug.sig7, secret);

    if (matched) return { segment: slug.segment, userId: matched };
  }

  const allUsers = yield* sql`
    SELECT id
    FROM auth."user"
    WHERE lower(COALESCE(email, '')) NOT LIKE 'qa-%@junkyardindex.com'
  `.pipe(Effect.flatMap(Schema.decodeUnknownEffect(Schema.Array(CandidateIdRow))));

  const matched = findMatchingUserId(allUsers, slug.segment, slug.sig7, secret);

  return matched ? { segment: slug.segment, userId: matched } : null;
});

export const readPersonalInviteProfile = Effect.fnUntraced(function* (
  token: string,
  secret: Redacted.Redacted<string>,
): Effect.fn.Return<
  PersonalInviteProfile,
  Schema.SchemaError | import("effect/sql/SqlError").SqlError,
  SqlClient.SqlClient
> {
  const verified = yield* resolveInviteToken(token, secret);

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
                AND sc.customer_id NOT LIKE 'cus_qa_internal_%'
                AND coalesce(sc.subscription->>'qa', 'false') <> 'true'
                AND (sc.overview LIKE 'active-%' OR sc.overview LIKE 'trialing-%')
            )
          ) AS is_paid
        FROM auth."user" u
        WHERE u.id = ${verified.userId}
          AND lower(COALESCE(u.email, '')) NOT LIKE 'qa-%@junkyardindex.com'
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
