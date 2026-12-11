import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { Effect } from "effect";
import { SqlClient } from "effect/sql";

type Fixture = {
  source: string;
  mac: string;
  effects: { kind: string; disposition: string; evidenceSha256: string }[];
};

type Context<C extends Fixture> = {
  socket: string;
  candidateKey: string;
  generation: string;
  raw: string;
  legacy: C;
  allKinds: string[];
  fixture: (
    kinds: string[],
    options?: { generation?: string; organization?: string; evidence?: string; disabled?: boolean },
  ) => C;
  optionsFor: (id: string, digest: string, kinds: string[]) => C;
  state: {
    raw: string;
    event: object;
    redeliver: () => Promise<{ decision: string; reason: string }>;
  };
  redeliver: (claim?: C) => Promise<{ decision: string; reason: string }>;
};

export const verifySettlements = Effect.fnUntraced(function* <C extends Fixture>(ctx: Context<C>) {
  const sql = yield* SqlClient.SqlClient;
  const script = new URL("./polar-settlement.ts", import.meta.url).pathname;
  const body = ctx.socket + "/original.json";
  const receipt = ctx.socket + "/settlement.json";

  const run = async () => {
    const proc = Bun.spawn([process.execPath, script, body, receipt], {
      env: {
        ...process.env,
        POLAR_ROLLBACK_GENERATION: ctx.generation,
        POLAR_CANDIDATE_SETTLEMENT_HMAC_KEY: ctx.candidateKey,
        PG_MIGRATION_URL: "postgresql://settlement_writer@localhost/postgres?host=" + ctx.socket,
      },
      stdout: "pipe",
      stderr: "pipe",
    });

    const [code, stdout, stderr] = await Promise.all([
      proc.exited,
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ]);

    return { code, output: stdout.trim(), error: stderr };
  };

  const files = async (raw: string, claim: C) => {
    await Bun.write(body, raw);
    await Bun.write(receipt, JSON.stringify(claim));
  };

  const rows = () =>
    sql<{
      kind: string;
      disposition: string;
      evidence: string;
    }>`SELECT kind,disposition,evidence_sha256 AS evidence FROM billing.polar_settlement ORDER BY delivery_id,kind COLLATE "C"`;

  const refuse = Effect.fnUntraced(function* (raw: string, claim: C) {
    const before = yield* rows();
    yield* Effect.promise(() => files(raw, claim));
    const result = yield* Effect.promise(run);
    assert.notEqual(result.code, 0);
    assert.deepEqual(yield* rows(), before);
  });

  yield* sql`CREATE ROLE settlement_writer LOGIN`;
  yield* sql`GRANT USAGE ON SCHEMA billing TO settlement_writer`;
  yield* sql`GRANT SELECT ON ALL TABLES IN SCHEMA billing TO settlement_writer`;
  yield* sql`GRANT UPDATE(singleton) ON billing.polar_generation TO settlement_writer`;
  yield* sql`GRANT UPDATE(delivery_id) ON billing.polar_delivery TO settlement_writer`;
  yield* sql`GRANT INSERT ON billing.polar_settlement TO settlement_writer`;

  const valid = ctx.fixture(ctx.allKinds, { disabled: true });
  const digest = (raw: string) => createHash("sha256").update(raw).digest("hex");
  // All refusals must preserve the exact settlement set, including partial legacy/manual rows.
  yield* refuse(ctx.raw, { ...valid, mac: "00".repeat(32) });
  yield* refuse(ctx.raw, ctx.legacy);
  yield* refuse(ctx.raw + "\n", valid);
  yield* refuse(ctx.raw, ctx.fixture(ctx.allKinds, { organization: "other-org" }));
  yield* refuse(ctx.raw, ctx.fixture(ctx.allKinds, { generation: "cc".repeat(32) }));
  yield* refuse(ctx.raw, ctx.fixture(["checkout_completion"]));
  yield* refuse(ctx.raw, ctx.optionsFor("fresh-id", digest(ctx.raw), ctx.allKinds));
  const otherRaw = ctx.raw.replace("fixture-owner", "other-owner");
  yield* refuse(otherRaw, ctx.optionsFor("original", digest(otherRaw), ctx.allKinds));
  yield* sql`UPDATE billing.polar_delivery SET event=jsonb_set(event,'{occurredAt}', '"2026-11-30T12:00:00.123455Z"') WHERE delivery_id='original'`;
  yield* refuse(ctx.raw, valid);
  yield* sql`UPDATE billing.polar_delivery SET event=jsonb_set(event,'{occurredAt}', '"2026-11-30T12:00:00.123456Z"') WHERE delivery_id='original'`;
  yield* sql`DELETE FROM billing.polar_effect WHERE kind='conversion'`;
  yield* refuse(ctx.raw, valid);
  yield* sql`INSERT INTO billing.polar_effect VALUES('original','conversion')`;

  yield* sql`INSERT INTO billing.polar_settlement VALUES('original','conversion','disabled',${"da".repeat(32)})`;
  yield* refuse(ctx.raw, valid);
  assert.deepEqual(yield* Effect.promise(() => ctx.redeliver(valid)), {
    decision: "hold",
    reason: "incomplete-candidate-settlement",
  });
  yield* sql`DELETE FROM billing.polar_settlement`;

  yield* Effect.promise(() => files(ctx.raw, valid));
  const concurrent = yield* Effect.promise(() => Promise.all([run(), run()]));

  for (const result of concurrent) assert.equal(result.code, 0, result.error);
  assert.deepEqual(concurrent.map((result) => result.output).sort(), [
    '{"effects":3,"inserted":0}',
    '{"effects":3,"inserted":3}',
  ]);
  const retry = yield* Effect.promise(run);
  assert.equal(retry.code, 0, retry.error);
  assert.equal(retry.output, '{"effects":3,"inserted":0}');
  const other = ctx.fixture(ctx.allKinds, { evidence: "dd".repeat(32), disabled: true });
  yield* refuse(ctx.raw, other);
  yield* refuse(ctx.raw, ctx.fixture(ctx.allKinds));
  assert.deepEqual(yield* Effect.promise(() => ctx.redeliver(other)), {
    decision: "hold",
    reason: "conflicting-candidate-settlement",
  });
  assert.deepEqual(yield* Effect.promise(() => ctx.redeliver()), {
    decision: "suppress",
    reason: "candidate-settled",
  });
  assert.deepEqual(yield* Effect.promise(() => ctx.redeliver(valid)), {
    decision: "suppress",
    reason: "candidate-settled",
  });
  assert.deepEqual(
    yield* rows(),
    valid.effects.map((claim) => ({
      kind: claim.kind,
      disposition: claim.disposition,
      evidence: claim.evidenceSha256,
    })),
  );
  const stateId = "canonical-state";
  const stateDigest = digest(ctx.state.raw);
  const stateKinds = ["disable_alerts", "subscription_state_changed"];
  const stateClaim = ctx.optionsFor(stateId, stateDigest, stateKinds);
  yield* sql`INSERT INTO billing.polar_delivery(delivery_id,digest,event,outcome)
    VALUES (${stateId},${stateDigest},${JSON.stringify({ ...ctx.state.event, deliveryId: stateId, digest: stateDigest })}::jsonb,'applied')`;

  for (const kind of stateKinds)
    yield* sql`INSERT INTO billing.polar_effect VALUES(${stateId},${kind})`;
  yield* Effect.promise(() => files(ctx.state.raw, stateClaim));
  const stateResult = yield* Effect.promise(run);
  assert.equal(stateResult.code, 0, stateResult.error);
  assert.equal(stateResult.output, '{"effects":2,"inserted":2}');
  assert.deepEqual(yield* Effect.promise(ctx.state.redeliver), {
    decision: "suppress",
    reason: "candidate-settled",
  });
});
