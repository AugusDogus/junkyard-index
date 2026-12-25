import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { brotliDecompressSync, gunzipSync } from "node:zlib";
import { Effect, Either, Fiber, TestClock, TestContext } from "effect";
import { fetchAviationPage } from "./aviation-client";
import { AVIATION_MAKES } from "./aviation-yard-metadata";
import { fetchChazPage } from "./chaz-client";
import { CHAZ_MAKES } from "./chaz-yard-metadata";
import { fetchDutchersPage } from "./dutchers-client";
import { DUTCHERS_STORE_REF } from "./dutchers-yard-metadata";
import { htpListingUrl } from "./heavytruckparts-yard-metadata";
import {
  ingestionValidation,
  validationRejection,
  validationRejectionKind,
} from "./ingestion-validation";
import { readBoundedResponseText } from "./ipullupull-response-text";
import { BodyCheck, type BodyExpectation } from "./provider-body";
import { ProviderFailure } from "./provider-failure";
import { fetchWeberbrothersPage } from "./weberbrothers-client";
import { WEBERBROTHERS_CATALOG } from "./weberbrothers-yard-metadata";

const root = import.meta.dir;
const walk = (dir: string): string[] =>
  readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? walk(path) : [path];
  });
const decompress = (path: string) => {
  const raw = readFileSync(path);
  return (
    path.endsWith(".gz")
      ? gunzipSync(raw)
      : path.endsWith(".br")
        ? brotliDecompressSync(raw)
        : raw
  ).toString("utf8");
};

/** What each saved HTML fixture is, by path prefix (longest match wins). */
const DECLARED: readonly (readonly [string, BodyExpectation])[] = [
  ["alln1-test-fixtures/", "document"],
  ["aviation-test-fixtures/", "document"],
  ["beavers-test-fixtures/", "document"],
  ["bigtruckpage-test-fixtures/", "document"],
  ["cars4parts-test-fixtures/", "document"],
  // admin-ajax result markup (`cars4parts-html.ts` reads it as a fragment).
  ["cars4parts-test-fixtures/results-page1.html", "fragment"],
  ["cfpickandpay-test-fixtures/", "document"],
  ["chasencars-test-fixtures/", "document"],
  ["ewepullet-test-fixtures/", "document"],
  ["fenix-test-fixtures/", "document"],
  ["fixtures/", "document"],
  ["fixtures/partsgalore-catalog.html", "fragment"],
  ["fixtures/pullnsave-yard-list.html", "fragment"],
  ["fixtures/tap-tearapart-stores.html", "fragment"],
  ["heavytruckparts-test-fixtures/", "document"],
  ["holst-test-fixtures/", "document"],
  ["hollanderstores-test-fixtures/", "document"],
  // sha256-pinned POST text/html fragments, including empty map embeds.
  ["hollanderstores-test-fixtures/batch-2/bobbys-physical.html.gz", "fragment"],
  ["hollanderstores-test-fixtures/batch-2/bobbysauto-map-embed", "fragment"],
  [
    "hollanderstores-test-fixtures/batch-2/davissalvageky-map-embed",
    "fragment",
  ],
  [
    "hollanderstores-test-fixtures/batch-2/macksautoparts-map-embed",
    "fragment",
  ],
  ["hollanderstores-test-fixtures/west-plains/hollander-", "fragment"],
  ["meeks-test-fixtures/", "document"],
  ["midway-test-fixtures/", "document"],
  ["pratt-test-fixtures/", "document"],
  ["pyp-test-fixtures/", "document"],
  ["rightway-test-fixtures/", "document"],
  ["rmmdtp-test-fixtures/", "document"],
  ["route34-test-fixtures/", "document"],
  ["scotts-test-fixtures/", "document"],
  ["six03-test-fixtures/", "document"],
  ["speedys-test-fixtures/", "document"],
  ["weberbrothers-test-fixtures/", "document"],
];
/** Real responses that are not one complete document. Each belongs to a
 * log-only source, where it is only logged. */
const NOT_ONE_DOCUMENT: Readonly<Record<string, string>> = {
  // Paul's location page nests a second <body> inside its product markup.
  "hollanderstores-test-fixtures/pauls/pauls-logansport-location.html.gz":
    "hollanderstores",
};
/** Sources whose bounded reads enforce the document grammar. */
const ENFORCED_FIXTURES = [
  "alln1-",
  "chaz-",
  "heavytruckparts-",
  "midway-",
  "pratt-",
  "scotts-",
  "weberbrothers-",
];

