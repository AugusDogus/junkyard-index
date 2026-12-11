import { expect, test } from "bun:test";
import { IngestionSource } from "./source.ts";
import { catalogVisibility } from "./source-visibility.ts";

test("an outage holds expired inventory while owner hides and accepted publication dates survive", () => {
  const now = Date.UTC(2026, 10, 30);

  const fresh = IngestionSource.literals.map((source) => ({
    source,
    publishedAt: source === "row52" ? now - 8 * 86_400_000 : now,
  }));

  expect(catalogVisibility(now, fresh, ["pyp"]).hidden).toEqual(new Set(["pyp", "row52"]));
  expect(catalogVisibility(now, [{ source: "brandywine", publishedAt: now }], ["pyp"])).toEqual({
    hidden: new Set(["pyp"]),
    latest: null,
  });
});
