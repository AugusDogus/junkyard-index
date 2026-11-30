import { expect, test } from "bun:test";
import { IngestionSource } from "@junkyard-index/inventory/source";
import { Effect } from "effect";
import { hiddenSourcesAt } from "./search-visibility.ts";

const now = 1_790_000_000_000;

const capture = {
  capturedAt: now,
  ownerHidden: ["pyp"] as const,
  publications: IngestionSource.literals.map((source) => ({
    source,
    publishedAt: source === "allied" ? now - 8 * 86_400_000 : now,
  })),
};

test("accepted parallel publications restore stale sources and preserve owner hides", async () => {
  expect(await Effect.runPromise(hiddenSourcesAt(now, capture, []))).toEqual(
    expect.arrayContaining(["pyp", "allied"]),
  );
  expect(
    await Effect.runPromise(
      hiddenSourcesAt(now, capture, [
        { source: "allied", publishedAt: now },
        { source: "pyp", publishedAt: now },
      ]),
    ),
  ).toEqual(["pyp"]);
});

test("expired and future captures fail closed", async () => {
  for (const at of [now - 1, now + 86_400_000])
    expect(await Effect.runPromise(Effect.isFailure(hiddenSourcesAt(at, capture, [])))).toBe(true);
});
