import { expect, test } from "bun:test";
import { Effect } from "effect";
import { comparePublicPages } from "./public-page-comparison.ts";
import { readPublicDocument } from "./public-document.ts";

const head =
  '<title>Search salvage yards</title><meta name="robots" content="noindex, follow"><link rel="canonical" href="https://junkyardindex.com/search">';

const body =
  '<section aria-labelledby="intro"><h1 id="intro">Search inventory</h1><p>Find vehicles.</p></section><section aria-labelledby="browse"><h2 id="browse">Browse inventory</h2><nav aria-labelledby="states"><h3 id="states">By state</h3><a href="/junkyards/ohio">Ohio</a></nav></section><p>Search not loading? <button>Start search</button></p>';

for (const path of ["/search", "/search?q=audi"]) {
  test(`rejects an empty 200 shell and missing browse destination on ${path}`, () => {
    const archive = (document: string) =>
      new Map([
        [
          path,
          {
            status: 200,
            location: null,
            ...Effect.runSync(readPublicDocument(path, head + document)),
          },
        ],
      ]);

    const expected = archive(body);
    expect(comparePublicPages(expected, archive(body)).differences).toEqual([]);

    for (const changed of [
      "",
      body.replace('<a href="/junkyards/ohio">Ohio</a>', ""),
      body.replace('aria-labelledby="states"', ""),
      body.replace("<button>", "<button disabled>"),
      body.replace("h1", "h2"),
      body.replace("Find vehicles.", "Search."),
    ]) {
      expect(comparePublicPages(expected, archive(changed)).differences).toEqual([
        { path, field: "searchShell", count: 1 },
      ]);
    }
  });
}