const declared = (path: string) =>
  DECLARED.filter(([prefix]) => path.startsWith(prefix)).sort(
    (a, b) => b[0].length - a[0].length,
  )[0]?.[1];

const htmlFixtures = walk(root)
  .map((path) => relative(root, path))
  .filter((path) => /\.html?(?:\.gz|\.br)?$/.test(path))
  .sort();

describe("every saved HTML fixture meets its declared body expectation", () => {
  test("fixtures are found and each has a declaration", () => {
    expect(htmlFixtures.length).toBeGreaterThan(380);
    expect(htmlFixtures.filter((path) => !declared(path))).toEqual([]);
  });

  test.each(htmlFixtures)("%s", (path) => {
    const expectation = declared(path);
    if (!expectation) throw new Error("Undeclared fixture " + path);
    const text = decompress(join(root, path));
    const result = BodyCheck.verify(
      BodyCheck.enforce(expectation),
      text,
      path,
      null,
    );
    const exception = NOT_ONE_DOCUMENT[path];
    if (exception) {
      expect(result).toBeInstanceOf(ProviderFailure);
      expect(ENFORCED_FIXTURES.some((p) => path.startsWith(p))).toBe(false);
      return;
    }
    expect(result).toBe(text);
    // Log-only inference agrees with the declaration.
    expect(BodyCheck.inferred(text)).toBe(expectation);
  });
});

/** Saved raw documents of enforced sources inside JSON receipts. */
const ENFORCED_RECEIPTS = walk(root)
  .map((path) => relative(root, path))
  .filter(
    (path) =>
      /\.(?:json|jsonl)(?:\.gz|\.br)?$/.test(path) &&
      [
        "allied-",
        "alln1-",
        "cstruck-",
        "dutchers-",
        "heavytruckparts-",
        "jimsimport-",
        "midway-",
        "northwest-",
        "pickapartva-",
        "urgiis-",
      ].some((prefix) => path.startsWith(prefix)),
  )
  .sort();
/** A saved capture that really was cut off: the grammar must refuse it. */
const CUT_OFF_RECEIPTS: Readonly<Record<string, number>> = {
  // heritage-stock-exact (Nov 2026 cap investigation, not a tenant) ends
  // inside its footer script with no closing body or html tag.
  "urgiis-test-fixtures/cap-investigation.json.br": 1,
  // Since 2026-12-05 every heavytruckparts.net SortBy listing stops after its
  // top pagination; the three saved 2026-12-09 responses must stay refused.
  "heavytruckparts-test-fixtures/unsorted-2026-12-09.json.gz": 3,
};
const documentsIn = (text: string) => {
  const found: string[] = [];
  const visit = (value: unknown): void => {
    if (typeof value === "string") {
      if (BodyCheck.opensDocument(value)) found.push(value);
    } else if (Array.isArray(value)) value.forEach(visit);
    else if (value !== null && typeof value === "object")
      Object.values(value).forEach(visit);
  };
  try {
    visit(JSON.parse(text));
  } catch {
    for (const line of text.split("\n"))
      if (line.trim()) visit(JSON.parse(line));
  }
  return found;
};

describe("every saved document in an enforced source's receipts is complete", () => {
  let documents = 0;
  test.each(ENFORCED_RECEIPTS)("%s", (path) => {
    const found = documentsIn(decompress(join(root, path)));
    documents += found.length;
    const incomplete = found.filter(
      (text) => !BodyCheck.documentComplete(text),
    );
    expect(incomplete.length).toBe(CUT_OFF_RECEIPTS[path] ?? 0);
    // Lentini's archive holds thousands of pages and takes over 5 s in CI.
  }, 30_000);
  test("the receipts hold URG IIS, HTP and URG native documents", () => {
    expect(documents).toBeGreaterThan(10_000);
  });
});

const signal = () => new AbortController().signal;
const gzipHtml = (body: string, headers: Record<string, string> = {}) =>
  new Response(body, {
    headers: {
      "content-type": "text/html",
      "content-encoding": "gzip",
      "content-length": "10",
      ...headers,
    },
  });
