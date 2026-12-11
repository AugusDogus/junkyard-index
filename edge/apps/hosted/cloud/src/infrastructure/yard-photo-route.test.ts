import { expect, test } from "bun:test";
import { Effect } from "effect";
import { HttpServerResponse } from "effect/http";
import { serveYardPhoto } from "./yard-photo-route.ts";

const path = "/api/yard-photos/ca22/images/26919/26919_0.jpg";
const jpeg = new Uint8Array([255, 216, 255, 224, 1, 2, 3]);
const maxBytes = 5 * 1024 * 1024;
const jpegHeaders = { "content-type": "image/jpeg" };

const reply = (answer: () => Promise<Response>, candidate = path) =>
  Effect.runPromise(serveYardPhoto(candidate, "GET", answer)).then(HttpServerResponse.toWeb);

test("serves the original JPEG and validates HEAD with an upstream GET", async () => {
  for (const method of ["GET", "HEAD"] as const) {
    const requests: string[] = [];

    const result = await Effect.runPromise(
      serveYardPhoto(path, method, async (url, init) => {
        requests.push(url.href);
        expect(init.method).toBe("GET");
        expect(init.redirect).toBe("manual");
        expect(init.signal).toBeInstanceOf(AbortSignal);
        expect(Object.fromEntries(new Headers(init.headers))).toEqual({
          accept: "image/*",
          "user-agent": "JunkyardIndex/1.0",
        });

        return new Response(jpeg, {
          headers: {
            "content-type": "IMAGE/JPEG ; charset=binary",
            "set-cookie": "fixture=private",
          },
        });
      }),
    );

    const response = HttpServerResponse.toWeb(result);

    expect(requests).toEqual([
      "https://da8h1v3w8q6n5.cloudfront.net/ca22/images/26919/26919_0.jpg",
    ]);
    expect(response.status).toBe(200);
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(
      method === "GET" ? jpeg : new Uint8Array(),
    );
    expect(Object.fromEntries(response.headers)).toEqual({
      "cache-control": "public, max-age=86400, s-maxage=2592000",
      "content-length": String(jpeg.byteLength),
      "content-type": "image/jpeg",
      "x-content-type-options": "nosniff",
    });
  }
});

test("refuses invalid paths before egress and caches refused origin responses for one hour", async () => {
  const unexpected = async () => {
    throw new Error("Invalid request was fetched");
  };

  const invalid = await reply(unexpected, path.replace(".jpg", ".svg"));

  expect(invalid.status).toBe(404);

  for (const rejected of [
    new Response(null, { status: 403 }),
    new Response("<svg/>", { headers: { "content-type": "image/svg+xml" } }),
    new Response(jpeg, { headers: { ...jpegHeaders, "content-length": String(maxBytes + 1) } }),
  ]) {
    const response = await reply(async () => rejected);

    expect(response.status).toBe(404);
    expect(response.headers.get("cache-control")).toBe("public, max-age=3600");
    expect(await response.text()).toBe("");
  }
});

test("accepts exactly five MiB and cancels a stream that exceeds its declared length", async () => {
  const exact = await reply(
    async () => new Response(new Uint8Array(maxBytes), { headers: jpegHeaders }),
  );

  expect((await exact.arrayBuffer()).byteLength).toBe(maxBytes);
  let canceled = false;

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new Uint8Array(maxBytes));
      controller.enqueue(new Uint8Array(1));
    },
    cancel() {
      canceled = true;
    },
  });

  const refused = await reply(
    async () => new Response(stream, { headers: { ...jpegHeaders, "content-length": "1" } }),
  );

  expect(refused.status).toBe(404);
  expect(canceled).toBe(true);
});

test("redirect, fetch, timeout and truncated body failures return an uncached empty 502", async () => {
  for (const failure of [
    async () => Response.redirect("https://other.example"),
    async () => {
      throw new TypeError("network failure");
    },
    async () => {
      throw new DOMException("deadline exceeded", "TimeoutError");
    },
    async () =>
      new Response(
        new ReadableStream({
          start(controller) {
            controller.error(new Error("connection reset"));
          },
        }),
        { headers: jpegHeaders },
      ),
  ]) {
    const response = await reply(failure);

    expect(response.status).toBe(502);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.text()).toBe("");
  }
});
