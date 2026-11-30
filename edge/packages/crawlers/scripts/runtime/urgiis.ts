import { Effect } from "effect";
import { readUrgiisCensus } from "../../src/urgiis/census.ts";
import { publishUrgiisWorkload } from "./urgiis-publication.ts";

export { startUrgiisWorkload, stepUrgiisWorkload } from "./urgiis-bounded.ts";

import { URGIIS_TENANTS } from "../../src/urgiis/tenant.ts";
import { profiles, type Yard, type Scenario } from "./urgiis-fixture.ts";

type Reader = (ordinal: number) => Promise<{ url: string; html: string } | undefined>;

export async function runUrgiisRuntime(yard: Yard, scenario: Scenario, read: Reader) {
  const tenant = URGIIS_TENANTS[yard];
  const p = profiles[yard];
  let reads = 0;
  const census = readUrgiisCensus(tenant, () => read(reads++));

  if (scenario !== "complete") {
    const failure = await Effect.runPromise(Effect.flip(census));
    const expected = scenario === "oversized" ? "exceeds 4 MiB" : "badges changed";

    if (!failure.message.includes(expected))
      throw new Error("Unexpected synthetic IIS rejection: " + failure.message);

    if (reads !== (scenario === "oversized" ? 1 : p.documents))
      throw new Error("Unexpected synthetic IIS rejection ordinal");

    return { yard, scenario, reads, rejection: failure.message };
  }

  const captured = await Effect.runPromise(census);

  if (reads !== p.documents + 1) throw new Error("Synthetic IIS final request count changed");

  return { scenario, reads, ...(await publishUrgiisWorkload(yard, captured)) };
}
