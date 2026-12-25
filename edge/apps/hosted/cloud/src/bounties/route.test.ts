import { describe, expect, test } from "bun:test";
import { parseBountiesPreloadFilter } from "./route.ts";

describe("parseBountiesPreloadFilter", () => {
  test("ignores state prefill when opening the puller profile dialog", () => {
    const filter = parseBountiesPreloadFilter(
      new URLSearchParams({
        action: "become-puller",
        yard: "PICK-n-PULL Portland South",
        city: "Portland",
        state: "OR",
      }),
    );

    expect(filter).toEqual({
      status: "open",
      state: undefined,
      make: undefined,
      q: undefined,
      mine: false,
    });
  });

  test("ignores make prefill when opening the post-bounty dialog", () => {
    const viaAction = parseBountiesPreloadFilter(
      new URLSearchParams({
        action: "post",
        year: "2018",
        make: "Ford",
        model: "F-150",
        yard: "Pick-n-Pull San Antonio",
      }),
    );

    const viaNew = parseBountiesPreloadFilter(
      new URLSearchParams({
        new: "1",
        make: "Honda",
      }),
    );

    expect(viaAction.make).toBeUndefined();
    expect(viaNew.make).toBeUndefined();
  });

  test("preserves direct board filter query parameters when not in a prefill action", () => {
    const filter = parseBountiesPreloadFilter(
      new URLSearchParams({
        status: "all",
        state: "TX",
        make: "Ford",
        q: "headlight",
        mine: "1",
      }),
    );

    expect(filter).toEqual({
      status: "all",
      state: "TX",
      make: "Ford",
      q: "headlight",
      mine: true,
    });
  });

  test("carries the linked bounty, and ignores one that is not an id", () => {
    const id = "550e8400-e29b-41d4-a716-446655440000";
    const filter = (bounty: string) => parseBountiesPreloadFilter(new URLSearchParams({ bounty }));

    expect(filter(id)).toMatchObject({ status: "open", bounty: id });
    expect(filter("nope").bounty).toBeUndefined();
  });
});
