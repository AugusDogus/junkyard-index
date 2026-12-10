import { expect, test } from "bun:test";
import { Schema } from "effect";
import { Row52VehiclePage } from "./row52-native.ts";

const placeholder = {
  id: 7902037,
  vin: null,
  modelId: null,
  model: null,
  year: 2000,
  locationId: 39,
  row: "",
  slot: null,
  barCodeNumber: "",
  dateAdded: "",
  creationDate: "",
  lastModificationDate: "",
  isActive: true,
  isVisible: true,
  defaultImage: 0,
  color: null,
  engine: null,
  trim: null,
  transmission: null,
};

test("decodes a Row52 page containing both a donor and an active placeholder", () => {
  const donor = {
    ...placeholder,
    id: 1,
    vin: "2MEFM75W4XX703938",
    modelId: 3,
    model: { id: 3, name: "Grand Marquis", makeId: 2, make: { id: 2, name: "Mercury" } },
  };

  const page = { "@odata.context": "test", value: [donor, placeholder] };

  expect(Schema.decodeUnknownSync(Row52VehiclePage)(page).value).toEqual([donor, placeholder]);
});

test("a placeholder with an invalid year still fails the page", () => {
  expect(
    Schema.is(Row52VehiclePage)({
      "@odata.context": "test",
      value: [{ ...placeholder, year: null }],
    }),
  ).toBe(false);
});
