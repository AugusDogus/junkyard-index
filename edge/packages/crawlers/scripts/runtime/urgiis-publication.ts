import { createHash } from "node:crypto";
import { Effect } from "effect";
import type { readUrgiisCensus } from "../../src/urgiis/census.ts";
import { urgiisSnapshot } from "../../src/urgiis/snapshot.ts";
import { URGIIS_TENANTS } from "../../src/urgiis/tenant.ts";
import { profiles, type Yard } from "./urgiis-fixture.ts";

function verify(label: string, actual: number, expected: number) {
  if (actual !== expected)
    throw new Error(`Synthetic IIS ${label}: expected ${expected}, got ${actual}`);
}

export async function publishUrgiisWorkload(
  yard: Yard,
  captured: Effect.Success<ReturnType<typeof readUrgiisCensus>>,
) {
  const tenant = URGIIS_TENANTS[yard];
  const p = profiles[yard];

  const snapshot = await Effect.runPromise(
    urgiisSnapshot(tenant, captured.pages, captured.arrivals, p.published),
  );

  const { recordsProcessed, recordsExcluded, recordsRejected, duplicateVehicles } =
    snapshot.accounting;

  const modelRows = captured.pages.reduce((total, page) => total + page.records.length, 0);

  verify("documents", captured.responses, p.documents);
  verify("bytes", captured.bytes, p.bytes);
  verify("makes", captured.makes, p.makes);
  verify("models", captured.pages.length, p.models);
  verify("model cards", modelRows, p.modelRows);
  verify(
    "largest model",
    Math.max(...captured.pages.map((page) => page.records.length)),
    p.maximum,
  );
  verify("arrivals", captured.arrivals.length, p.arrivals);
  verify("rows", recordsProcessed, p.modelRows + p.arrivals);
  verify("excluded", recordsExcluded, p.excluded);
  verify("rejected", recordsRejected, p.rejected);
  verify("duplicates", duplicateVehicles, p.duplicates);
  verify("protected VINs", snapshot.observedVins.length, 22);
  verify("accepted", snapshot.vehicles.length, p.published);
  verify("modeled", snapshot.modeledVehicles, p.published);
  verify("advertised", captured.advertised, p.advertised);
  verify(
    "unreachable",
    captured.platformUnreachable,
    p.unreachable.reduce((sum, count) => sum + count, 0),
  );
  verify("make badge drift", captured.badgeDrift.makes, 0);
  verify("model badge drift", captured.badgeDrift.models, 0);

  const hash = createHash("sha256");

  for (const row of snapshot.vehicles) hash.update(JSON.stringify(row) + "\n");
  hash.update(
    JSON.stringify([
      snapshot.yard,
      snapshot.observedVins,
      snapshot.accounting,
      snapshot.modeledVehicles,
    ]),
  );
  const digest = hash.digest("hex");

  return {
    yard,
    digest,
    documents: captured.responses,
    bytes: captured.bytes,
    models: captured.pages.length,
    modelRows,
    arrivals: captured.arrivals.length,
    accepted: snapshot.vehicles.length,
    protectedVins: snapshot.observedVins.length,
    ...snapshot.accounting,
  };
}
