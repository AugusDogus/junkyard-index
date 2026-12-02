import { expect, test } from "bun:test";
import { isPullapartRequest, pullapartRequest } from "./request.ts";

test("describes the native URL, method, headers, body and publishing yard for each endpoint", () => {
  const key = { locID: 31, ticketID: 510, lineID: 2 };
  const accept = { Accept: "application/json" };

  const requests = [
    [
      pullapartRequest.locations(),
      "https://externalinterchangeservice.pullapart.com/interchange/GetLocations",
      null,
    ],
    [pullapartRequest.geo(" 30301-0001"), "https://api.zippopotam.us/us/30301", null],
    [
      pullapartRequest.makes(31),
      "https://inventoryservice.pullapart.com/Make/OnYard?locations=31",
      "31",
    ],
    [
      pullapartRequest.detail(key),
      "https://inventoryservice.pullapart.com/VehicleExtendedInfo/31/510/2",
      "31",
    ],
    [
      pullapartRequest.image(key),
      "https://imageservice.pullapart.com/img/retrieveimage/?locID=31&ticketID=510&lineID=2&programID=35&imageIndex=1",
      "31",
    ],
  ] as const;

  for (const [request, url, yard] of requests) {
    expect(request).toMatchObject({ url, yard, method: "GET", headers: accept });
    expect(request.body).toBeUndefined();
    expect(isPullapartRequest(request)).toBe(true);
  }

  const search = pullapartRequest.search(31, 8);
  expect(search).toEqual({
    kind: "search",
    locationId: 31,
    makeId: 8,
    method: "POST",
    yard: "31",
    headers: { ...accept, "Content-Type": "application/json" },
    url: "https://inventoryservice.pullapart.com/Vehicle/Search",
    body: '{"Locations":[31],"MakeID":8,"Models":[],"Years":[]}',
  });
  expect(isPullapartRequest(search)).toBe(true);
});

test("accepts only a complete descriptor rebuilt from valid source IDs", () => {
  const original = pullapartRequest.search(31, 8);

  for (const candidate of [
    { ...original, method: "GET" },
    { ...original, body: '{"MakeID":8}' },
    { ...original, yard: null },
    { ...original, headers: { Accept: "*/*" } },
    { ...original, makeId: 9 },
    { ...original, url: original.url.replace("https:", "http:") },
    { ...original, followRedirects: true },
    pullapartRequest.makes(-1),
    pullapartRequest.search(2.5, 1),
    pullapartRequest.geo("3/../"),
    { ...pullapartRequest.image({ locID: 1, ticketID: 2, lineID: 3 }), kind: "detail" },
    { ...pullapartRequest.geo("01234"), url: "https://example.invalid/" },
    null,
  ])
    expect(isPullapartRequest(candidate)).toBe(false);
});

test("mutating an issued request cannot redefine the canonical headers", () => {
  const request = pullapartRequest.makes(31);
  Object.assign(request.headers, { Accept: "*/*" });

  expect(isPullapartRequest(request)).toBe(false);
  expect(pullapartRequest.makes(31).headers).toEqual({ Accept: "application/json" });
});