const unclosed =
  "<!DOCTYPE html><html><head></head><body><table><tr><td>2016 KENWORTH";
const complete = "<!DOCTYPE html><html><head></head><body>ok</body></html>";
const failureOf = async (run: Promise<unknown>) => {
  try {
    await run;
  } catch (error) {
    return error;
  }
  throw new Error("Expected the read to fail");
};

describe("bounded reader body expectation", () => {
  test("a body opening with many comments is classified in linear time", () => {
    // A lazy comment match that may span several comments backtracks
    // exponentially when the body is not a document.
    const comments = "<!--a-->".repeat(40);
    const started = performance.now();
    expect(BodyCheck.opensDocument(comments + "<div>")).toBe(false);
    expect(BodyCheck.opensDocument(comments + "<!doctype html>")).toBe(true);
    expect(performance.now() - started).toBeLessThan(100);
  });

  test("gzip-encoded unclosed document gives truncated", async () => {
    const error = await failureOf(
      readBoundedResponseText(
        gzipHtml(unclosed),
        "HTP inventory",
        signal(),
        1024,
        "utf-8-fatal",
        BodyCheck.enforce("document"),
      ),
    );
    expect(error).toBeInstanceOf(ProviderFailure);
    if (!(error instanceof ProviderFailure)) return;
    expect(error.fault).toEqual({
      kind: "truncated",
      evidence: "unclosed-document",
      receivedBytes: Buffer.byteLength(unclosed),
      closesHtml: false,
    });
    expect(error.message).toContain("ended before </html>");
    // A step retry, never a validation rejection.
    expect(validationRejectionKind(error)).toBeNull();
  });

  test("a complete gzip document, a fragment and text are returned", async () => {
    for (const [body, expectation] of [
      [complete, "document"],
      ["<div>partial", "fragment"],
      ['{"rows":[', "text"],
    ] as const)
      expect(
        await readBoundedResponseText(
          gzipHtml(body),
          "page",
          signal(),
          1024,
          "utf-8-fatal",
          BodyCheck.enforce(expectation),
        ),
      ).toBe(body);
  });

  test("a document with a second body or trailing markup is not complete", () => {
    for (const body of [
      "<html><body></body><body></body></html>",
      "<html><body></body></html><div>",
      "<html><body><script>var a = '</body></html>",
      "<html><body><!-- cut",
    ])
      expect(BodyCheck.documentComplete(body)).toBe(false);
    expect(
      BodyCheck.documentComplete(
        "\uFEFF<!-- a --><!doctype html><html><body><script>x</script></body></html>\n<!-- cache 1 ms -->",
      ),
    ).toBe(true);
  });

  test("oversize is checked before the grammar and ends an enforced attempt", async () => {
    const body = unclosed + "x".repeat(64);
    const enforced = await failureOf(
      readBoundedResponseText(
        gzipHtml(body),
        "Chaz page",
        signal(),
        32,
        "utf-8-fatal",
        BodyCheck.enforce("document"),
      ),
    );
    expect(enforced).toBeInstanceOf(ProviderFailure);
    if (!(enforced instanceof ProviderFailure)) return;
    expect(enforced.kind).toBe("oversize");
    expect(enforced.message).toContain("exceeds 32 bytes");
    // Not step retried: the source fails this attempt and retries later.
    expect(validationRejectionKind(enforced)).toBe("transient");
    const logged = await failureOf(
      readBoundedResponseText(gzipHtml(body), "page", signal(), 32),
    );
    expect(logged).toBeInstanceOf(ProviderFailure);
    // Log-only sources keep step retries, as before.
    expect(validationRejectionKind(logged)).toBeNull();
  });

  test("Content-Length mismatch and invalid UTF-8 are typed provider failures", async () => {
    const short = await failureOf(
      readBoundedResponseText(
        new Response("body", { headers: { "content-length": "9" } }),
        "media page",
        signal(),
        64,
      ),
    );
    expect(short).toBeInstanceOf(ProviderFailure);
    if (short instanceof ProviderFailure)
      expect(short.fault).toEqual({
        kind: "truncated",
        evidence: "content-length",
        receivedBytes: 4,
        declaredLength: "9",
      });
    const malformed = await failureOf(
      readBoundedResponseText(
        new Response(new Uint8Array([0xc3, 0x28])),
        "CSV",
        signal(),
        64,
      ),
    );
    expect(malformed).toBeInstanceOf(ProviderFailure);
    if (malformed instanceof ProviderFailure)
      expect(malformed.kind).toBe("malformed-encoding");
  });

  test("log-only returns an unclosed document and warns with its source and URL", async () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const { body, headers } = gzipHtml(unclosed);
      const response = { body, headers, url: "https://example.com/inventory" };
      expect(
        await readBoundedResponseText(
          response,
          "Example inventory",
          signal(),
          1024,
        ),
      ).toBe(unclosed);
      expect(warn).toHaveBeenCalledTimes(1);
      const [message] = warn.mock.calls[0] ?? [];
      expect(String(message)).toContain("Example inventory");
      expect(String(message)).toContain("https://example.com/inventory");
      // A fragment is never warned about.
      expect(
        await readBoundedResponseText(
          gzipHtml("<option>OGDEN</option>"),
          "TAP stores",
          signal(),
          1024,
        ),
      ).toBe("<option>OGDEN</option>");
      expect(warn).toHaveBeenCalledTimes(1);
    } finally {
      warn.mockRestore();
    }
  });

  test("a provider failure under a deterministic wrapper is never a deterministic rejection", async () => {
    const failure = new ProviderFailure({
      context: "page",
      fault: {
        kind: "truncated",
        evidence: "unclosed-document",
        receivedBytes: 1,
        closesHtml: false,
      },
    });
    const wrapped = validationRejection(new Error("parse", { cause: failure }));
    expect(validationRejectionKind(wrapped)).toBeNull();
    const parsed = await Effect.runPromise(
      Effect.either(
        ingestionValidation({
          try: () => {
            throw failure;
          },
          catch: (cause) => new Error("wrapped", { cause }),
        }),
      ),
    );
    expect(Either.isLeft(parsed)).toBe(true);
    if (Either.isLeft(parsed))
      expect(validationRejectionKind(parsed.left)).toBeNull();
  });
});

