import { isDeepStrictEqual } from "node:util";
import type { Browser, BrowserContextOptions } from "playwright-core";
import { Effect, Schema } from "effect";
import { verifyGuestInteractions } from "./guest-interactions.ts";
import { compareAccessibleShell } from "./browser-shell.ts";
import { CaptureFailed } from "./private-capture.ts";
import { readPublicDocument } from "./public-document.ts";
import { comparePublicPages } from "./public-page-comparison.ts";

const Card = Schema.StructWithRest(
  Schema.Struct({
    vin: Schema.NonEmptyString,
    make: Schema.NonEmptyString,
    isMissing: Schema.Boolean,
    yardTypes: Schema.Array(Schema.String),
  }),
  [Schema.JsonObject],
);

export const BrowserProjection = Schema.Struct({ projection: Schema.Array(Card) });

export function recordedGuestPage(records: typeof BrowserProjection.Type, query: string) {
  const eligible = records.projection.filter(
    (card) =>
      !card.isMissing &&
      card.yardTypes.includes("self_service") &&
      (!query || card.make.toLowerCase() === query.toLowerCase()),
  );

  return { nbHits: eligible.length, hits: eligible.slice(0, 24) };
}

const userAgents = {
  crawler: "Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)",
  guest:
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
};

export async function verifyGuest(
  browser: Browser,
  options: BrowserContextOptions,
  origin: string,
  recorded: { path: string; body: string },
  records: typeof BrowserProjection.Type,
  viewer: keyof typeof userAgents,
) {
  const target = new URL(recorded.path, origin);
  const query = target.searchParams.get("q") ?? "";
  const expected = recordedGuestPage(records, query);

  if (!expected.hits.length || (!query && expected.nbHits <= 24))
    throw new CaptureFailed({
      message:
        "The projector capture must contain default results beyond the guest cap and matches for the queried make.",
    });

  const page = await browser.newPage({
    ...options,
    serviceWorkers: "block",
    userAgent: viewer === "crawler" ? userAgents.crawler : (options.userAgent ?? userAgents.guest),
  });

  try {
    const calls: { method: string; query: string; page: string | null }[] = [];
    await page.route("**/*", (route) => {
      const request = route.request();
      const url = new URL(request.url());

      if (url.origin !== origin) return route.abort();

      if (url.pathname === "/api/dashboard/search") {
        const q = url.searchParams.get("q") ?? "";
        calls.push({ method: request.method(), query: q, page: url.searchParams.get("page") });

        return route.fulfill({ json: recordedGuestPage(records, q) });
      }

      if (request.method() !== "GET" || url.pathname.startsWith("/api/")) return route.abort();

      return route.continue();
    });
    const response = await page.goto(target.href, { waitUntil: "networkidle" });

    if (!response)
      throw new CaptureFailed({ message: "The local search route returned no document response." });

    const archiveEntry = (document: string, status: number) =>
      new Map([
        [
          recorded.path,
          {
            status,
            location: null,
            ...Effect.runSync(readPublicDocument(recorded.path, document, status)),
          },
        ],
      ]);

    const diff = comparePublicPages(
      archiveEntry(recorded.body, 200),
      archiveEntry(await response.text(), response.status()),
    );

    if (diff.differences.length)
      throw new CaptureFailed({
        message: `Search document differs on ${recorded.path}: ${diff.differences.map((row) => row.field).join(", ")}`,
      });

    if (viewer === "crawler") {
      await compareAccessibleShell(page, recorded.body);

      if (calls.length)
        throw new CaptureFailed({
          message: "The crawler shell sent a search before manual activation.",
        });
      await page.getByRole("button", { name: "Start search", exact: true }).click();
    }

    const cards = page.getByRole("article");
    await cards.nth(expected.hits.length - 1).waitFor({ timeout: 10000 });
    const contents = await cards.allInnerTexts();

    if (
      contents.length !== expected.hits.length ||
      !expected.hits.every((hit, index) => contents[index]?.includes(hit.vin))
    )
      throw new CaptureFailed({
        message: "The guest page changed the recorded VINs, card count or order.",
      });

    const input = await page.getByRole("searchbox").evaluate((node) => ({
      autocorrect: node.getAttribute("autocorrect"),
      capitalization: node.getAttribute("autocapitalize"),
      spellcheck: node.getAttribute("spellcheck"),
      fontPixels: Number.parseFloat(getComputedStyle(node).fontSize),
    }));

    if (
      input.autocorrect !== "off" ||
      input.capitalization !== "none" ||
      input.spellcheck !== "false" ||
      (options.isMobile && input.fontPixels < 16)
    )
      throw new CaptureFailed({
        message:
          "The search field changed the production typing controls or uses less than 16px on a phone.",
      });
    await cards.last().scrollIntoViewIfNeeded();
    // Match the old browser fixtures' observation window for a duplicate or scroll-triggered request.
    await page.waitForTimeout(1000);

    if (
      !isDeepStrictEqual(
        calls.map((call) => [call.method, call.query, call.page ?? "0"]),
        [["GET", query, "0"]],
      )
    )
      throw new CaptureFailed({
        message: `Expected one first-page request for ${recorded.path} and observed ${calls.length}.`,
      });

    const searches = calls.length;

    const interactions =
      viewer === "guest" && !query
        ? await verifyGuestInteractions(page, origin, () => calls.length)
        : undefined;

    return {
      path: recorded.path,
      viewer,
      total: expected.nbHits,
      orderedCards: contents.length,
      searchInputPixels: input.fontPixels,
      searches,
      ...interactions,
    };
  } finally {
    await page.close();
  }
}
