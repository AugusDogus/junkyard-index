import { lstat } from "node:fs/promises";
import { join } from "node:path";
import { Config, Effect } from "effect";
import { candidateRelayClient } from "./candidate-relay.ts";
import { observeCandidate } from "./candidate-witness.ts";
import { CaptureFailed, publishCapture } from "./private-capture.ts";

await Effect.runPromise(
  Effect.gen(function* () {
    const [directory, slot, buyerSha256, workerVersion, ...others] = process.argv.slice(2);

    if (
      !directory ||
      !slot ||
      !/^(?:[0-3][0-9]|4[0-7])$/u.test(slot) ||
      !buyerSha256 ||
      !/^[0-9a-f]{64}$/u.test(buyerSha256) ||
      !workerVersion ||
      !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u.test(workerVersion) ||
      others.length
    )
      return yield* new CaptureFailed({
        message:
          "Pass the private evidence directory, two-digit hour, immutable buyer SHA-256 and verified stage Worker version.",
      });

    const body = yield* Effect.tryPromise({
      try: async () => {
        const source = join(directory, "buyer-" + slot + ".json");
        const info = await lstat(directory);
        const file = await lstat(source);

        if (
          !info.isDirectory() ||
          info.mode & 0o077 ||
          !file.isFile() ||
          file.mode & 0o077 ||
          file.size > 3 * 1024 * 1024
        )
          throw Error();

        return Bun.file(source).text();
      },
      catch: () =>
        new CaptureFailed({
          message:
            "Use a 0700 evidence directory containing a regular 0600 buyer-NN.json immutable receipt.",
        }),
    });

    const token = yield* Config.Redacted("CANDIDATE_RELAY_TOKEN");

    const report = yield* observeCandidate(
      body,
      buyerSha256,
      Number(slot),
      workerVersion,
      candidateRelayClient(token),
    );

    yield* publishCapture(join(directory, "candidate-" + slot + ".json"), JSON.stringify(report));
  }),
);
