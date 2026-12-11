import { Effect, Option, Schema } from "effect";
import { HttpServerResponse } from "effect/http";
import { SqlClient } from "effect/sql";

const decodeSlug = Schema.decodeUnknownOption(Schema.StringFromUriComponent);
const Destination = Schema.String.check(Schema.isPattern(/^\/junkyards\/[a-z0-9-]+\/[a-z0-9-]+$/u));
const Lookup = Schema.Tuple([Schema.Struct({ path: Schema.NullOr(Destination) })]);

export const readLegacyInventory = (encoded: string) =>
  Effect.gen(function* () {
    const slug = decodeSlug(encoded);

    if (Option.isNone(slug)) return HttpServerResponse.empty({ status: 500 });
    const code = /-(\d+)$/u.exec(slug.value)?.[1];

    if (!code) return HttpServerResponse.empty({ status: 404 });
    const sql = yield* SqlClient.SqlClient;

    // An unpublished hub produces no row and fails validation. A missing code
    // in a published hub produces one null and gets the site's recovery page.
    const [yard] = yield* Schema.decodeUnknownEffect(Lookup)(
      yield* sql`SELECT legacy_pyp_paths ->> ${code}::text AS path
      FROM inventory.current_directory_sitemap WHERE kind='hubs' AND legacy_pyp_paths IS NOT NULL`,
    );

    return yard.path === null
      ? HttpServerResponse.empty({ status: 404 })
      : HttpServerResponse.empty({ status: 308, headers: { location: yard.path } });
  });
