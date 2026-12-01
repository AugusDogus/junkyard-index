import { expect, test } from "bun:test";
import { Effect } from "effect";
import {
  context,
  hits,
  page,
  sourceHits,
  source,
  candidate,
  fixedGoldenFixture as captures,
} from "./search-release-golden-fixture.ts";
import { workerVersion } from "./candidate-witness-fixture.ts";
import { evaluateSearchGoldens, type SearchReleaseGoldenInput } from "./search-release-golden.ts";

test("accepts proven primary ranking peers and catches a missing eligible VIN", async () => {
  const judge = (input: SearchReleaseGoldenInput) =>
    Effect.runPromise(evaluateSearchGoldens(input, [workerVersion]));

  expect(await judge(captures())).toMatchObject({ passed: 1, failed: 0, unknown: 0 });
  const other = { objectID: "1FTPW14596K123458", source: "row52" };
  expect(
    await judge(
      captures(source, [
        { ...candidate, responseBody: JSON.stringify({ nbHits: 2, hits: [hits[0], other] }) },
      ]),
    ),
  ).toMatchObject({ failed: 1 });

  const first = sourceHits[0],
    second = sourceHits[1];

  if (!first || !second) throw Error("Missing fixture VIN.");
  const ranked = { ...page, hits: [{ ...first, availableDateTs: 124 }, second] };
  expect(await judge(captures({ ...source, responseBody: JSON.stringify(ranked) }))).toMatchObject({
    failed: 1,
  });
});

test("preserves unknown for missing masters, historical clocks, grants, and unmeasured buyers", async () => {
  expect(await Effect.runPromise(evaluateSearchGoldens(undefined, []))).toMatchObject({
    unknown: 1,
    passed: 0,
  });

  const cases = [
    captures(source, []),
    captures(source, [candidate, candidate]),
    captures(source, [{ ...candidate, capturedAt: "2026-11-30T11:59:59.999Z" }]),
    captures(source, [{ ...candidate, access: { ...context.access, visitor: "signed-in" } }]),
    captures(source, [candidate], { ray: "abcdef0123456789" }),
    captures({ ...source, responseBody: "<html/>" }),
    captures({ ...source, responseBody: JSON.stringify({ ...page, exhaustiveNbHits: false }) }),
  ];

  for (const files of cases)
    expect(await Effect.runPromise(evaluateSearchGoldens(files, [workerVersion]))).toMatchObject({
      unknown: 1,
      passed: 0,
    });
  expect(await Effect.runPromise(evaluateSearchGoldens(captures(), []))).toMatchObject({
    unknown: 1,
    passed: 0,
  });
  const valid = captures();
  await expect(
    Effect.runPromise(
      evaluateSearchGoldens(
        { ...valid, legacy: { ...valid.legacy, bytes: valid.legacy.bytes + " " } },
        [workerVersion],
      ),
    ),
  ).rejects.toThrow("fingerprint");
});

test("requires the recorded buyer tier and the approved version from the matched invocation", async () => {
  const judge = (input: SearchReleaseGoldenInput) =>
    Effect.runPromise(evaluateSearchGoldens(input, [workerVersion]));

  const different = "00000000-0000-4000-8000-000000000001";
  expect((await judge(captures(source, [candidate], { tier: "full" }))).rows[0]).toMatchObject({
    state: "unknown",
    reason: "uncorroborated-worker-request-or-invocation",
  });
  expect(
    (await judge(captures(source, [candidate], { version: different }))).rows[0],
  ).toMatchObject({
    state: "unknown",
    reason: "unapproved-candidate-worker",
    workerVersion: different,
  });
});
