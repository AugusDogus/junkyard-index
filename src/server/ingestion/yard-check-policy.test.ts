import { describe, expect, test } from "bun:test";
import { YardCheckPolicy } from "./yard-check-policy";

describe("yard check policy", () => {
  test("a live source's chunk reports each yard it emitted vehicles for as fetched", () => {
    expect(
      YardCheckPolicy.chunkReports("pyp", [
        { locationCode: "a" },
        { locationCode: "b" },
        { locationCode: "a" },
      ]),
    ).toEqual([
      { locationCode: "a", outcome: "fetched" },
      { locationCode: "b", outcome: "fetched" },
    ]);
  });

  test("a cursor-derived source's chunk reports nothing itself", () => {
    expect(
      YardCheckPolicy.chunkReports("urgiis", [{ locationCode: "a" }]),
    ).toEqual([]);
  });
});
