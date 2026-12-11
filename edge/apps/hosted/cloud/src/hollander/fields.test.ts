import { expect, test } from "bun:test";
import { censusDigest } from "@junkyard-index/crawlers/bristol-archive";
import { digestBytes } from "@junkyard-index/crawlers/hollander-archive";
import { HOLLANDER_YARDS } from "@junkyard-index/crawlers/hollander-yards";
import { checkPublicationFields, hollanderFieldDigest } from "./fields.ts";

test("requires every published vehicle field, yard and protected identity before closure", () => {
  const [published, ...preserved] = HOLLANDER_YARDS;
  const second = { vin: "two", stockNumber: "fixed" };
  const rows = [{ vin: "one", stockNumber: null }, second];
  const vins = ["protected"];

  const bytes = Buffer.from(
    JSON.stringify({
      yards: HOLLANDER_YARDS.map((yard) => ({
        code: yard.code,
        count: yard === published ? rows.length : 0,
        metadata: censusDigest(yard),
        vehicles: hollanderFieldDigest(yard === published ? rows : []),
      })),
      observedVins: censusDigest(vins),
    }),
  );

  const fields = checkPublicationFields(bytes, digestBytes(bytes));
  expect(() => fields.yard(published.code, rows.toReversed())).toThrow("vehicle fields");
  expect(() => fields.yard(published.code, [{ vin: "one" }, second])).toThrow("vehicle fields");
  expect(() =>
    fields.close(
      vins,
      preserved.map((y) => y.code),
    ),
  ).toThrow("preserved");
  fields.yard(published.code, rows);
  expect(() =>
    fields.close(
      [],
      preserved.map((y) => y.code),
    ),
  ).toThrow("protected");
  expect(() =>
    fields.close(
      vins,
      preserved.map((y) => y.code),
    ),
  ).not.toThrow();
});
