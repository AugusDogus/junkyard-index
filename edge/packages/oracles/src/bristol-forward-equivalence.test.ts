import { expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { Effect } from "effect";
import { verifyBristolForwardEquivalence } from "./bristol-forward-equivalence.ts";
import {
  fixture,
  fixtureBucket,
  fixtureDeployment,
  fixtureKey,
} from "./bristol-projection-fixtures.test-support.ts";
import { signBristolProjection } from "./bristol-projection-signature.ts";
import { projectBristolTraffic } from "./bristol-traffic-projection.ts";

test("raw equivalence checks independent digests, every field and every HMAC-tagged traffic group", async () => {
  const led = generateKeyPairSync("ed25519"),
    r2 = generateKeyPairSync("ed25519");

  const f = await Effect.runPromise(fixture("2026-12-02"));

  if (!f.retained) throw Error("Missing native fixture");

  const traffic = await Effect.runPromise(
    projectBristolTraffic(
      f.raw,
      JSON.stringify(f.manifest),
      fixtureBucket,
      JSON.stringify(f.join),
      fixtureKey,
    ),
  );

  const input = {
    evidence: f.evidence,
    deployments: new Set([fixtureDeployment]),
    retained: f.retained,
    rawArchive: f.raw,
    manifest: JSON.stringify(f.manifest),
    bucket: fixtureBucket,
    ledgerWire: await Effect.runPromise(signBristolProjection(f.ledger, led.privateKey)),
    ledgerKey: led.publicKey,
    trafficKey: r2.publicKey,
    groupKey: fixtureKey,
  };

  const verify = async (value: typeof traffic) =>
    Effect.runPromise(
      verifyBristolForwardEquivalence({
        ...input,
        trafficWire: await Effect.runPromise(signBristolProjection(value, r2.privateKey)),
      }),
    );

  expect(await verify(traffic)).toMatchObject({ differences: 0, comparedGroups: 1 });

  const changed = {
    ...traffic,
    rawSha256: "a".repeat(64),
    yard: traffic.yard + 1,
    groups: traffic.groups.map((g) => ({ ...g, dispatched: g.dispatched + 1 })),
  };

  const mismatch = await verify(changed);
  expect(mismatch.differentDigests).toBe(1);
  expect(mismatch.differentGroups).toBe(1);
  expect(mismatch.differentFields).toBeGreaterThan(0);
  expect(mismatch.differences).toBe(mismatch.differentFields + 2);
});
