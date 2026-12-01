import assert from "node:assert/strict";
import { Effect } from "effect";
import { collectHollanderPage, validateHollanderPage } from "../src/hollanderstores/census-page.ts";
import { HOLLANDER_YARDS } from "../src/hollanderstores/yards.ts";

const target = HOLLANDER_YARDS.find((yard) => yard.code === "strickerauto");

assert.ok(target);

const yard = target;

export function parseStrickerCard(html: string) {
  return Effect.gen(function* () {
    const card = yield* collectHollanderPage(yard, async (number) => {
      assert.equal(number, 1);

      return html;
    });

    yield* Effect.try(() => validateHollanderPage(yard, card));

    return card;
  });
}
