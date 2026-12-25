import { afterEach, expect, spyOn, test } from "bun:test";
import {
  pickersTestInventory,
  pickersTestRecord,
  pickersTestSearch,
} from "./pickers-test-fixtures";
import { run, smallFixture, transport } from "./pickers-connector-test-support";

afterEach(() => {
  spyOn(globalThis, "fetch").mockRestore();
});

test("tiny data budgets count resume guards and fail at the fixed HTTP ceiling", async () => {
  const records = Array.from({ length: 200 }, (_, index) => ({
    ...pickersTestRecord,
    stock: "STK" + String(100000 + index),
    vin: "1FADP3E23EL" + String(100000 + index),
    model: "MODEL" + String(index).padStart(3, "0"),
  }));
  const native = pickersTestInventory(records, ["FORD"]);
  const queries = records.map((record) => ({
    pair: { make: record.make, model: record.model },
    body: pickersTestSearch([record], {
      make: record.make,
      model: record.model,
    }),
  }));
  const first = queries[0],
    last = queries.at(-1);
  if (!first || !last) throw new Error("Missing finite selector endpoints");
  const mock = transport(undefined, {
    ...smallFixture(),
    native: [{ make: "FORD", opening: native, closing: native }],
    queries,
    firstBookend: first.body,
    lastBookend: last.body,
  });
  await expect(run(1)).rejects.toThrow("512 HTTP requests");
  expect(mock.calls).toHaveLength(512);
}, 120_000);
