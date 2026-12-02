import { env } from "../src/env";
import { db, dbClient } from "../src/lib/db";
import { reconcilePolarRoster } from "../src/server/billing/polar-customer-roster";
import {
  legacyPolarScope,
  readLegacyPolarCustomer,
} from "../src/server/billing/polar-ingress-runtime";

try {
  const generation = env.POLAR_INGRESS_GENERATION;
  if (!generation || !env.POLAR_HANDOFF_ORGANIZATION_ID) {
    console.error(
      "Set POLAR_INGRESS_GENERATION and POLAR_HANDOFF_ORGANIZATION_ID to the active legacy grant's scope.",
    );
    process.exitCode = 1;
  } else {
    const result = await reconcilePolarRoster(
      db,
      legacyPolarScope(generation),
      readLegacyPolarCustomer,
    );
    console.info(JSON.stringify(result));
    if (result.status !== "complete") process.exitCode = 1;
  }
} catch {
  console.error(
    "Polar customer reconciliation stopped before the final count. Retry under the same active grant.",
  );
  process.exitCode = 1;
} finally {
  dbClient.close();
}
