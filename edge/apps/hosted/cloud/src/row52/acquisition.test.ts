import { expect, test } from "bun:test";
import { Effect } from "effect";
import { acquireRow52Chunk } from "./acquisition.ts";

const first = { afterLocationId: 0, locationIds: [], skip: 0 };

const page = (value: readonly unknown[], count: number) =>
  new TextEncoder().encode(
    JSON.stringify({ "@odata.context": "test", "@odata.count": count, value }),
  );

function location(locationId: number) {
  return {
    locationId,
    code: String(locationId),
    name: "Example",
    address1: "",
    address2: null,
    state: "CA",
    stateAbbreviation: "CA",
    hours: "",
    phone: null,
    city: "",
    zipCode: "",
    latitude: 0,
    longitude: 0,
    webUrl: null,
    logoUrl: null,
    partsPricingUrl: null,
    isParticipating: true,
    isPublishable: true,
  };
}

test("finishes the directory before requesting the allowed group and resumes beyond that group", async () => {
  const offsets: (string | null)[] = [];
  const groups: (readonly string[])[] = [];

  const result = await Effect.runPromise(
    acquireRow52Chunk(first, [2], 1, 5, (request) => {
      const url = new URL(request.url);
      offsets.push(url.searchParams.get("$skip"));

      if (request.kind === "vehicles") {
        groups.push(request.localYards);
        expect(url.searchParams.get("$skip")).toBe("0");
        expect(url.searchParams.get("$filter")).toBe(
          "isActive eq true and (" +
            [1, ...Array.from({ length: 18 }, (_, i) => i + 3)]
              .map((id) => "locationId eq " + id)
              .join(" or ") +
            ")",
        );

        return Effect.succeed(page([], 0));
      }

      const offset = Number(url.searchParams.get("$skip"));
      expect(url.searchParams.has("$count")).toBe(offset === 0);

      return Effect.succeed(
        page(
          Array.from({ length: offset === 0 ? 100 : 1 }, (_, i) => location(i + offset + 1)),
          101,
        ),
      );
    }),
  );

  expect(offsets).toEqual(["0", "100", "0"]);
  expect(groups).toEqual([[1, ...Array.from({ length: 18 }, (_, i) => i + 3)].map(String).sort()]);
  expect(result.parts[0]?.ordinal).toBe(5);
  expect(result.yards).toHaveLength(100);
  expect(result.complete).toBe(false);
  expect(result.after).toEqual({ afterLocationId: 20, locationIds: [], skip: 0 });
});

test("reuses a partially read group when the directory changes and stops on a denied read", async () => {
  const cursor = { afterLocationId: 0, locationIds: [39, 40], skip: 13000 };
  let reads = 0;

  const denial = await Effect.runPromise(
    Effect.flip(
      acquireRow52Chunk(cursor, [], 1, 0, (request) => {
        reads++;

        if (request.kind === "directory") return Effect.succeed(page([location(55)], 1));
        const query = new URL(request.url).searchParams;
        expect(query.get("$skip")).toBe("13000");
        expect(query.get("$count")).toBe("true");
        expect(request.localYards).toEqual(["39", "40"]);

        return Effect.fail("admission denied");
      }),
    ),
  );

  expect(denial).toBe("admission denied");
  expect(reads).toBe(2);
  expect(cursor.skip).toBe(13000);
});

test("an exhausted directory completes without a vehicle request", async () => {
  const result = await Effect.runPromise(
    acquireRow52Chunk(first, [], 1, 0, (request) => {
      expect(request.kind).toBe("directory");

      return Effect.succeed(page([], 0));
    }),
  );

  expect(result.complete).toBe(true);
  expect(result.pages).toBe(0);
  expect(result.parts).toHaveLength(1);
  expect(result.parts[0]?.raw).toBe(0);
});

test("refuses an invalid resume offset before requesting the directory", async () => {
  let reads = 0;

  const failure = await Effect.runPromise(
    Effect.flip(
      acquireRow52Chunk({ afterLocationId: 0, locationIds: [39], skip: 1 }, [], 1, 0, () => {
        reads++;

        return Effect.succeed(page([], 0));
      }),
    ),
  );

  expect(failure.message).toContain("resume offset");
  expect(reads).toBe(0);
});
