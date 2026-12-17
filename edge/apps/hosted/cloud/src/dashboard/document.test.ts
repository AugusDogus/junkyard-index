import { expect, test } from "bun:test";
import { serializedResponseText, serializeRequestInit } from "../infrastructure/rpc-http.ts";
import { readDocumentApi, renderBufferedDocument, renderDocument } from "./document.ts";

const origin = "https://candidate.example";
const request = new Request(origin + "/search?q=audi");

test("the held document read reaches only the search browse endpoint", async () => {
  let reads = 0;

  const read = readDocumentApi(origin, () => {
    reads++;

    return Promise.resolve(new Response("browse"));
  });

  for (const url of [
    "https://other.example/api/dashboard/search-browse",
    "https://name@candidate.example/api/dashboard/search-browse",
    "/internal/search",
    "/api/dashboard/search-browse?q=other",
  ])
    expect((await read(url, { method: "GET" })).status).toBe(404);
  expect((await read("/api/dashboard/search-browse", { method: "POST" })).status).toBe(404);

  const response = await renderDocument(request, read, async () => ({
    async fetch(req, { context }) {
      expect(req.url).toBe(request.url);

      return context.apiFetch("/api/dashboard/search-browse", {
        headers: { cookie: "untrusted", authorization: "other" },
      });
    },
  }));

  expect(await response.text()).toBe("browse");
  expect(reads).toBe(1);
});

test("duplicated SSR read survives streaming and is released on every terminal state", async () => {
  let released = 0,
    copies = 0;

  const held = Object.assign(() => Promise.resolve(new Response("browse")), {
    [Symbol.dispose]() {
      released++;
    },
  });

  const read = Object.assign(() => Promise.resolve(new Response("original")), {
    dup() {
      copies++;

      return held;
    },
  });

  const streamed = await renderDocument(request, read, async () => ({
    fetch: () => Promise.resolve(new Response("stream")),
  }));

  expect(released).toBe(0);
  expect(await streamed.text()).toBe("stream");
  expect(released).toBe(1);
  await renderDocument(request, read, async () => ({
    fetch: () => Promise.resolve(new Response(null, { status: 204 })),
  }));
  expect(released).toBe(2);
  await expect(
    renderDocument(request, read, async () => {
      throw Error("startup");
    }),
  ).rejects.toThrow("startup");
  expect(released).toBe(3);

  const broken = await renderDocument(request, read, async () => ({
    fetch: () =>
      Promise.resolve(
        new Response(
          new ReadableStream({
            pull(c) {
              c.error(Error("broken"));
            },
          }),
        ),
      ),
  }));

  await expect(broken.text()).rejects.toThrow("broken");
  expect(released).toBe(4);
  let cancelled = false;

  const stopped = await renderDocument(request, read, async () => ({
    fetch: () =>
      Promise.resolve(
        new Response(
          new ReadableStream({
            cancel() {
              cancelled = true;
            },
          }),
        ),
      ),
  }));

  await stopped.body?.cancel();
  expect(cancelled).toBeTrue();
  expect(copies).toBe(5);
  expect(released).toBe(5);
});

test("renderBufferedDocument serves preloads locally without RPC stubs and omits body on HEAD", async () => {
  const wire = serializeRequestInit(origin + "/search?q=audi", {
    headers: { accept: "text/html" },
  });

  const rendered = await renderBufferedDocument(
    wire,
    {
      browseJson: '{"makes":["Audi"]}',
      searchJson: '{"total":4}',
      adminJson: '{"ok":true}',
    },
    async () => ({
      async fetch(req, { context }) {
        expect(req.url).toBe(origin + "/search?q=audi");
        expect(req.method).toBe("GET");
        const browse = await context.apiFetch("/api/dashboard/search-browse");
        const search = await context.apiFetch("/api/dashboard/search?q=audi");
        const admin = await context.apiFetch("/api/dashboard/admin");
        const denied = await context.apiFetch("https://other.example/api/dashboard/search-browse");

        expect(denied.status).toBe(404);

        return new Response(`${await browse.text()}|${await search.text()}|${await admin.text()}`, {
          status: 200,
          headers: { "content-type": "text/html; charset=utf-8" },
        });
      },
    }),
  );

  expect(rendered.status).toBe(200);
  expect(rendered.body).toBeInstanceOf(Uint8Array);
  expect(serializedResponseText(rendered)).toBe('{"makes":["Audi"]}|{"total":4}|{"ok":true}');

  // HEAD request invokes SSR with GET for headers, then cancels/omits the streamed body.
  let cancelled = false;

  const headRendered = await renderBufferedDocument(
    serializeRequestInit(origin + "/search", { method: "HEAD" }),
    { browseJson: null },
    async () => ({
      async fetch(req, { context }) {
        expect(req.method).toBe("GET");
        expect((await context.apiFetch("/api/dashboard/search-browse")).status).toBe(503);

        return new Response(
          new ReadableStream({
            cancel() {
              cancelled = true;
            },
          }),
          { status: 200, headers: { "content-type": "text/html; charset=utf-8" } },
        );
      },
    }),
  );

  expect(cancelled).toBeTrue();
  expect(headRendered.body).toBeNull();
  expect(headRendered.status).toBe(200);
});
