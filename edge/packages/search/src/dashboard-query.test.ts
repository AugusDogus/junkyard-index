import { expect, test } from "bun:test";
import { Effect } from "effect";
import { dashboardQuery } from "./dashboard-query.ts";

test("guest keyword limits apply to the compiled keywords in expressions", async () => {
  const now = 1_790_000_000_000;
  const raw = (q: string) => new URLSearchParams({ q, syntax: "expression" });
  const alternatives = Array.from({ length: 48 }, (_, i) => "alternative" + String(i));
  const query = await Effect.runPromise(dashboardQuery(raw(alternatives.join(" OR ")), now));
  expect(query.keywords.alternatives[0]?.length).toBe(48);
  expect(query.spec.terms.length).toBe(0);
  await expect(
    Effect.runPromise(dashboardQuery(raw(alternatives.join(" AND ")), now)),
  ).rejects.toThrow("512 bytes");
  const short = Array.from({ length: 24 }, () => "a");
  expect(
    (await Effect.runPromise(dashboardQuery(new URLSearchParams({ q: short.join(" ") }), now))).spec
      .terms,
  ).toEqual(short);
});
