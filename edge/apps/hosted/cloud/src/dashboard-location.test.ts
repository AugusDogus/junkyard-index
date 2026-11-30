import { expect, test } from "bun:test";
import { Effect } from "effect";
import { HttpServerResponse } from "effect/http";
import { applyAutomaticOrigin, lookupZip, readEdgeLocation } from "./dashboard-location.ts";

test("automatic nearby searches use the edge origin only by opt-in", () => {
  const raw = new URL(
    "https://dashboard.invalid/api/dashboard/search?q=Audi%20Q5&yardTypes%5b%5d=all",
  );

  const before = raw.href;
  applyAutomaticOrigin(raw.searchParams, readEdgeLocation({}));
  expect(raw.href).toBe(before);
  const source = { cf: { latitude: "41", longitude: "-93" } };

  for (const raw of ["sort=distance", "radius=25"]) {
    const yes = new URLSearchParams(raw + "&autoLocation=1");
    applyAutomaticOrigin(yes, readEdgeLocation(source));
    expect([yes.get("lat"), yes.get("lng"), yes.has("autoLocation")]).toEqual(["41", "-93", false]);
    const no = new URLSearchParams(raw);
    applyAutomaticOrigin(no, readEdgeLocation(source));
    expect(no.has("lat")).toBe(false);
  }

  for (const [raw, cf] of [
    ["q=audi", source],
    ["sort=distance", { cf: { latitude: "91", longitude: "-93" } }],
  ] as const) {
    const params = new URLSearchParams(raw + "&autoLocation=1");
    applyAutomaticOrigin(params, readEdgeLocation(cf));
    expect(params.has("lat")).toBe(false);
  }

  const explicit = new URLSearchParams("sort=distance&lat=0&lng=0&autoLocation=1");
  applyAutomaticOrigin(explicit, readEdgeLocation(source));
  expect(explicit.toString()).toBe("sort=distance&lat=0&lng=0");
});

test("ZIP lookups validate US coordinates, propagate lookup failures and return private responses", async () => {
  const place = {
    "place name": "San Francisco",
    "state abbreviation": "CA",
    latitude: "37.75",
    longitude: "-122.42",
  };

  const resolve = async (zip: string, response: Response) => {
    const calls: URL[] = [];

    const reply = await Effect.runPromise(
      lookupZip(zip, async (url, init) => {
        expect(init.redirect).toBe("manual");
        calls.push(url);

        return response;
      }),
    );

    expect(reply.headers["cache-control"]).toBe("private, no-store");

    return { response: HttpServerResponse.toWeb(reply), calls };
  };

  const found = await resolve("94110", Response.json({ places: [place] }));
  expect(found.calls.map(String)).toEqual(["https://api.zippopotam.us/us/94110"]);
  expect(await found.response.json()).toEqual({
    lat: 37.75,
    lng: -122.42,
    label: "San Francisco, CA",
  });
  const invalid = await resolve("12", Response.json({}));
  expect(invalid.calls).toEqual([]);
  expect(invalid.response.status).toBe(400);
  expect((await resolve("99999", new Response(null, { status: 404 }))).response.status).toBe(400);
  expect((await resolve("99999", new Response(null, { status: 429 }))).response.status).toBe(503);

  for (const status of [301, 302, 303, 307, 308]) {
    const redirected = await resolve(
      "94110",
      new Response(null, { status, headers: { location: "https://example.invalid/us/94110" } }),
    );

    expect(redirected.response.status).toBe(503);
    expect(redirected.calls.map(String)).toEqual(["https://api.zippopotam.us/us/94110"]);
  }

  expect(
    (await resolve("94110", Response.json({ places: [{ ...place, latitude: "99" }] }))).response
      .status,
  ).toBe(503);
});
