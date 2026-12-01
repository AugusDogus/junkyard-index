import { verifyConfiguredCatalog } from "./polar-reconcile-catalog.ts";
import { Effect } from "effect";
import { decodePolarReceipt, invalid } from "./polar-reconcile-receipt.ts";

const [path] = process.argv.slice(2);

await Effect.runPromise(
  Effect.gen(function* () {
    if (!path) return yield* invalid("Pass the private fenced Polar receipt file.");

    const text = yield* Effect.tryPromise({
      try: () => Bun.file(path).text(),
      catch: () => invalid("Could not read the private Polar receipt."),
    });

    const receipt = yield* decodePolarReceipt(text);

    if (receipt.mode !== "fenced")
      return yield* invalid("This is an observation. Capture a receipt during the handoff fence.");
    yield* verifyConfiguredCatalog(receipt.body.catalog);
    console.log(
      JSON.stringify({
        environment: receipt.body.environment,
        organizationId: receipt.body.organizationId,
        owners: receipt.body.authIdsSha256,
        sourceBackupSha256: receipt.sourceBackupSha256,
        readStartedAt: receipt.readStartedAt,
        readCompletedAt: receipt.readCompletedAt,
        receiptSha256: receipt.receiptSha256,
      }),
    );
  }),
);
