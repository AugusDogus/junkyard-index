import { expect, test } from "bun:test";
import { readDocumentApi, renderDocument } from "./document.ts";

const origin = "https://candidate.example";
const request = new Request(origin + "/search?q=audi");

test("the held document read reaches only the search browse endpoint", async () => {
  const requests: Request[] = [];

  const read = readDocumentApi(origin, "test-access", {
    fetch(req) {
      requests.push(req);

      return Promise.resolve(new Response("browse"));
    },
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
  expect(requests).toHaveLength(1);
  expect(requests[0]?.redirect).toBe("manual");
  expect(Array.from(requests[0]?.headers.entries() ?? [])).toEqual([
    ["authorization", "test-access"],
  ]);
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
