import { Effect, Schema } from "effect";
import { chromium, devices, webkit } from "playwright-core";
import { BrowserProjection, verifyGuest } from "./browser-guest.ts";
import { CaptureFailed } from "./private-capture.ts";
import { readProductionSearchBodies } from "./public-archive.ts";

await Effect.runPromise(
  Effect.gen(function* () {
    const [archive, projection, address] = process.argv.slice(2);

    if (!archive || !projection || !address || !URL.canParse(address))
      return yield* new CaptureFailed({
        message:
          "Pass the production HTML archive, raw projector capture and candidate loopback URL.",
      });
    const origin = new URL(address);

    if (
      !["127.0.0.1", "[::1]"].includes(origin.hostname) ||
      origin.protocol !== "http:" ||
      origin.href !== origin.origin + "/"
    )
      return yield* new CaptureFailed({
        message: "The candidate must be an HTTP origin on the numeric loopback interface.",
      });

    const pages = yield* readProductionSearchBodies(archive);
    const raw = yield* Effect.tryPromise(() => Bun.file(projection).text());

    const records = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(BrowserProjection))(
      raw,
    );

    for (const [engine, options] of [
      [chromium, { viewport: { width: 1280, height: 900 } }],
      [webkit, devices["iPhone 13"]],
    ] as const) {
      const results = yield* Effect.tryPromise(async () => {
        const browser = await engine.launch();

        try {
          const receipts = [];

          for (const recorded of pages) {
            for (const viewer of ["crawler", "guest"] as const)
              receipts.push(
                await verifyGuest(browser, options, origin.origin, recorded, records, viewer),
              );
          }

          return receipts;
        } finally {
          await browser.close();
        }
      });

      yield* Effect.logInfo("Compared hydrated search against recorded guest inventory", {
        engine: engine.name(),
        results,
      });
    }
  }),
);
