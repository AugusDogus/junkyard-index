import { Effect } from "effect";
import { chromium, webkit } from "playwright-core";
import { readProductionSearchBodies } from "./public-archive.ts";
import { CaptureFailed } from "./private-capture.ts";
import { verifyRecordedShell } from "./browser-shell.ts";

await Effect.runPromise(
  Effect.gen(function* () {
    const [archive] = process.argv.slice(2);

    if (!archive)
      return yield* new CaptureFailed({
        message: "Pass the directory containing archived production search pages.",
      });
    const pages = yield* readProductionSearchBodies(archive);

    for (const [engine, viewport] of [
      [chromium, { width: 1280, height: 900 }],
      [webkit, { width: 390, height: 844 }],
    ] as const) {
      const results = yield* Effect.tryPromise(async () => {
        const browser = await engine.launch();

        try {
          const receipts = [];

          for (const { path, body } of pages)
            receipts.push(await verifyRecordedShell(browser, viewport, path, body));

          return receipts;
        } finally {
          await browser.close();
        }
      });

      yield* Effect.logInfo("Compared archived browser search shells", {
        engine: engine.name(),
        results,
      });
    }
  }),
);
