import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { Effect, Schema } from "effect";
import { CaptureFailed } from "./private-capture.ts";
import { Column } from "./turso-table.ts";

const copies = [
  "user",
  "account",
  "session",
  "verification",
  "billing_operation",
  "saved_search",
  "yard_request",
  "search_alert_check",
  "search_notification_intent",
  "search_notification_delivery",
  "source_control",
  "admin_action_log",
] as const;

const dependencies = [
  "ingestion_run",
  "ingestion_projector_checkpoint",
  "vehicle_change_v2",
  "sqlite_sequence",
] as const;

export const accountTables = { copies, dependencies } as const;

const receipt = {
  table: Schema.NonEmptyString,
  columns: Schema.NonEmptyArray(Column),
  count: Schema.Natural,
  sha256: Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/u)),
};

export const FirstScan = Schema.Struct({
  algorithm: Schema.Literal(
    "sha256 of primary-key-ordered binary SHA-256 row digests over SQLite json_array, explicit blob hex and %!.26g real encoding; keyless tables ordered by all columns",
  ),
  tables: Schema.NonEmptyArray(
    Schema.Struct({
      ...receipt,
      order: Schema.NonEmptyArray(Schema.String),
      start: Schema.DateFromString,
      finished: Schema.DateFromString,
    }),
  ),
});

export const SecondTable = Schema.Struct({
  ...receipt,
  startedAt: Schema.Natural,
  finishedAt: Schema.Natural,
});

export const Count = Schema.Struct({ table: Schema.NonEmptyString, count: Schema.Natural });

const fail = (message: string) => new CaptureFailed({ message });
const emptyDigest = createHash("sha256").digest("hex");

export function verifyAccountTables(
  counts: readonly (typeof Count.Type)[],
  first: typeof FirstScan.Type,
  second: readonly (typeof SecondTable.Type)[],
) {
  return Effect.gen(function* () {
    const baseline = new Map(counts.map((row) => [row.table, row.count]));
    const initial = new Map(first.tables.map((row) => [row.table, row]));
    const repeat = new Map(second.map((row) => [row.table, row]));

    if (
      baseline.size !== counts.length ||
      initial.size !== first.tables.length ||
      repeat.size !== second.length
    )
      return yield* fail("Duplicate table receipt. Supply intact private source captures.");

    const verified = [];

    for (const table of [...copies, ...dependencies]) {
      const a = initial.get(table);
      const b = repeat.get(table);
      const count = baseline.get(table);

      if (!a || !b || count === undefined)
        return yield* fail(
          `Missing source evidence for ${table}. Capture the catalog count and both table scans.`,
        );

      if (
        a.start.getTime() > a.finished.getTime() ||
        a.finished.getTime() >= b.startedAt ||
        b.startedAt > b.finishedAt
      )
        return yield* fail(
          `Overlapping or invalid scan intervals for ${table}. Supply two independent ordered scans.`,
        );

      if (
        count !== a.count ||
        a.count !== b.count ||
        a.sha256 !== b.sha256 ||
        (count === 0) !== (b.sha256 === emptyDigest)
      )
        return yield* fail(
          `Row count or digest differs for ${table}. Reconcile changes and repeat the independent readback.`,
        );

      const primary = a.columns
        .filter((c) => c.pk > 0)
        .toSorted((left, right) => left.pk - right.pk);

      const order = (primary.length ? primary : a.columns).map(
        (c) => '"' + c.name.replaceAll('"', '""') + '"',
      );

      if (!isDeepStrictEqual(a.columns, b.columns) || !isDeepStrictEqual(a.order, order))
        return yield* fail(
          `Column or row ordering differs for ${table}. Review the storage mapping before copying.`,
        );
      verified.push({ table, count, sha256: b.sha256 });
    }

    return verified;
  });
}
