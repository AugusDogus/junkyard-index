import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { Effect } from "effect";
import { replayFenixTerminal } from "./census.ts";
import { FENIX_YARD_CODES, FENIX_YARDS } from "./yards.ts";
import type { FenixRecord } from "./wire.ts";

const hash = (text: string) => createHash("sha256").update(text).digest("hex");
const start = Date.UTC(2026, 11, 4, 7);

function fixture(change?: (row: FenixRecord, index: number) => FenixRecord) {
  const entries = FENIX_YARD_CODES.flatMap((yard, yardIndex) =>
    Array.from({ length: 10 }, (_, i) => {
      const n = yardIndex * 10 + i;

      const record = {
        id: String(100 + n),
        datePlacedInYard: "12/04/26",
        make: "FORD",
        model: "Focus",
        year: "2011",
        row: n === 0 ? "hold" : "2",
        vin: String(n + 1).padStart(17, "0"),
        stock: "",
        location: FENIX_YARDS[yard].city + ", " + FENIX_YARDS[yard].state,
        photoUrl: null,
      };

      return { yard, record: change?.(record, n) ?? record };
    }),
  );

  const pages = FENIX_YARD_CODES.flatMap((yard) =>
    (["DESC", "ASC"] as const).map((order) => {
      const records = entries.filter((e) => e.yard === yard).map((e) => e.record);

      if (order === "ASC") records.reverse();

      return {
        yard,
        order,
        page: 1,
        lastPage: 1,
        ids: records.map((r) => r.id),
        hash: hash(JSON.stringify(records)),
      };
    }),
  );

  return {
    phase: "complete",
    entries,
    pages,
    verified: [...FENIX_YARD_CODES],
    checks: pages.flatMap(({ yard, order, page, hash }) => [
      { yard, order, page, hash },
      { yard, order, page, hash },
    ]),
  };
}

function replay(wire: ReturnType<typeof fixture>, digest = hash(JSON.stringify(wire))) {
  return Effect.runPromise(replayFenixTerminal(Buffer.from(JSON.stringify(wire)), digest, start));
}

test("both traversals recover four yards and keep an incomplete donor as presence only", async () => {
  const result = await replay(fixture());
  expect(result.vehicles).toHaveLength(39);
  expect(result.presence).toEqual([{ vin: "00000000000000001", locationCode: "elmira" }]);
  expect([result.raw, result.duplicates, result.rejected]).toEqual([80, 0, 1]);
});

test("digest, page order, yard references and matching control hashes bind the census", async () => {
  await expect(replay(fixture(), "0".repeat(64))).rejects.toThrow("digest");
  const outOfOrder = fixture();
  outOfOrder.pages.reverse();
  await expect(replay(outOfOrder)).rejects.toThrow("traversal");
  const cross = fixture();
  const first = cross.pages.at(0);

  if (!first) throw new Error("Missing fixture page");
  first.ids[0] = "110";
  await expect(replay(cross)).rejects.toThrow("outside its physical yard");
  const check = fixture();
  const tail = check.checks.at(-1);

  if (!tail) throw new Error("Missing fixture control");
  tail.hash = "f".repeat(64);
  await expect(replay(check)).rejects.toThrow("page checks");
  const missing = fixture();
  missing.verified.pop();
  await expect(replay(missing)).rejects.toThrow("schema");
});

test("two details cannot claim the same VIN across yards", async () => {
  await expect(
    replay(fixture((r, n) => (n === 10 ? { ...r, vin: "00000000000000001" } : r))),
  ).rejects.toThrow("more than one native detail");
});
