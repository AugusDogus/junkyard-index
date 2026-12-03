import { expect, test } from "bun:test";
import { Effect, Redacted } from "effect";
import { HttpServerRequest, HttpServerResponse } from "effect/http";
import { serveBristolArchive } from "./bristol-archive-http.ts";

const token = "a".repeat(64);
const id = "b".repeat(64);
const prefix = "https://archive.example/v1/bristol-archive/";
const path = `receipt/${id}`;
const headers = { authorization: `Bearer ${token}`, "content-type": "application/octet-stream" };

const fixture = () => {
  const objects = new Map<string, Uint8Array>();
  const calls: Array<string> = [];

  const bucket = {
    get: (key: string) =>
      Effect.sync(() => {
        calls.push(`GET ${key}`);
        const bytes = objects.get(key);

        return bytes === undefined ? null : { bytes: () => Effect.succeed(bytes) };
      }),
    put: (key: string, body: ArrayBuffer, options: { onlyIf: { etagDoesNotMatch: "*" } }) =>
      Effect.sync(() => {
        calls.push(`PUT ${key}`);
        expect(options).toEqual({ onlyIf: { etagDoesNotMatch: "*" } });

        if (objects.has(key)) return null;

        objects.set(key, new Uint8Array(body));

        return {};
      }),
  };

  const request = async (route: string, options: RequestInit) => {
    const input = HttpServerRequest.fromWeb(new Request(prefix + route, options));

    const response = await Effect.runPromise(
      serveBristolArchive(input, Redacted.make(token), bucket),
    );

    const web = HttpServerResponse.toWeb(response);
    expect(web.headers.get("cache-control")).toBe("private, no-store");

    return web;
  };

  return { request, calls };
};

test.each(["receipt", "rehearsal", "day"])(
  "creates immutable %s ciphertext and returns the original bytes",
  async (kind) => {
    const { request, calls } = fixture();
    const route = `${kind}/${id}`;
    const body = new Uint8Array(29).fill(19);

    const write = (data: Uint8Array<ArrayBuffer>) =>
      request(route, { method: "PUT", headers, body: data });

    expect((await request(route, { headers })).status).toBe(404);
    expect((await write(body)).status).toBe(201);
    expect((await write(new Uint8Array(30))).status).toBe(412);

    const response = await request(route, { headers });
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("application/octet-stream");
    expect(response.headers.get("content-length")).toBe("29");
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(body);
    const key = `bristol-backups/v2/${route}`;
    expect(calls).toEqual([`GET ${key}`, `PUT ${key}`, `PUT ${key}`, `GET ${key}`]);
  },
);

test("validates credentials, route, verb and media type before storage access", async () => {
  const { request, calls } = fixture();

  for (const authorization of [
    "",
    token,
    `bearer ${token}`,
    `Bearer ${"b".repeat(64)}`,
    `Bearer  ${token}`,
  ]) {
    expect((await request(path, { headers: { authorization } })).status).toBe(401);
  }

  for (const invalid of [
    path + "?a=1",
    path + "?",
    path + "/",
    path + "0",
    path.toUpperCase(),
    "receipt",
    id,
    `foo/${id}`,
    `receipt/%2F${id}`,
    `day/${id.slice(1)}`,
  ]) {
    expect((await request(invalid, { headers })).status).toBe(404);
  }

  for (const method of ["POST", "DELETE", "HEAD", "PATCH"]) {
    expect((await request(path, { method, headers })).status).toBe(405);
  }

  for (const mediaType of [
    "text/plain",
    "application/json",
    "application/octet-stream; charset=utf-8",
    "",
  ]) {
    expect(
      (
        await request(path, {
          method: "PUT",
          headers: { ...headers, "content-type": mediaType },
          body: new Uint8Array(29),
        })
      ).status,
    ).toBe(415);
  }

  expect(calls).toEqual([]);
});

test("counts the bytes before creating an R2 object", async () => {
  const max = 4 * 1024 * 1024;
  const { request, calls } = fixture();

  const put = (body: BodyInit, length?: string) =>
    request(path, {
      method: "PUT",
      body,
      headers: length === undefined ? headers : { ...headers, "content-length": length },
    });

  expect((await put(new Uint8Array(28), "29")).status).toBe(400);
  expect((await put(new Uint8Array(30), "29")).status).toBe(400);

  const oversized = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new Uint8Array(max + 1));
      controller.close();
    },
  });

  expect((await put(oversized, "29")).status).toBe(413);
  expect((await put(new Uint8Array(29), String(max + 1))).status).toBe(413);

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new Uint8Array(max - 1));
      controller.enqueue(new Uint8Array(2));
      controller.close();
    },
  });

  expect((await put(stream)).status).toBe(413);
  expect(calls).toEqual([]);
  expect((await put(new Uint8Array(max))).status).toBe(201);
});

test("returns an empty error response on storage failure", async () => {
  const failed = () => Effect.fail(new Error("internal storage error"));
  const input = HttpServerRequest.fromWeb(new Request(prefix + path, { headers }));

  const response = await Effect.runPromise(
    serveBristolArchive(input, Redacted.make(token), { get: failed, put: failed }),
  );

  const web = HttpServerResponse.toWeb(response);

  expect(web.status).toBe(503);
  expect(await web.text()).toBe("");
});
