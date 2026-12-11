import { expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { Effect, Redacted } from "effect";
import { verifyCompletion } from "./polar-redelivery-receipt.ts";

const key = "3a".repeat(32);

const claims = {
  version: 1,
  source: "legacy-completed",
  generation: "b1".repeat(32),
  organizationId: "fixture-org",
  deliveryId: "fixture-delivery",
  digest: "c4".repeat(32),
  effects: [
    {
      kind: "subscription_state_changed",
      disposition: "confirmed",
      evidenceSha256: "df".repeat(32),
    },
  ],
};

const mac = createHmac("sha256", Buffer.from(key, "hex"))
  .update(
    JSON.stringify([
      "junkyard-index/polar-completion/v1",
      claims.source,
      claims.generation,
      claims.organizationId,
      claims.deliveryId,
      claims.digest,
      [["subscription_state_changed", "confirmed", "df".repeat(32)]],
    ]),
  )
  .digest("hex");

const verify = (json: string) =>
  Effect.runPromise(
    verifyCompletion(json, (source) =>
      Effect.succeed(Redacted.make(source === "legacy-completed" ? key : "4a".repeat(32))),
    ),
  );

test("accepts the independently authenticated completion facts", async () => {
  expect((await verify(JSON.stringify({ ...claims, mac }))).effects[0]?.kind).toBe(
    "subscription_state_changed",
  );
});

test("rejects tampered effect evidence, source, scope and event identity", async () => {
  for (const change of [
    { source: "candidate-settled" },
    { organizationId: "elsewhere" },
    { deliveryId: "other" },
    { generation: "a0".repeat(32) },
    { digest: "e0".repeat(32) },
    { effects: [] },
    { effects: [{ ...claims.effects[0], disposition: "disabled" }] },
  ]) {
    await expect(verify(JSON.stringify({ ...claims, ...change, mac }))).rejects.toHaveProperty(
      "_tag",
      "PolarConflict",
    );
  }
});
