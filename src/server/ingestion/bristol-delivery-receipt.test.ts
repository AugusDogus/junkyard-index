import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import {
  bristolReceiptName,
  bristolStepPrefix,
  reconcileBristolDeliveries,
  type BristolReceipt,
} from "./bristol-delivery-receipt";

const prefix = bristolStepPrefix({
  runId: "run-1",
  stepId: "step-1",
  attempt: 1,
});
const invocation = randomUUID();
const id = randomUUID();
const second = randomUUID();
const batch = { id, rows: 2, dispatches: 3 };
const plan: BristolReceipt = { kind: "plan", batches: [batch] };
const delivered: BristolReceipt = {
  kind: "terminal",
  id,
  attempts: ["transport", 204],
};
const item = (value: BristolReceipt, identity = invocation) => ({
  pathname: prefix + identity + "/" + bristolReceiptName(value),
  body: value,
});
const run = (...receipts: ReturnType<typeof item>[]) =>
  reconcileBristolDeliveries([{ prefix, receipts }]);

test("matches each attempt to its planned terminal, including failed deliveries and lost acknowledgements", () => {
  const another = { ...batch, id: second };
  expect(
    run(
      item({ kind: "plan", batches: [batch, another] }),
      item({ kind: "terminal", id: second, attempts: [503, 502] }),
      item(delivered),
    ),
  ).toEqual({ reports: [batch, another], failedReportIds: [second] });
  expect(run(item({ kind: "plan", batches: [] }))).toEqual({
    reports: [],
    failedReportIds: [],
  });
  expect(
    run(item(plan), item({ kind: "terminal", id, attempts: [403] }))
      .failedReportIds,
  ).toEqual([id]);
});

test("rejects missing, duplicate, foreign and impossible evidence", () => {
  for (const receipts of [
    [],
    [item(plan)],
    [item(delivered)],
    [item(plan), item(plan)],
    [item(plan), item(delivered), item(delivered)],
    [item(plan), item(delivered, randomUUID())],
    [item({ ...plan, batches: [batch, batch] }), item(delivered)],
    [item(plan), item({ ...delivered, id: second })],
    [item(plan), item({ ...delivered, attempts: [201, 204] })],
    [item(plan), item({ ...delivered, attempts: [503] })],
    [
      item(plan),
      { ...item(delivered), pathname: prefix + "other/terminal.json" },
    ],
  ]) {
    expect(() => run(...receipts)).toThrow();
  }
  expect(() => reconcileBristolDeliveries([])).toThrow();
  expect(() =>
    reconcileBristolDeliveries(
      [1, 2].map(() => ({
        prefix,
        receipts: [item({ kind: "plan", batches: [] })],
      })),
    ),
  ).toThrow();
});
