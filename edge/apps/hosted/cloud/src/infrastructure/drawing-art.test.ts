import type { Art } from "@junkyard-index/marketing/stand-in/page-art";
import { expect, test } from "bun:test";
import { Effect } from "effect";
import { drawingsHeader, withSearchArt } from "./drawing-art.ts";
import type { SerializedResponse } from "./rpc-http.ts";

const origin = new URL("https://junkyardindex.com/search");

const response = (needed?: string): SerializedResponse => ({
  status: 200,
  statusText: "",
  headers: [
    ["content-type", "application/json"],
    ["content-length", "12"],
    ...(needed === undefined ? [] : ([[drawingsHeader, needed]] as const)),
  ],
  body: new TextEncoder().encode('{"nbHits":1}'),
});

const read = (wire: SerializedResponse) =>
  JSON.parse(new TextDecoder().decode(wire.body ?? undefined));

function site(files: Readonly<Record<string, string>>) {
  const asked: string[] = [];

  return {
    asked,
    fetch: (request: Request) => {
      const { pathname } = new URL(request.url);
      asked.push(pathname);
      const file = files[pathname];

      return Promise.resolve(new Response(file ?? "", { status: file === undefined ? 404 : 200 }));
    },
  };
}

test("a search page without drawings is passed on as it is", async () => {
  const assets = site({});
  const result = await Effect.runPromise(withSearchArt(response(), assets, origin));

  expect({ ...result, headers: [...result.headers] }).toMatchObject({
    status: 200,
    headers: [...response().headers],
  });
  expect(read(result)).toEqual({ nbHits: 1 });
  expect(assets.asked).toEqual([]);
});

test("a search page gets the art it needs and loses the list", async () => {
  const cache = new Map<string, Art>();

  const assets = site({
    "/build-data/drawings/base.json": '{"base":"<b/>","suv":"<s/>","van":"<v/>"}',
    "/build-data/drawings/testmake.json": '{"testmake_a-1":"<a/>"}',
  });

  const result = await Effect.runPromise(
    withSearchArt(response("testmake_a-1:suv,suv"), assets, origin, cache),
  );

  expect(read(result)).toEqual({
    nbHits: 1,
    art: { base: "<b/>", "testmake_a-1": "<a/>", suv: "<s/>" },
  });
  expect(result.headers).toEqual([["content-type", "application/json"]]);

  // The files are read once.
  expect(cache.get("base")?.base).toBe("<b/>");
  await Effect.runPromise(withSearchArt(response("testmake_a-1:suv"), assets, origin, cache));
  expect(assets.asked).toHaveLength(2);
});