const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
});
const serve = (body: string) => {
  let requests = 0;
  globalThis.fetch = Object.assign(
    async () => {
      requests++;
      return gzipHtml(body);
    },
    { preconnect: originalFetch.preconnect },
  );
  return () => requests;
};
const run = <A, E>(effect: Effect.Effect<A, E>) =>
  Effect.runPromise(
    Effect.gen(function* () {
      const fiber = yield* Effect.fork(Effect.either(effect));
      yield* TestClock.adjust("10 minutes");
      return yield* Fiber.join(fiber);
    }).pipe(Effect.provide(TestContext.TestContext)),
  );
const providerFailureIn = (error: unknown): ProviderFailure | null => {
  const seen = new Set<unknown>();
  let current: unknown = error;
  while (typeof current === "object" && current !== null) {
    if (current instanceof ProviderFailure) return current;
    if (seen.has(current) || !("cause" in current)) return null;
    seen.add(current);
    current = current.cause;
  }
  return null;
};
const direct = <A, E, R>(request: Effect.Effect<A, E, R>) => request;

describe("enforced sources fail a gzip-encoded unclosed document as a retried request", () => {
  const sources: readonly (readonly [
    string,
    () => Effect.Effect<string, unknown>,
  ])[] = [
    ["Chaz", () => fetchChazPage(CHAZ_MAKES)],
    [
      "Weber Brothers",
      () => fetchWeberbrothersPage(WEBERBROTHERS_CATALOG, direct),
    ],
    ["Aviation (URG native)", () => fetchAviationPage(AVIATION_MAKES)],
    [
      "Dutchers (HTP family)",
      () => fetchDutchersPage(htpListingUrl(DUTCHERS_STORE_REF, 7), direct),
    ],
  ];
  test.each(sources)("%s", async (_source, read) => {
    serve(unclosed);
    const result = await run(read());
    expect(Either.isLeft(result)).toBe(true);
    if (!Either.isLeft(result)) return;
    expect(providerFailureIn(result.left)?.kind).toBe("truncated");
    expect(validationRejectionKind(result.left)).toBeNull();
    serve(complete);
    expect(await run(read())).toEqual(Either.right(complete));
  });
});
