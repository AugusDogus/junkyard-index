import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { Effect, Redacted } from "effect";
import { HttpServerRequest } from "effect/http";
import { receivePypNative } from "./native-ingress.ts";

const key = Redacted.make("f".repeat(64));
const authorization = "Bearer " + Redacted.value(key);
const base = "https://example.test/v1/pyp/2028-02-29/f3ee1d71-a6a1-45d3-8987-d28440f7fb02";
const digest = (body: string | Uint8Array) => createHash("sha256").update(body).digest("hex");

function receiver() {
  const objects = new Map<string, Uint8Array>();
  const calls: string[] = [];

  const archive = {
    createIfAbsent: (path: string, bytes: Uint8Array) =>
      Effect.sync(() => {
        calls.push("put");

        if (!objects.has(path)) objects.set(path, bytes.slice());
      }),
    readIfSize: (path: string, size: number) =>
      Effect.sync(() => {
        calls.push("get");
        const stored = objects.get(path);

        return stored?.byteLength === size ? stored : null;
      }),
  };

  const send = (url: string, init: RequestInit) =>
    Effect.runPromise(
      receivePypNative(HttpServerRequest.fromWeb(new Request(url, init)), key, archive),
    );

  return { objects, calls, send };
}

test("creates and independently verifies native bytes on both the first write and identical replay", async () => {
  const { objects, calls, send } = receiver();
  const body = new Uint8Array([0xff, 0, 0x81]);
  const hash = digest(body);

  for (const kind of ["bodies", "checkpoints"]) {
    const url = base + "/" + kind + "/" + hash;
    const path = new URL(url).pathname.replace("/v1/", "archive/");
    const init = { method: "PUT", headers: { authorization, "content-length": "3" }, body };

    for (let n = 0; n < 2; n++) {
      const result = await send(url, init);
      expect(result.status).toBe(204);
      expect(result.headers.etag).toBe('"' + hash + '"');
      expect(result.headers["cache-control"]).toBe("private, no-store");
    }

    expect(objects.get(path)).toEqual(body);
    // Same size, wrong content. The store retains the original immutable object.
    const conflict = new Uint8Array([1, 2, 3]);
    objects.set(path, conflict);
    expect((await send(url, init)).status).toBe(409);
    expect(objects.get(path)).toEqual(conflict);
  }

  expect(calls).toEqual(Array.from({ length: 6 }, () => ["put", "get"]).flat());
});

test("rejects unauthorized writes and routes outside one source's body and checkpoint prefixes", async () => {
  const { calls, send } = receiver();
  const path = base + "/bodies/" + digest("body");
  const put = { method: "PUT", headers: { authorization }, body: "body" };

  for (const url of [
    path.replace("pyp", "bristol"),
    path.replace("02-29", "02-30"),
    path.replace("a6a1", "A6A1"),
    path.replace("-45d3", "-75d3"),
    path.replace("/bodies/", "/manifest/"),
    path.replace("/bodies/", "/%62odies/"),
    path + "?list=1",
    path + "/extra",
    base + "/bodies",
    base + "/checkpoints/123",
  ])
    expect((await send(url, put)).status).toBe(404);

  for (const method of ["GET", "HEAD", "POST", "DELETE", "PATCH", "OPTIONS"])
    expect((await send(path, { method, headers: { authorization } })).status).toBe(404);

  for (const invalid of ["", "Bearer invalid", "Bearer " + "0".repeat(64)]) {
    const response = await send(path, { ...put, headers: { authorization: invalid } });
    expect(response.status).toBe(401);
    expect(response.headers["cache-control"]).toBe("private, no-store");
    expect(response.headers.etag).toBeUndefined();
  }

  expect(calls).toEqual([]);
});

test("enforces the actual and declared length before any R2 operation, including chunked uploads", async () => {
  const { calls, send } = receiver();
  const url = base + "/checkpoints/" + digest("abc");

  for (const [length, status] of [
    ["0", 400],
    ["2", 400],
    ["4", 400],
    ["1e3", 400],
    ["131073", 413],
  ] as const) {
    const response = await send(url, {
      method: "PUT",
      headers: { authorization, "content-length": length },
      body: "abc",
    });

    expect(response.status).toBe(status);
  }

  expect((await send(url, { method: "PUT", headers: { authorization }, body: "" })).status).toBe(
    400,
  );
  expect((await send(url, { method: "PUT", headers: { authorization }, body: "abd" })).status).toBe(
    400,
  );

  for (const [kind, chunkSize] of [
    ["bodies", 8 * 1024 * 1024],
    ["checkpoints", 128 * 1024],
  ] as const) {
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(chunkSize));
        controller.enqueue(Uint8Array.of(1));
        controller.close();
      },
    });

    const result = await send(base + "/" + kind + "/" + digest("abc"), {
      method: "PUT",
      headers: { authorization },
      body,
    });

    expect(result.status).toBe(413);
  }

  expect(calls).toEqual([]);
});

test("withholds the acknowledgement after an R2 read failure or a missing fresh write", async () => {
  const body = "abc";
  const url = base + "/bodies/" + digest(body);

  for (const result of [Effect.fail("read failed"), Effect.succeed(null)]) {
    const request = HttpServerRequest.fromWeb(
      new Request(url, { method: "PUT", headers: { authorization }, body }),
    );

    const response = await Effect.runPromise(
      receivePypNative(request, key, {
        createIfAbsent: () => Effect.void,
        readIfSize: () => result,
      }),
    );

    expect([503, 409]).toContain(response.status);
    expect(response.headers.etag).toBeUndefined();
  }
});
