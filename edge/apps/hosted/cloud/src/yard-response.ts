import { YardListingRow } from "@junkyard-index/inventory/yard-listing";
import { YardDetailRoute } from "@junkyard-index/inventory/yard-detail-route";
import { DAY_MS, DORMANT_YARD_PAGE_DAYS } from "@junkyard-index/inventory/yard-freshness";
import { YardPage } from "@junkyard-index/inventory/yard-page";
import { YardPathRedirect } from "@junkyard-index/inventory/yard-path-redirect";
import { renderYardView, type LocalYardBounty } from "@junkyard-index/marketing/yard-view";
import { Clock, Effect, Option, Schema, Struct } from "effect";
import { HttpServerResponse } from "effect/http";
import { SqlClient } from "effect/sql";
import { AcceptedKilleenPublication } from "./infrastructure/killeen-document.ts";
import { matchOpenBountiesForYard, readOpenBountyCandidatesOption } from "./bounties/yard-match.ts";
import { readSearchVisibility } from "./search-visibility.ts";
import { acceptedKilleenPublication, killeenPublicationProof } from "./yard/killeen-publication.ts";
import { readBodyTypes } from "./stand-ins.ts";
import { reportFailure } from "./telemetry/sentry.ts";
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
    yardUpdatedAt: Schema.NullOr(Schema.Finite),
  }),
]);

const PathRow = Schema.Array(Schema.Struct({ path: Schema.String }));

const resolveRenamedYardPath = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  oldYardPath: string,
) {
  const [{ hasRedirectTable }] = yield* Schema.decodeUnknownEffect(
    Schema.Tuple([Schema.Struct({ hasRedirectTable: Schema.Boolean })]),
  )(
    yield* sql`SELECT to_regclass('inventory.yard_path_redirect') IS NOT NULL AS "hasRedirectTable"`,
  );

  if (hasRedirectTable) {
    const [recorded] = yield* Schema.decodeUnknownEffect(PathRow)(
      yield* sql`SELECT c.path FROM inventory.yard_path_redirect r
        JOIN inventory.current_yard_context c USING (source, code)
        WHERE r.old_path = ${oldYardPath} AND c.path <> ${oldYardPath}
        LIMIT 1`,
    );

    if (recorded) return recorded.path;
  }

  const [fromLegacy] = yield* Schema.decodeUnknownEffect(PathRow)(
    yield* sql`SELECT c.path FROM inventory.yard_page_context o
      JOIN inventory.current_yard_context c USING (source, code)
      WHERE o.path = ${oldYardPath} AND c.path <> ${oldYardPath}
      LIMIT 1`,
  );

  if (fromLegacy) return fromLegacy.path;

  const historicalTarget = YardPathRedirect.target(oldYardPath);

  if (!historicalTarget) return null;

  const [live] = yield* Schema.decodeUnknownEffect(PathRow)(
    yield* sql`SELECT path FROM inventory.current_yard_context
      WHERE path = ${historicalTarget} LIMIT 1`,
  );

  return live ? live.path : null;
});

const loadYardSnapshot = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  route: NonNullable<ReturnType<typeof YardDetailRoute.parse>>,
  mode: "canonical" | "redirect-metadata" | "proof",
) {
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

  const [row] = yield* Schema.decodeUnknownEffect(Lookup)(
    yield* sql`SELECT ${taxonomySql} AS taxonomy,c.context,${publicationSql} AS publication,
      (SELECT max(cp.committed_at)::float8 FROM inventory.crawl_publication cp
        WHERE cp.source=c.source AND cp.yard=c.code AND cp.committed_at IS NOT NULL) AS "lastPublishedAt",
      (SELECT NULLIF(y.updated_at, 0)::float8 FROM inventory.yard y
        WHERE y.source=c.source AND y.code=c.code) AS "yardUpdatedAt",
      coalesce((SELECT json_agg(json_build_array(${columns})) FROM inventory.vehicle v
        WHERE v.source=c.source AND v.location_code=c.code AND v.missing_since_at IS NULL),'[]'::json) AS rows
      FROM inventory.current_yard_taxonomy p LEFT JOIN inventory.current_yard_context c ON c.path=${route.yard}`,
  );

  return row;
});

