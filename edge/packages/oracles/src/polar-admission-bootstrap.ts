import { chmodSync, copyFileSync, linkSync, lstatSync, mkdtempSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { Config, Effect } from "effect";
import { failed, safely } from "./auth-transfer/snapshot.ts";
import { backupDigest } from "./billing-transfer/frozen-file.ts";
import { installSeed, prepareSeed } from "./polar-admission-bootstrap-seed.ts";

const bootstrap = Effect.gen(function* () {
  const [source, output, ...extra] = process.argv.slice(2);

  if (!source || !output || extra.length)
    return yield* failed("Pass the verified frozen SQLite backup and a new private output path.");
  const receipt = yield* Config.NonEmptyString("BILLING_FENCED_POLAR_RECEIPT");
  const before = yield* backupDigest(source);

  const dir = yield* Effect.acquireRelease(
    safely(
      () => mkdtempSync(join(dirname(resolve(output)), ".polar-bootstrap-")),
      "Cannot create the private bootstrap workspace.",
    ),
    (path) => Effect.sync(() => rmSync(path, { recursive: true, force: true })),
  );

  const image = join(dir, "seed.sqlite");
  const polar = join(dir, "receipt.json");
  yield* safely(() => {
    copyFileSync(source, image);
    chmodSync(image, 0o600);
    copyFileSync(receipt, polar);
    chmodSync(polar, 0o400);
  }, "Could not copy the backup and private receipt into the isolated workspace.");

  if ((yield* backupDigest(image)) !== before)
    return yield* failed("The physical backup changed while copying the frozen image.");
  const seed = yield* prepareSeed(polar, before);
  const readback = yield* installSeed(image, seed);
  const outputSha256 = yield* backupDigest(image);

  if ((yield* backupDigest(source)) !== before)
    return yield* failed("The physical source changed during bootstrap. Keep both writers fenced.");
  yield* safely(() => {
    for (const suffix of ["-wal", "-journal", "-shm"]) {
      if (lstatSync(resolve(output) + suffix, { throwIfNoEntry: false }))
        throw failed(
          "An SQLite sidecar exists at the requested destination. Choose a fresh private path.",
        );
    }

    linkSync(image, resolve(output));
  }, "Cannot publish the verified image. Supply a new path on the same filesystem.");

  return { ...readback, sourceBackupSha256: before, outputSha256 };
});

console.log(JSON.stringify(await Effect.runPromise(Effect.scoped(bootstrap))));
