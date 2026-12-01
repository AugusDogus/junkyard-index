import assert from "node:assert/strict";
import test from "node:test";
import { comparePypSample } from "./pyp-sample-judge.mjs";

const expected = {
  yards: [{ code: "yard" }],
  vehicles: [
    { row: "synthetic", space: null },
    { row: null, space: null },
  ],
};
test("matching sample establishes only the fields included in the retained records", () => {
  const r = comparePypSample(expected, structuredClone(expected));
  assert.equal(r.differences, 0);
  assert.equal(r.vehicleFieldsCompared, 4);
  assert.equal(r.yardFieldsCompared, 1);
  assert.equal(r.completeFilterPages, 0);
  assert.equal(r.completeYardCensuses, 0);
  assert.equal(r.acceptedDailyRuns, 0);
});
test("held differences cover ordering, field presence, extra/missing vehicles and yard identity", () => {
  for (const mutate of [
    (a) => a.vehicles.reverse(),
    (a) => {
      delete a.vehicles[1].space;
    },
    (a) => a.vehicles.pop(),
    (a) => a.vehicles.push({ row: "unrecorded", space: null }),
    (a) => {
      a.yards[0].code = "other";
    },
  ]) {
    const changed = structuredClone(expected);
    mutate(changed);
    const r = comparePypSample(expected, changed);
    assert.ok(r.differences > 0);
    assert.doesNotMatch(JSON.stringify(r), /synthetic|unrecorded|other/);
  }
});
