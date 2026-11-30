import {
  BristolDocuments,
  ReceiptUnavailable,
  runBristolCensus,
} from "@junkyard-index/crawlers/bristol-census";
import { Effect, Clock } from "effect";
import { isDeepStrictEqual } from "node:util";
import { join } from "node:path";
import { writePairedFixture, openPairedArchive } from "./bristol-paired-archive.ts";
import { receiveBristol } from "../src/bristol/transport.ts";

const [command, archive, fixture, ordinary] = process.argv.slice(2);

if (!archive || !fixture) throw new Error("Pass a private Bristol archive and fixture path.");

if (command === "fixture") await writePairedFixture(archive, fixture);
else if (command === "judge" && ordinary) {
  const reader = await openPairedArchive(archive, fixture, "cloudflare");

  const census = await Effect.runPromise(
    Effect.gen(function* () {
      return yield* runBristolCensus({
        id: reader.run.workerRun,
        startedAt: yield* Clock.currentTimeMillis,
        previousAcceptedCount: null,
      }).pipe(
        Effect.provideService(BristolDocuments, {
          read: (_, ordinal, url) =>
            Effect.tryPromise({
              try: async () => {
                const received = await receiveBristol(
                  url,
                  1000,
                  () => 0,
                  (destination, opts) => reader.read(ordinal, destination, opts),
                );

                if (received.observation.rejection !== null)
                  throw new Error("The Worker rejected its shared Bristol response.");

                return received.html;
              },
              catch: () =>
                new ReceiptUnavailable({
                  ordinal,
                  url,
                  message: "Paired Bristol receipt failed. Preserve the previous census.",
                }),
            }),
        }),
      );
    }),
  );

  const { rejections, ...closed } = census;
  const golden: unknown = await Bun.file(join(archive, "expected.json")).json();
  const legacy: unknown = await Bun.file(ordinary).json();

  if (
    !isDeepStrictEqual(closed, golden) ||
    !isDeepStrictEqual(legacy, golden) ||
    rejections.length !== closed.accounting.recordsRejected
  )
    throw new Error("Cloudflare, Vercel or the pinned baseline disagrees on the Bristol census.");
  console.log(
    "Both independent Bristol traversals matched",
    reader.complete(),
    "paired observations,",
    closed.vehicles.length,
    "accepted vehicles and",
    closed.observedVins.length,
    "observed VINs. Live days credited: 0.",
  );
} else
  throw new Error(
    "Choose fixture or judge. For judge, supply the ordinary connector's new private result.",
  );
