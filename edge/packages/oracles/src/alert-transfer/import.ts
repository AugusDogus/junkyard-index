import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import { openSqlite } from "../auth-transfer/sqlite.ts";
import { generation, failed } from "../auth-transfer/snapshot.ts";
import { readPostgres } from "../auth-transfer/postgres.ts";
import { captureId, dependencyDigest, type Capture } from "./capture.ts";
import { insertAlerts, lockForImport, pgAlerts } from "./database.ts";
import { alertReceipts, mutable } from "./layout.ts";
import { insertDependencies, pgDependencies } from "./legacy-records.ts";

export const importAlertState = Effect.fnUntraced(function* (capture: Capture) {
  const sql = yield* SqlClient.SqlClient;
  const id = captureId(capture);
  const dependency = dependencyDigest(capture.dependencies);

  return yield* sql.withTransaction(
    Effect.gen(function* () {
      yield* lockForImport;

      const [auth] = yield* sql<{
        generation: string;
        modified: boolean;
      }>`SELECT generation, EXISTS(SELECT 1 FROM auth_transfer.event) AS modified FROM auth_transfer.baseline WHERE singleton`;

      using encoder = openSqlite(":memory:");

      if (
        auth?.generation !== capture.authGeneration ||
        auth.modified ||
        generation(yield* readPostgres(encoder.db)) !== capture.authGeneration
      )
        return yield* failed(
          "Alert capture belongs to a different account generation or users changed since the fence. Preserve both copies.",
        );

      const [previous] = yield* sql<{
        generation: string;
        current_sequence: string;
        source_sequence: string;
        auth_generation: string;
        dependency_digest: string;
        projected_change: string;
        allocated_change: string;
        modified: boolean;
      }>`SELECT generation,current_sequence::text,source_sequence::text,auth_generation,dependency_digest,projected_change::text,allocated_change::text,EXISTS(SELECT 1 FROM alerts.transfer_event) OR EXISTS(SELECT 1 FROM alerts.search_publication) AS modified FROM alerts.transfer_generation WHERE singleton`;

      if (
        previous &&
        (previous.generation !== id ||
          previous.modified ||
          previous.auth_generation !== capture.authGeneration ||
          previous.dependency_digest !== dependency ||
          Number(previous.source_sequence) !== capture.horizon.publication ||
          Number(previous.projected_change) !== capture.horizon.projected ||
          Number(previous.allocated_change) !== capture.horizon.allocated ||
          Number(previous.current_sequence) !== capture.horizon.publication)
      )
        return yield* failed(
          "An existing alert generation or later writes conflict with this import. Keep both writers fenced.",
        );

      if (!previous) {
        const before = yield* pgAlerts();
        const refs = yield* pgDependencies();

        if (
          mutable.some((t) => before[t].length) ||
          Object.values(refs).some((rows) => rows.length)
        )
          return yield* failed(
            "Unmanaged destination alert state already exists. Preserve it and reconcile the destination.",
          );
        yield* insertDependencies(capture.dependencies);
        yield* insertAlerts(capture.rows);
      }

      const after = yield* pgAlerts();

      if (
        JSON.stringify(alertReceipts(after)) !== JSON.stringify(alertReceipts(capture.rows)) ||
        dependencyDigest(yield* pgDependencies()) !== dependency
      )
        return yield* failed(
          "Alert copy count, digest or dependency readback differs. Import rolled back.",
        );

      if (!previous)
        yield* sql`INSERT INTO alerts.transfer_generation(singleton,generation,auth_generation,dependency_digest,source_sequence,current_sequence,projected_change,allocated_change)
      VALUES(true,${id},${capture.authGeneration},${dependency},${capture.horizon.publication},${capture.horizon.publication},${capture.horizon.projected},${capture.horizon.allocated})`;

      return {
        generation: id,
        tables: alertReceipts(after),
        dependencies: dependency,
        horizon: capture.horizon,
      };
    }),
  );
});
