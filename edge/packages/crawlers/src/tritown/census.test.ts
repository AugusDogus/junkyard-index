import { expect, test } from "bun:test";
import { Effect, Result } from "effect";
import { runTritownCensus, TritownDocuments, TritownError } from "./census.ts";
import { ordinarySha256 } from "../ordinary-document.ts";
import { tritownPagePath } from "./target.ts";
import { TRITOWN_ORIGIN } from "./yard.ts";

import { directory, pageBody, vin } from "./fixture.test-support.ts";

function crawl(previous: number, corruptOrdinal?: number) {
  const requests: string[] = [];
  let nonce = "aaaaaaaaaa";

  const run = runTritownCensus(previous).pipe(
    Effect.provideService(TritownDocuments, {
      read: (target, ordinal) => {
        expect(ordinal).toBe(requests.length);
        requests.push(target);

        if (ordinal === corruptOrdinal) return Effect.succeed(Uint8Array.of(0xff));

        if (target === TRITOWN_ORIGIN + "/cars/") {
          nonce = ordinal === 0 ? "aaaaaaaaaa" : "bbbbbbbbbb";

          return Effect.succeed(new TextEncoder().encode(directory(nonce)));
        }

        const page = Number(new URL(target).searchParams.get("page"));

        if (target !== TRITOWN_ORIGIN + tritownPagePath(page, nonce))
          return Effect.fail(
            new TritownError({ operation: "test", message: "Unexpected request" }),
          );

        return Effect.succeed(new TextEncoder().encode(pageBody(page, 32)));
      },
    }),
  );

  return { run, requests };
}

test("discovers all pages, refreshes the directory, and seals each chunk's independent VIN membership", async () => {
  const { run, requests } = crawl(160);
  const result = await Effect.runPromise(run);
  expect(result.vehicles).toHaveLength(159);
  expect(result.observedVins).toEqual([vin(1)]);
  expect(result.accounting.recordsProcessed).toBe(160);
  expect(result.accounting.recordsRejected).toBe(1);
  expect(result.evidence.requests).toBe(34);
  expect(requests.filter((u) => u === TRITOWN_ORIGIN + "/cars/")).toHaveLength(2);
  expect(requests[17]).toBe(TRITOWN_ORIGIN + "/cars/");

  const dig = (from: number, to: number, presence: string[]) =>
    ordinarySha256(
      JSON.stringify([
        Array.from({ length: to - from + 1 }, (_, i) =>
          JSON.stringify([vin(from + i), "mount-joy"]),
        ).sort(),
        presence,
      ]),
    );

  expect(result.evidence.checkpoints).toMatchObject([
    { pagesBefore: 0, pagesAfter: 16, snapshotSha256: dig(2, 80, [vin(1)]) },
    { pagesBefore: 16, pagesAfter: 32, snapshotSha256: dig(81, 160, []) },
  ]);
});

test("rejects a terminal census below the incumbent drift floor and stops on invalid native UTF-8", async () => {
  for (const { run } of [crawl(400), crawl(160, 2)]) {
    const result = await Effect.runPromise(Effect.result(run));
    expect(Result.isFailure(result)).toBe(true);
  }
});