export const readYardPage = Effect.fnUntraced(function* (
  path: string,
  route: NonNullable<ReturnType<typeof YardDetailRoute.parse>>,
  mode: "canonical" | "redirect-metadata" | "proof" = "canonical",
) {
  const sql = yield* SqlClient.SqlClient;

  let activeRoute = route;
  let snapshot = yield* loadYardSnapshot(sql, activeRoute, mode);

  if (!snapshot.context) {
    if (mode === "proof") return HttpServerResponse.empty({ status: 404 });

    const targetYard = yield* resolveRenamedYardPath(sql, route.yard);

    if (!targetYard) return HttpServerResponse.empty({ status: 404 });

    activeRoute = YardPathRedirect.rewrite(route, targetYard);

    if (mode !== "redirect-metadata") {
      const redirected = YardDetailRoute.resolve(activeRoute, snapshot.taxonomy);

      if (!redirected) return HttpServerResponse.empty({ status: 404 });

      return HttpServerResponse.empty({
        status: 308,
        headers: { location: redirected.canonical },
      });
    }

    snapshot = yield* loadYardSnapshot(sql, activeRoute, mode);

    if (!snapshot.context) return HttpServerResponse.empty({ status: 404 });
  }

  const { context, taxonomy, rows: values, publication, lastPublishedAt, yardUpdatedAt } = snapshot;

  const now = yield* Clock.currentTimeMillis;

  const latestConfirmedAt =
    lastPublishedAt !== null || yardUpdatedAt !== null
      ? Math.max(lastPublishedAt ?? 0, yardUpdatedAt ?? 0)
      : null;

  let effectiveContext =
    mode !== "proof" &&
    latestConfirmedAt !== null &&
    latestConfirmedAt > 0 &&
    (context.checkUnknown || context.checkedAt === null || latestConfirmedAt > context.checkedAt)
      ? {
          ...context,
          checkedAt: Math.max(context.checkedAt ?? 0, latestConfirmedAt),
          checkUnknown: false,
          yard: {
            ...context.yard,
            check: {
              at: Math.max(context.yard.check?.at ?? 0, latestConfirmedAt),
              lastArrivalAt: context.yard.check?.lastArrivalAt ?? null,
            },
          },
        }
      : context;

  if (mode !== "proof") {
    const visibility = yield* readSearchVisibility(now).pipe(Effect.option);

    if (Option.isSome(visibility)) {
      const hidden = visibility.value.isYardHidden(
        effectiveContext.yard.source,
        effectiveContext.yard.code,
      );

      if (hidden) {
        const sinceAt =
          effectiveContext.checkedAt ??
          effectiveContext.yard.check?.at ??
          effectiveContext.yard.publishedAt;

        if (sinceAt === null || now - sinceAt > DORMANT_YARD_PAGE_DAYS * DAY_MS) {
          return HttpServerResponse.empty({ status: 404 });
        }

        effectiveContext = {
          ...effectiveContext,
          yard: {
            ...effectiveContext.yard,
            count: 0,
            dormant: { kind: "unconfirmed", since: new Date(sinceAt).toISOString() },
          },
        };
      } else if (effectiveContext.yard.dormant?.kind === "unconfirmed" && values.length > 0) {
        effectiveContext = {
          ...effectiveContext,
          yard: {
            ...effectiveContext.yard,
            count: values.length,
            dormant: null,
          },
        };
      }
    }
  }

  if (!effectiveContext.yard.dormant && values.length !== effectiveContext.yard.count)
    return HttpServerResponse.empty({ status: 503 });
  const resolved = YardDetailRoute.resolve(activeRoute, taxonomy);

  if (!resolved) return HttpServerResponse.empty({ status: 404 });

  const redirecting = path !== resolved.canonical;

  if (redirecting && mode !== "redirect-metadata")
    return HttpServerResponse.empty({ status: 308, headers: { location: resolved.canonical } });

  const rows = yield* Schema.decodeUnknownEffect(Schema.Array(YardListingRow))(
    values.map((row) =>
      Object.fromEntries(listingFields.map((field, index) => [field, row[index]])),
    ),
  );

  const model = YardPage.document(
    effectiveContext,
    activeRoute,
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

  if (mode !== "proof" && !effectiveContext.yard.dormant) {
    const candidates = yield* readOpenBountyCandidatesOption;

    if (Option.isSome(candidates)) {
      localBounties = matchOpenBountiesForYard(
        { lat: effectiveContext.yard.lat, lng: effectiveContext.yard.lng },
        rows,
        candidates.value,
      );
    }
  }

  // A failed read costs the drawings, never the yard page.
  const bodyTypes = yield* readBodyTypes(model.page.vehicles).pipe(
    Effect.tapCause(reportFailure("api.read")),
    Effect.orElseSucceed(() => new Map()),
  );

  const { html, drawings } = yield* Effect.try(() =>
    renderYardView(model, localBounties, bodyTypes),
  );

  const document = {
    title: model.title,
    description: model.description,
    canonical: model.canonical,
    noIndexFollow: model.noIndexFollow,
    html,
    ...(drawings ? { drawings } : undefined),
  };

  return yield* HttpServerResponse.json(proof ? { ...document, proof } : document, {
    headers: { "cache-control": "private, no-store" },
  });
});
