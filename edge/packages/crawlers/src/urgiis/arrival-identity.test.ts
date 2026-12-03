import { expect, test } from "bun:test";
import { adoptModelIdentities } from "./arrival-identity.ts";
import { assessRecord, type UrgiisRecord } from "./record.ts";
import { URGIIS_TENANTS } from "./tenant.ts";

const site = URGIIS_TENANTS.lambert;
const stock = "A27";
const model = { path: "/parts/DODGE/TRUCK/", label: "TRUCK", count: 1 };
const make = { path: "/parts/DODGE/", label: "DODGE", count: 1 };
const modeled = new Set([0]);

function card(makeLabel: string, id = "TEST4027") {
  return {
    stock,
    years: ["1979"],
    titles: [makeLabel + " TRUCK"],
    vins: [id],
    inquiries: [],
    destinations: [site.origin + "/parts/" + makeLabel + "/TRUCK/" + stock + "/1979"],
    image: null,
    date: null,
  } satisfies UrgiisRecord;
}

const modelRow = assessRecord(card("DODGE"), { kind: "model", make, model }, site);

const context = {
  kind: "arrivals",
  modelsByPath: new Map(),
  makeLabels: ["DODGE", "RAM"],
} as const;

const arrival = assessRecord(card("RAM"), context, site);

test("an unambiguous alternate-make arrival takes its model card's identity", () => {
  expect([modelRow.reasons, arrival.reasons]).toEqual([[], []]);
  const [original, alias] = adoptModelIdentities([modelRow, arrival], modeled);
  expect(original).toBe(modelRow);
  expect(alias?.nativeIdentity).toEqual(modelRow.nativeIdentity);
  expect(alias?.destination).toBe(modelRow.destination);
  expect(alias?.record).toBe(arrival.record);
});

test("another VIN on the arrival link or two matching model cards preserve the original claims", () => {
  const other = assessRecord(card("RAM", "TEST4028"), context, site);
  expect(adoptModelIdentities([modelRow, arrival, other], modeled)[1]).toBe(arrival);
  expect(adoptModelIdentities([modelRow, modelRow, arrival], new Set([0, 1]))[2]).toBe(arrival);
});
