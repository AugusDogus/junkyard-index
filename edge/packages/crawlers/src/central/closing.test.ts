import { expect, test } from "bun:test";
import { checkCentralClosing } from "./closing.ts";
import { centralHash, type CentralRecord } from "./records.ts";

const first: CentralRecord = [
  "ABC123",
  "1970",
  "FORD MUSTANG",
  "A",
  "/used-parts/FORD/MUSTANG/A/1970",
  null,
];

const photo: CentralRecord = [first[0], first[1], first[2], first[3], first[4], "A/A_2.jpg"];

const newArrival: CentralRecord = [
  "ABC456",
  first[1],
  first[2],
  "B",
  "/used-parts/FORD/MUSTANG/B/1970",
  null,
];

const page = (...records: CentralRecord[]) => ({ records, hash: centralHash(records) });

test("a surplus closing page can add an arrival and update the photo of an opening donor", () => {
  expect(() => checkCentralClosing(page(first), page(photo, newArrival), 1)).not.toThrow();
  expect(() => checkCentralClosing(page(first), page(photo), 1)).toThrow("at or below");
});

test("a closing page must retain every required identity, including its multiplicity", () => {
  expect(() => checkCentralClosing(page(first, first), page(photo, newArrival), 1)).toThrow(
    "lost or changed",
  );
  expect(() => checkCentralClosing(page(first), page(newArrival, newArrival), 1)).toThrow(
    "lost or changed",
  );
});
