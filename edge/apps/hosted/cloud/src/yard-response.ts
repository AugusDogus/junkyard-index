import { Vehicle } from "@junkyard-index/inventory";
import { YardDetailRoute } from "@junkyard-index/inventory/yard-detail-route";
import { YardPage } from "@junkyard-index/inventory/yard-page";
import { renderYardView } from "@junkyard-index/marketing/yard-view";
import { Clock, Effect, Schema } from "effect";
import { HttpServerResponse } from "effect/http";
import { SqlClient } from "effect/sql";
import { AcceptedKilleenPublication } from "./infrastructure/killeen-document.ts";
import { acceptedKilleenPublication, killeenPublicationProof } from "./yard/killeen-publication.ts";
import { StoredYardContext, YardTaxon } from "./yard/stored-context.ts";

const Lookup = Schema.Tuple([
  Schema.Struct({
    context: Schema.NullOr(StoredYardContext),
    taxonomy: Schema.Array(YardTaxon),
    rows: Schema.Array(Vehicle),
    publication: Schema.NullOr(AcceptedKilleenPublication),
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

  const [{ context, taxonomy, rows, publication }] = yield* Schema.decodeUnknownEffect(Lookup)(
    yield* sql`SELECT p.taxonomy,c.context,${publicationSql} AS publication,
      coalesce((SELECT jsonb_agg(to_jsonb(v)) FROM inventory.vehicle v
        WHERE v.source=c.source AND v.location_code=c.code AND v.missing_since_at IS NULL),'[]'::jsonb) AS rows
      FROM inventory.current_yard_taxonomy p LEFT JOIN inventory.current_yard_context c ON c.path=${route.yard}`,
  );

  if (!context) return HttpServerResponse.empty({ status: 404 });

  if (!context.yard.dormant && rows.length !== context.yard.count)
    return HttpServerResponse.empty({ status: 503 });
  const resolved = YardDetailRoute.resolve(route, taxonomy);

  if (!resolved) return HttpServerResponse.empty({ status: 404 });

  const redirecting = path !== resolved.canonical;

  if (redirecting && mode !== "redirect-metadata")
    return HttpServerResponse.empty({ status: 308, headers: { location: resolved.canonical } });

  const now = yield* Clock.currentTimeMillis;
  const model = YardPage.document(context, route, taxonomy, rows, now, "https://junkyardindex.com");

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

  const html = yield* Effect.try(() => renderYardView(model));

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
