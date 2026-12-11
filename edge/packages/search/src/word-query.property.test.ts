import { expect, test } from "bun:test";
import * as fc from "fast-check";
import { wordQuery } from "./word-query.ts";

test("word matching preserves the exact token and only its eligible one-character deletions", () => {
  const term = fc.stringMatching(/^[a-z0-9]{1,24}$/u);
  fc.assert(
    fc.property(term, fc.boolean(), (text, prefix) => {
      const suffix = prefix ? ":*" : "";
      const variants = new Set([text + suffix]);

      if (text.length >= 3 && /[a-z]/u.test(text)) {
        for (let i = 0; i < text.length; i++)
          variants.add(text.substring(0, i) + text.substring(i + 1) + suffix);
      }

      const actual = wordQuery(text, prefix);
      expect(actual.exact).toBe(text + suffix);
      expect(new Set(actual.all.replace(/[()]/gu, "").split(" | "))).toEqual(variants);
    }),
    { numRuns: 200, seed: 665104 },
  );
});
