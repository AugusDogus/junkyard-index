import assert from "node:assert/strict";
import { Effect } from "effect";
import { collectHollanderPage, validateHollanderPage } from "../src/hollanderstores/census-page.ts";
import { HOLLANDER_YARDS } from "../src/hollanderstores/yards.ts";
import type { HollanderBasicYard } from "../src/hollanderstores/placement.ts";

export function parseHollanderCard(code: HollanderBasicYard, html: string) {
  return Effect.gen(function* () {
    const yard = HOLLANDER_YARDS.find((yard) => yard.code === code);
    assert.ok(yard);

    const card = yield* collectHollanderPage(yard, async (number) => {
      assert.equal(number, 1);

      return html;
    });

    yield* Effect.try(() => validateHollanderPage(yard, card));

    return card;
  });
}
