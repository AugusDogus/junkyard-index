import { Config, Effect } from "effect";
import { failed } from "./auth-transfer/snapshot.ts";
import { billingReceipt, captureOperations, sealBilling } from "./billing-transfer/capture.ts";

await Effect.runPromise(
  Effect.gen(function* () {
    const [source, archive] = process.argv.slice(2);

    if (!source || !archive)
      return yield* failed(
        "Pass the fenced SQLite backup and a new encrypted billing archive path.",
      );
    const capture = yield* captureOperations(source);
    yield* sealBilling(archive, capture, yield* Config.Redacted("AUTH_ARCHIVE_KEY"));
    console.log(JSON.stringify(billingReceipt(capture)));
  }),
);
