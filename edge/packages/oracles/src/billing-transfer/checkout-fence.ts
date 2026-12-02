import { join, resolve } from "node:path";
import { Config, Effect, Schema } from "effect";
import { failed } from "../auth-transfer/snapshot.ts";
import { digest } from "../alert-transfer/layout.ts";

export const Operation = Schema.Tuple([
  Schema.NonEmptyString,
  Schema.Literals(["checkout_completed", "checkout_open"]),
  Schema.Null,
  Schema.Int,
]);

export const operationRow = Schema.decodeUnknownSync(Schema.fromJsonString(Operation));

const Judge = Schema.Struct({
  environment: Schema.Literals(["production", "sandbox"]),
  organizationId: Schema.NonEmptyString,
  owners: Schema.NonEmptyString,
  readStartedAt: Schema.String,
  readCompletedAt: Schema.String,
  sourceBackupSha256: Schema.NonEmptyString,
  receiptSha256: Schema.NonEmptyString,
  activeProductsSha256: Schema.optional(Schema.NonEmptyString),
  accountBindingsSha256: Schema.optional(Schema.NonEmptyString),
  subscriptionBindingsSha256: Schema.optional(Schema.NonEmptyString),
});

export const checkoutFence = Effect.fnUntraced(function* (
  rows: readonly string[],
  ids: readonly string[],
  sourceBackupSha256: string,
) {
  const expiries: number[] = [];

  for (const row of rows) {
    const [, state, , expiry] = operationRow(row);

    if (state === "checkout_open") expiries.push(expiry);
  }

  if (!expiries.length) return;

  const summary = yield* readPolarFence(ids, sourceBackupSha256);

  if (expiries.some((expiry) => expiry > Date.parse(summary.readStartedAt)))
    return yield* failed("A captured open checkout has not expired at the Polar fence.");
});

export const readPolarFence = Effect.fnUntraced(function* (
  ids: readonly string[],
  sourceBackupSha256: string,
  pathOverride?: string,
) {
  const path =
    pathOverride ??
    (yield* Config.NonEmptyString("BILLING_FENCED_POLAR_RECEIPT").pipe(
      Effect.mapError(() =>
        failed("An open checkout requires the private Polar reconciliation from this fence."),
      ),
    ));

  const scope = yield* Config.NonEmptyString("BILLING_POLAR_ENVIRONMENT");
  const organization = yield* Config.NonEmptyString("BILLING_POLAR_ORGANIZATION_ID");
  const fenceStart = yield* Config.NonEmptyString("BILLING_WRITERS_FENCED_AT");
  const started = Date.parse(fenceStart);

  if (!Number.isFinite(started) || new Date(started).toISOString() !== fenceStart)
    return yield* failed("Supply the actual UTC billing writer fence time in ISO format.");
  const runtime = process.env.BILLING_RUNTIME_CLOUD;

  const verify = runtime
    ? resolve(runtime, "../../../packages/oracles/src/verify-polar-fence.ts")
    : join(import.meta.dir, "../verify-polar-fence.ts");

  const summary = yield* Effect.tryPromise({
    try: async () => {
      const child = Bun.spawn([process.execPath, verify, resolve(path)], {
        stdout: "pipe",
        stderr: "ignore",
        stdin: "ignore",
      });

      const [exit, output] = await Promise.all([child.exited, new Response(child.stdout).text()]);

      if (exit !== 0) throw failed("Receipt verification failed.");

      return Schema.decodeUnknownSync(Schema.fromJsonString(Judge))(output);
    },
    catch: () =>
      failed(
        "The canonical Polar verifier rejected the receipt. Check the fenced checkout, receipt schema and runtime revision.",
      ),
  });

  const from = Date.parse(summary.readStartedAt);
  const to = Date.parse(summary.readCompletedAt);

  if (
    summary.environment !== scope ||
    summary.organizationId !== organization ||
    summary.owners !== digest(JSON.stringify(ids)) ||
    summary.sourceBackupSha256 !== sourceBackupSha256 ||
    from < started ||
    to > Date.now()
  )
    return yield* failed(
      "Checkout clearance scope, exact backup, account IDs, expiry or verified interval differs. Keep billing fenced.",
    );

  return summary;
});
