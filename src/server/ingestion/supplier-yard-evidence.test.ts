import { expect, test } from "bun:test";
import { Effect, Fiber, TestClock, TestContext } from "effect";
import {
  CrawlTraffic,
  crawlTraffic,
  crawlYardForOrigin,
} from "./crawl-traffic";
import { fetchHtpPage } from "./heavytruckparts-connector";
import { HTP_SUPPLIERS, htpStoreUrl } from "./heavytruckparts-yard-metadata";
import { fetchPickapartvaPage } from "./pickapartva-client";
import {
  PICKAPARTVA_CATALOG,
  pickapartvaSearchHref,
} from "./pickapartva-yard-metadata";
import { readVinplusControl } from "./vinplus-client";
import { VINPLUS_API, VINPLUS_TENANTS } from "./vinplus-configuration";
import { inspectVinplusEvidence } from "./vinplus-parser";
import { vinplusCensus } from "./vinplus-test-fixtures";
import { readCars4PartsPage } from "./cars4parts-client";
import { cars4partsLeafYard } from "./cars4parts-cursor";
import {
  cars4partsTestPage,
  cars4partsTestRecord,
} from "./cars4parts-test-fixtures";

test("physical reads retain their supplier, search or donor yard while shared queries stay host-only", async () => {
  const original = globalThis.fetch;
  const labels: (string | undefined)[] = [];
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL) => {
      const origin = new URL(input instanceof Request ? input.url : input)
        .origin;
      labels.push(crawlYardForOrigin(origin));
      return new Response(null, { status: 404 });
    },
    { preconnect: original.preconnect },
  );
  try {
    await crawlTraffic.run(new CrawlTraffic(), async () => {
      const direct = <A, E, R>(effect: Effect.Effect<A, E, R>) => effect;

      await Effect.runPromise(
        Effect.gen(function* () {
          for (const supplier of HTP_SUPPLIERS) {
            const fiber = yield* Effect.fork(
              Effect.either(fetchHtpPage(htpStoreUrl(supplier), direct)),
            );
            yield* TestClock.adjust("4 seconds");
            yield* Fiber.join(fiber);
          }
        }).pipe(Effect.provide(TestContext.TestContext)),
      );

      for (const url of [
        PICKAPARTVA_CATALOG,
        pickapartvaSearchHref("2026-11-20"),
        pickapartvaSearchHref("2026-11-20", "TT87", "FORD"),
        pickapartvaSearchHref("2026-11-20", "UU81"),
      ]) {
        if (url === null) throw new Error("Invalid fixture search");
        await Effect.runPromise(
          Effect.either(fetchPickapartvaPage(url, direct)),
        );
      }

      const census = vinplusCensus();
      for (const [index, tenant] of VINPLUS_TENANTS.entries()) {
        const bodies = census[index];
        if (!bodies) throw new Error("Missing VinPlus tenant archive");
        for (const length of [0, 1, 2, 3]) {
          const progress = inspectVinplusEvidence(
            tenant,
            bodies.slice(0, length),
          );
          if (progress.kind !== "pending")
            throw new Error("Expected an active tenant control");
          await Effect.runPromise(
            Effect.either(readVinplusControl(progress.control, direct)),
          );
        }
      }
      await Effect.runPromise(
        Effect.either(
          readVinplusControl(
            {
              url: VINPLUS_API + "/api/vehicle-groups",
              body: null,
              mime: "application/json",
            },
            direct,
          ),
        ),
      );

      const record = cars4partsTestRecord("mazda3");
      const opening = cars4partsTestPage([record]);
      const code = cars4partsLeafYard([opening], record.destination);
      await Effect.runPromise(
        Effect.either(readCars4PartsPage(record.destination, direct, code)),
      );
      const conflicting = cars4partsTestPage([
        { ...record, branches: ["Unverified location"] },
      ]);
      expect(
        cars4partsLeafYard([opening, conflicting], record.destination),
      ).toBeUndefined();
    });
    expect(labels).toEqual([
      ...HTP_SUPPLIERS.map((supplier) => supplier.yard.code),
      undefined,
      undefined,
      "TT87",
      "UU81",
      ...VINPLUS_TENANTS.flatMap(({ yard }) =>
        Array<string>(4).fill(yard.code),
      ),
      undefined,
      "heyworth",
    ]);
  } finally {
    globalThis.fetch = original;
  }
});
