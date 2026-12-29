import { describe, expect, test } from "bun:test";
import {
  assertCompleteHtmlDocument,
  decodeHtmlEntities,
  extractBalancedElements,
  extractSingleBalancedElement,
  hasClassToken,
  htmlAttribute,
  plainHtmlText,
  stripRawHtml,
} from "./html-scrape.ts";

describe("html-scrape helpers", () => {
  test("strips raw text blocks and enforces complete HTML ending", () => {
    const html = "<html><body><!-- c --><script>var a=1;</script><p>Hi</p></body></html>";
    expect(assertCompleteHtmlDocument(html, "demo")).toBe("<html><body><p>Hi</p></body></html>");
    expect(() => assertCompleteHtmlDocument("<html><body>cut off", "demo")).toThrow(/truncated/iu);
    expect(() => stripRawHtml("<html><script>unclosed")).toThrow(/unclosed/iu);
  });

  test("extracts attributes, class tokens, entities, and balanced nested elements", () => {
    const tag = `<div class="card active" data-id='42' disabled>`;
    expect(htmlAttribute(tag, "data-id")).toBe("42");
    expect(hasClassToken(tag, "active")).toBe(true);
    expect(hasClassToken(tag, "act")).toBe(false);

    expect(decodeHtmlEntities("A &amp; B &#x2013; &#65;", { strict: true })).toBe("A & B \u2013 A");
    expect(() => decodeHtmlEntities("&bogus;", { strict: true })).toThrow(/Unsupported/iu);
    expect(plainHtmlText("<b>Hello</b> &nbsp; <i>World</i>")).toBe("Hello World");

    const nested = `<div class="outer"><div class="inner">A</div></div><div class="outer">B</div>`;

    const found = extractBalancedElements(nested, "div", (t) => hasClassToken(t, "outer"), {
      forbidNestedMatch: true,
    });

    expect(found.map((e) => plainHtmlText(e.innerHtml))).toEqual(["A", "B"]);

    expect(() =>
      extractSingleBalancedElement(nested, "div", "outer", (t) => hasClassToken(t, "outer")),
    ).toThrow(/Expected exactly one/iu);
  });
});
