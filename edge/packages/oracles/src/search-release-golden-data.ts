import { BuyerAccess } from "@junkyard-index/search";
import { Schema } from "effect";
import { Fingerprint, PinnedFile } from "./search-release-corpus-worker.ts";
import { PublicVin } from "./shadow-observation-page.ts";

const time = Schema.String.check(
  Schema.makeFilter((s) => {
    const t = Date.parse(s);

    return Number.isFinite(t) && new Date(t).toISOString() === s;
  }),
);

const context = {
  roster: Schema.optionalKey(PinnedFile),
  access: Schema.NullOr(
    Schema.Struct({
      ...BuyerAccess.fields,
      visitor: Schema.Literals(["guest", "signed-in"]),
      path: Schema.Literals(["browser-backend", "signed-in-ssr-backend"]),
    }).check(
      Schema.makeFilter(
        (a) => a.visitor === "signed-in" || (a.path === "browser-backend" && a.tier === "free"),
      ),
    ),
  ),
  route: Schema.String.check(Schema.isPattern(/^\/search(?:\?[^#\s]*)?$/u)),
};

// The independently approved legacy file fixes the case denominator. Raw API
// bodies stay private. A shell capture cannot supply an Algolia answer.
export const LegacyGoldens = Schema.Struct({
  kind: Schema.Literal("legacy-app-search-api"),
  origin: Schema.Literal("https://junkyardindex.com"),
  deployment: Schema.String.check(Schema.isPattern(/^dpl_[A-Za-z0-9]+$/u)),
  cases: Schema.NonEmptyArray(
    Schema.Struct({
      ...context,
      capturedAt: time,
      status: Schema.Int.check(Schema.isBetween({ minimum: 100, maximum: 599 })),
      pathname: Schema.Literals(["/1/indexes/vehicles/query", "/1/indexes/*/queries"]),
      requestBody: Schema.String,
      responseBody: Schema.String,
    }),
  ),
});

export const CandidateGoldens = Schema.Struct({
  kind: Schema.Literal("parallel-search-api"),
  legacySha256: Fingerprint,
  cases: Schema.Array(
    Schema.Struct({
      ...context,
      ordinal: Schema.Natural,
      worker: Schema.Struct({
        kind: Schema.Literal("http"),
        transcript: PinnedFile,
        invocation: PinnedFile,
      }),
    }),
  ),
});

const legacyPage = Schema.Struct({
  page: Schema.Natural,
  hitsPerPage: Schema.Natural,
  nbHits: Schema.Natural,
  exhaustive: Schema.optionalKey(Schema.Struct({ nbHits: Schema.Boolean })),
  exhaustiveNbHits: Schema.optionalKey(Schema.Boolean),
  hits: Schema.Array(
    Schema.Struct({
      objectID: PublicVin,
      arrivalDateKnown: Schema.optionalKey(Schema.Literals([0, 1])),
      availableDateTs: Schema.optionalKey(Schema.Int),
    }),
  ),
});

export const singleGolden = Schema.fromJsonString(legacyPage);

export const batchGolden = Schema.fromJsonString(
  Schema.Struct({ results: Schema.Tuple([legacyPage]) }),
);
