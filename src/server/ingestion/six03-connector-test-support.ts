import type { Effect } from "effect";
import { ModelCensus } from "./model-census";
import { Six03Cursor, type Six03Progress } from "./six03-cursor";
import {
  parseSix03Catalog,
  parseSix03Contact,
  parseSix03Detail,
} from "./six03-parser";
import { six03PendingPosts } from "./six03-snapshot";
import { six03FixtureDetail, six03NativeFixtures } from "./six03-test-fixtures";
import {
  SIX03_CATALOG,
  SIX03_CONTACT,
  SIX03_ORIGIN,
} from "./six03-yard-metadata";

export const original = globalThis.fetch;
export const gate = <A, E, R>(request: Effect.Effect<A, E, R>) => request;
export const fixtures = six03NativeFixtures();
export const documents = new Map(
  fixtures.details.map(([path, html]) => [SIX03_ORIGIN + path, html]),
);
documents.set(SIX03_CATALOG, fixtures.catalog);
documents.set(SIX03_CONTACT, fixtures.contact);

export function serve(
  transform: (url: string, html: string, ordinal: number) => string = (
    _url,
    html,
  ) => html,
) {
  const requests: string[] = [];
  globalThis.fetch = Object.assign(
    async (input: string | URL | Request, init?: RequestInit) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.href
            : input.url;
      const html = documents.get(url);
      if (!html) throw new Error("Unexpected native GET " + url);
      if (init?.method !== "GET" || init.redirect !== "manual")
        throw new Error("Unexpected source request contract");
      requests.push(url);
      return new Response(transform(url, html, requests.length), {
        headers: { "content-type": "text/html" },
      });
    },
    { preconnect: original.preconnect },
  );
  return requests;
}

let cachedClosing: Six03Progress | undefined;
export function closingState(): Six03Progress {
  if (cachedClosing) return cachedClosing;
  const catalog = parseSix03Catalog(fixtures.catalog);
  const details = six03PendingPosts(catalog).map((post) =>
    parseSix03Detail(six03FixtureDetail(post[0]), post),
  );
  cachedClosing = Six03Cursor.checkpoint({
    ...Six03Cursor.initial,
    phase: "closing",
    contact: parseSix03Contact(fixtures.contact),
    catalog,
    details,
    requests: details.length + 2,
    day: ModelCensus.day(Date.parse("2026-11-22")),
  });
  return cachedClosing;
}
