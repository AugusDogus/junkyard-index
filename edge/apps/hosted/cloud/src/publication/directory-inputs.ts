import { YardContextInput } from "@junkyard-index/inventory/yard-context";
import { YardPath } from "@junkyard-index/inventory/yard-path";
import { Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { DirectoryPublicationFailed } from "../verified-directory-yards.ts";

type Input = typeof YardContextInput.Type;

const sample = Schema.Struct({
  name: Schema.String,
  city: Schema.String,
  state: Schema.String,
  lat: YardContextInput.fields.lat,
  lng: YardContextInput.fields.lng,
  inventoryUrl: YardContextInput.fields.inventoryUrl,
});

const changed = Schema.Struct({
  source: YardContextInput.fields.source,
  code: YardContextInput.fields.code,
  sample: Schema.NullOr(sample),
  metadata: YardContextInput.fields.metadata,
});

export type DirectoryChange = {
  readonly source: Input["source"];
  readonly affected: readonly { source: string; code: string }[];
  readonly accepted: ReadonlySet<string>;
  readonly arrivals: ReadonlyMap<string, number>;
  readonly committedAt: number;
  readonly inventoryUrls?: ReadonlyMap<string, string | null> | undefined;
  readonly ordinaryCheckedAt?: number;
};

export const refreshDirectoryInputs = Effect.fnUntraced(function* (
  previous: readonly Input[],
  counts: ReadonlyMap<string, number>,
  change: DirectoryChange,
) {
  const { affected, accepted, source: publishingSource, arrivals, committedAt: now } = change;
  const sql = yield* SqlClient.SqlClient;

  const rows = yield* Schema.decodeUnknownEffect(Schema.Array(changed))(
    yield* sql`SELECT k.source,k.code,to_jsonb(s) AS sample,
      CASE WHEN y.code IS NOT NULL THEN jsonb_build_object('name',y.name,'city',y.city,'state',y.state,
        'operator',y.operator,'address',y.address,'postalCode',y.postal_code,'lat',y.lat,'lng',y.lng,
        'websiteUrl',y.website_url,'phone',y.phone) END AS metadata
      FROM jsonb_to_recordset(${JSON.stringify(affected)}::jsonb) k(source text,code text)
      LEFT JOIN inventory.yard y USING(source,code)
      LEFT JOIN LATERAL (
        SELECT v.location_name AS name,v.location_city AS city,v.state_abbr AS state,
          v.lat,v.lng,v.details_url AS "inventoryUrl"
        FROM inventory.vehicle v WHERE (v.source,v.location_code)=(k.source,k.code)
          AND v.missing_since_at IS NULL ORDER BY v.vin LIMIT 1
      ) s ON true`,
  );

  const inputs = new Map(previous.map((row) => [YardPath.key(row), row]));

  for (const row of rows) {
    const key = YardPath.key(row);
    const prior = inputs.get(key);
    const count = counts.get(key) ?? 0;
    const published = accepted.has(key);
    const at = (published ? change.ordinaryCheckedAt : undefined) ?? prior?.check?.at ?? null;

    if (
      published &&
      change.ordinaryCheckedAt !== undefined &&
      Math.max(prior?.publishedAt ?? 0, prior?.check?.at ?? 0) > change.ordinaryCheckedAt
    )
      return yield* new DirectoryPublicationFailed({
        message: `Yard ${key} already has a newer ordinary check. Keep its current directory output.`,
      });

    const arrival = arrivals.get(key);

    const lastArrivalAt =
      arrival === undefined
        ? (prior?.check?.lastArrivalAt ?? null)
        : Math.max(arrival, prior?.check?.lastArrivalAt ?? 0);

    const check = row.source === publishingSource ? { at, lastArrivalAt } : (prior?.check ?? null);

    if (row.sample) {
      inputs.set(key, {
        source: row.source,
        code: row.code,
        ...row.sample,
        inventoryUrl:
          row.source === publishingSource && change.inventoryUrls?.has(row.code)
            ? (change.inventoryUrls.get(row.code) ?? null)
            : row.sample.inventoryUrl,
        metadata: row.metadata,
        count,
        check,
        departedAt: null,
        publishedAt: published ? (change.ordinaryCheckedAt ?? now) : (prior?.publishedAt ?? null),
      });
    } else if (prior) {
      inputs.set(key, {
        ...prior,
        count: 0,
        check,
        metadata: row.metadata,
        publishedAt: null,
        departedAt: prior.departedAt ?? now,
      });
    }
  }

  for (const [key, count] of counts) {
    if (inputs.get(key)?.count !== count)
      return yield* new DirectoryPublicationFailed({
        message: `The live inventory and directory disagree at ${key}. Reconcile the physical yard before publishing.`,
      });
  }

  for (const [key, row] of inputs) {
    if (row.count !== (counts.get(key) ?? 0) || (row.count === 0) !== (row.departedAt !== null))
      return yield* new DirectoryPublicationFailed({
        message: `The directory has an inconsistent live or departed yard at ${key}. Reconcile its prior census.`,
      });

    if (row.source === publishingSource && row.count > 0 && row.check === null)
      inputs.set(key, { ...row, check: { at: null, lastArrivalAt: null } });
  }

  return [...inputs.values()];
});
