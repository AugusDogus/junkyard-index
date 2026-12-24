import { YardListingRow } from "@junkyard-index/inventory/yard-listing";
import { YardDetailRoute } from "@junkyard-index/inventory/yard-detail-route";
import { YardPage } from "@junkyard-index/inventory/yard-page";
import { renderYardView, type LocalYardBounty } from "@junkyard-index/marketing/yard-view";
import { Clock, Effect, Option, Schema, Struct } from "effect";
import { HttpServerResponse } from "effect/http";
import { SqlClient } from "effect/sql";
import { AcceptedKilleenPublication } from "./infrastructure/killeen-document.ts";
import { matchOpenBountiesForYard, readOpenBountyCandidatesOption } from "./bounties/yard-match.ts";
import { acceptedKilleenPublication, killeenPublicationProof } from "./yard/killeen-publication.ts";
import { StoredYardContext, YardTaxon } from "./yard/stored-context.ts";

// The SELECT and decoder share this order. Each vehicle crosses Hyperdrive without repeated keys.
const listingFields = Struct.keys(YardListingRow.fields);

const listingValues = Schema.Array(Schema.Unknown).check(
  Schema.isBetweenLength(listingFields.length, listingFields.length),
);

const Lookup = Schema.Tuple([
  Schema.Struct({
    context: Schema.NullOr(StoredYardContext),
    taxonomy: Schema.Array(YardTaxon),
    rows: Schema.Array(listingValues),
    publication: Schema.NullOr(AcceptedKilleenPublication),
    lastPublishedAt: Schema.NullOr(Schema.Finite),
  }),
]);

export const readYardPage = Effect.fnUntraced(function* (
  path: string,
  route: NonNullable<ReturnType<typeof YardDetailRoute.parse>>,
  mode: "canonical" | "redirect-metadata" | "proof" = "canonical",
) {
  const sql = yield* SqlClient.SqlClient;

  // One MVCC snapshot covers the page, taxonomy and physical-yard index scan.
  // No publication returns no row; a published unknown yard returns a null context.
  const publicationSql = mode === "proof" ? acceptedKilleenPublication(sql) : sql`NULL::jsonb`;

  // Only model routes resolve model slugs. Other routes need the makes for the directory links.
  const taxonomySql =
    route.filter.kind === "model"
      ? sql`p.taxonomy`
      : sql`(SELECT coalesce(jsonb_agg(make || '{"models":[]}'::jsonb ORDER BY pos), '[]'::jsonb)
          FROM jsonb_array_elements(p.taxonomy) WITH ORDINALITY AS makes(make,pos))`;

  const columns = sql.csv(listingFields.map((field) => sql`${sql(field)}`));

  const [{ context, taxonomy, rows: values, publication, lastPublishedAt }] =
    yield* Schema.decodeUnknownEffect(Lookup)(
      yield* sql`SELECT ${taxonomySql} AS taxonomy,c.context,${publicationSql} AS publication,
        (SELECT max(cp.committed_at)::float8 FROM inventory.crawl_publication cp
          WHERE cp.source=c.source AND cp.yard=c.code AND cp.committed_at IS NOT NULL) AS "lastPublishedAt",
        coalesce((SELECT json_agg(json_build_array(${columns})) FROM inventory.vehicle v
          WHERE v.source=c.source AND v.location_code=c.code AND v.missing_since_at IS NULL),'[]'::json) AS rows
        FROM inventory.current_yard_taxonomy p LEFT JOIN inventory.current_yard_context c ON c.path=${route.yard}`,
    );

  if (!context) return HttpServerResponse.empty({ status: 404 });

  const effectiveContext =
    mode !== "proof" &&
    lastPublishedAt !== null &&
    (context.checkUnknown || context.checkedAt === null || lastPublishedAt > context.checkedAt)
      ? {
          ...context,
          checkedAt: Math.max(context.checkedAt ?? 0, lastPublishedAt),
          checkUnknown: false,
          yard: {
            ...context.yard,
            check: {
              at: Math.max(context.yard.check?.at ?? 0, lastPublishedAt),
              lastArrivalAt: context.yard.check?.lastArrivalAt ?? null,
            },
          },
        }
      : context;

  if (!effectiveContext.yard.dormant && values.length !== effectiveContext.yard.count)
    return HttpServerResponse.empty({ status: 503 });
  const resolved = YardDetailRoute.resolve(route, taxonomy);

  if (!resolved) return HttpServerResponse.empty({ status: 404 });

  const redirecting = path !== resolved.canonical;

  if (redirecting && mode !== "redirect-metadata")
    return HttpServerResponse.empty({ status: 308, headers: { location: resolved.canonical } });

  const rows = yield* Schema.decodeUnknownEffect(Schema.Array(YardListingRow))(
    values.map((row) =>
      Object.fromEntries(listingFields.map((field, index) => [field, row[index]])),
    ),
  );

  const now = yield* Clock.currentTimeMillis;

  const model = YardPage.document(
    effectiveContext,
    route,
    taxonomy,
    rows,
    now,
    "https://junkyardindex.com",
  );

  if (redirecting) {
    // A known alias still redirects when its canonical page has no inventory.
    // The incumbent uses the site-wide head for that redirect.
    const metadata = model
      ? {
          title: model.title,
          description: model.description,
          canonical: model.canonical,
          noIndexFollow: model.noIndexFollow,
        }
      : null;

    return yield* HttpServerResponse.json(metadata, {
      status: 308,
      headers: { location: resolved.canonical, "cache-control": "private, no-store" },
    });
  }

  if (!model) return HttpServerResponse.empty({ status: 404 });
  const proof = publication ? killeenPublicationProof(model, rows, publication, now) : null;

  if (mode === "proof" && proof === null) return HttpServerResponse.empty({ status: 503 });

  let localBounties: readonly LocalYardBounty[] = [];
  let bountiesVerified = false;

  if (mode !== "proof" && !effectiveContext.yard.dormant) {
    const candidates = yield* readOpenBountyCandidatesOption;

    if (Option.isSome(candidates)) {
      bountiesVerified = true;
      localBounties = matchOpenBountiesForYard(
        { lat: effectiveContext.yard.lat, lng: effectiveContext.yard.lng },
        rows,
        candidates.value,
      );
    }
  }

  const html = yield* Effect.try(() => renderYardView(model, localBounties, { bountiesVerified }));

  const document = {
    title: model.title,
    description: model.description,
    canonical: model.canonical,
    noIndexFollow: model.noIndexFollow,
    html,
  };

  return yield* HttpServerResponse.json(proof ? { ...document, proof } : document, {
    headers: { "cache-control": "private, no-store" },
  });
});
