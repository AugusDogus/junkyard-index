import { expect, test } from "bun:test";
import { yardPhotoRelayResponse } from "./yard-photo-relay-response";

const SEGMENTS = ["ca22", "images", "26919", "26919_0.jpg"];
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);

type Call = { url: string; userAgent: string | null };

function cdn(response: () => Response | Promise<Response>) {
  const calls: Call[] = [];
  const fetchPhoto = async (input: URL, init: RequestInit) => {
    calls.push({
      url: input.href,
      userAgent: new Headers(init.headers).get("user-agent"),
    });
    return response();
  };
  return { calls, fetchPhoto };
}

test("relays a CDN photo with a User-Agent and long caching", async () => {
  const { calls, fetchPhoto } = cdn(
    () =>
      new Response(JPEG, {
        headers: { "Content-Type": "image/jpeg", "Set-Cookie": "a=1" },
      }),
  );
  const response = await yardPhotoRelayResponse(SEGMENTS, fetchPhoto);
  // The CDN refuses requests without a User-Agent, which is why wsrv fails.
  expect(calls).toEqual([
    {
      url: "https://da8h1v3w8q6n5.cloudfront.net/ca22/images/26919/26919_0.jpg",
      userAgent: "JunkyardIndex/1.0",
    },
  ]);
  expect(response.status).toBe(200);
  expect(new Uint8Array(await response.arrayBuffer())).toEqual(JPEG);
  expect(Object.fromEntries(response.headers)).toEqual({
    "cache-control": "public, max-age=86400, s-maxage=2592000",
    "content-length": String(JPEG.length),
    "content-type": "image/jpeg",
    "x-content-type-options": "nosniff",
  });
});

test("a path that names no CDN photo is a 404 without a fetch", async () => {
  const { calls, fetchPhoto } = cdn(() => new Response(JPEG));
  const response = await yardPhotoRelayResponse(
    ["ca22", "images", "..", "x.jpg"],
    fetchPhoto,
  );
  expect(response.status).toBe(404);
  expect(calls).toEqual([]);
});

test("a missing or non-JPEG CDN answer is a short-lived 404", async () => {
  for (const answer of [
    // S3 answers a photo that is not there with 403.
    new Response("<Error/>", {
      status: 403,
      headers: { "Content-Type": "application/xml" },
    }),
    new Response("<html></html>", { headers: { "Content-Type": "text/html" } }),
    // The bucket is a vendor's; an SVG would run script on our origin.
    new Response("<svg/>", { headers: { "Content-Type": "image/svg+xml" } }),
  ]) {
    const response = await yardPhotoRelayResponse(
      SEGMENTS,
      cdn(() => answer).fetchPhoto,
    );
    expect(response.status).toBe(404);
    expect(response.headers.get("cache-control")).toBe("public, max-age=3600");
  }
});

test("a photo larger than any thumbnail source is refused", async () => {
  const response = await yardPhotoRelayResponse(
    SEGMENTS,
    cdn(
      () =>
        new Response(new Uint8Array(5 * 1024 * 1024 + 1), {
          headers: { "Content-Type": "image/jpeg" },
        }),
    ).fetchPhoto,
  );
  expect(response.status).toBe(404);
});

test("a CDN that cannot be reached is a 502 nothing caches", async () => {
  const response = await yardPhotoRelayResponse(
    SEGMENTS,
    cdn(() => {
      throw new TypeError("fetch failed");
    }).fetchPhoto,
  );
  expect(response.status).toBe(502);
  expect(response.headers.get("cache-control")).toBe("no-store");
});
