import { describe, expect, test } from "bun:test";
import { Schema } from "effect";
import {
  assertAllowedKeys,
  assertCompleteHtmlDocument,
  assertStableTotal,
  cleanOptionalText,
  decodeJsonBody,
  decodeJsonOrNull,
  extractAnchorHrefs,
  extractCanonicalHrefs,
  extractHtmlElements,
  formatCalendarDate,
  hasValidCoordinates,
  htmlAttribute,
  normalizePublicHttpUrl,
  validateOffsetPage,
} from "./json-rest.ts";

describe("json-rest shared platform helpers", () => {
  test("decodeJsonBody decodes valid JSON and rejects HTTP 206 or invalid payloads", () => {
    const schema = Schema.Struct({ ok: Schema.Boolean });
    expect(decodeJsonBody({ status: 200, body: '{"ok":true}' }, schema, "test")).toEqual({
      ok: true,
    });

    expect(() => decodeJsonBody({ status: 206, body: '{"ok":true}' }, schema, "test")).toThrow(
      /HTTP 206/u,
    );
    expect(() => decodeJsonBody({ status: 200, body: "not-json" }, schema, "test")).toThrow(
      /invalid JSON/u,
    );
    expect(() => decodeJsonBody({ status: 200, body: '{"ok":"no"}' }, schema, "test")).toThrow(
      /unexpected JSON shape/u,
    );
    expect(decodeJsonOrNull(Schema.String, "hello")).toBe("hello");
    expect(decodeJsonOrNull(Schema.String, 123)).toBeNull();
  });

  test("assertAllowedKeys fails closed on unexpected properties", () => {
    const allowed = new Set(["a", "b"]);
    expect(assertAllowedKeys({ a: 1, b: "x" }, allowed, "ctx")).toEqual({ a: 1, b: "x" });
    expect(() => assertAllowedKeys({ a: 1, nextCursor: "abc" }, allowed, "ctx")).toThrow(
      /unexpected JSON property "nextCursor"/u,
    );
    expect(() => assertAllowedKeys([], allowed, "ctx")).toThrow(/expected JSON object/u);
  });

  test("validateOffsetPage and assertStableTotal enforce fail-closed pagination", () => {
    expect(
      validateOffsetPage({
        page: 1,
        pageSize: 100,
        total: 250,
        itemCount: 100,
        hasNext: true,
        context: "demo",
      }),
    ).toEqual({ totalPages: 3 });

    expect(
      validateOffsetPage({
        page: 3,
        pageSize: 100,
        total: 250,
        itemCount: 50,
        hasNext: false,
        context: "demo",
      }),
    ).toEqual({ totalPages: 3 });

    expect(() =>
      validateOffsetPage({
        page: 1,
        pageSize: 100,
        total: 250,
        itemCount: 99,
        hasNext: true,
        context: "demo",
      }),
    ).toThrow(/expected 100/u);

    expect(() =>
      validateOffsetPage({
        page: 1,
        pageSize: 100,
        total: 250,
        itemCount: 100,
        hasNext: false,
        context: "demo",
      }),
    ).toThrow(/hasNext=false/u);

    expect(() =>
      validateOffsetPage({
        page: 3,
        pageSize: 100,
        total: 250,
        itemCount: 50,
        hasNext: true,
        context: "demo",
      }),
    ).toThrow(/hasNext=true/u);

    expect(assertStableTotal(null, 250, "demo")).toBe(250);
    expect(assertStableTotal(250, 250, "demo")).toBe(250);
    expect(() => assertStableTotal(250, 251, "demo")).toThrow(/drifted/u);
  });

  test("HTML owner, canonical, date, URL, and coordinate helpers handle edge cases", () => {
    const html =
      '<html><head><link rel="canonical" href="https://example.com/inv?a=1&amp;b=2"></head><body><footer><a href="/search">Search</a></footer></body></html>';

    const cleaned = assertCompleteHtmlDocument(html, "demo");
    expect(extractCanonicalHrefs(cleaned)).toEqual(["https://example.com/inv?a=1&b=2"]);
    expect(extractAnchorHrefs(cleaned)).toEqual(["/search"]);
    expect(extractHtmlElements(cleaned, "footer")).toHaveLength(1);
    expect(htmlAttribute('<link rel="canonical" href="/x">', "href")).toBe("/x");
    expect(() => assertCompleteHtmlDocument("<html><body>truncated", "demo")).toThrow(/truncated/u);

    expect(cleanOptionalText("  Honda  ")).toBe("Honda");
    expect(cleanOptionalText("Unknown")).toBeNull();
    expect(cleanOptionalText("bad\x00char")).toBeNull();

    expect(formatCalendarDate(2026, 12, 29)).toBe("2026-12-29");
    expect(formatCalendarDate(2026, 2, 30)).toBeNull();

    expect(normalizePublicHttpUrl("https://cdn.example.com/img.jpg")).toBe(
      "https://cdn.example.com/img.jpg",
    );
    expect(normalizePublicHttpUrl("https://user:pass@cdn.example.com/img.jpg")).toBeNull();
    expect(normalizePublicHttpUrl("javascript:alert(1)")).toBeNull();

    expect(hasValidCoordinates(30.2, -97.7)).toBe(true);
    expect(hasValidCoordinates(0, 0)).toBe(false);
    expect(hasValidCoordinates(95, 0)).toBe(false);
    expect(hasValidCoordinates(null, -97.7)).toBe(false);
  });
});
