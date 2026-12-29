import { describe, expect, test } from "bun:test";
import {
  assertCompleteWpHtml,
  buildWpYard,
  decodeWpEntities,
  parseUsSlashDate,
  stripWpRawText,
  validateWpPhotoUrl,
  wpBalancedElements,
  wpHasClass,
  wpHtmlAttribute,
  wpOneElement,
  wpTableSections,
  wpText,
} from "./wp-html.ts";

describe("wp-html platform helpers", () => {
  test("decodes named and numeric entities in permissive and strict modes", () => {
    expect(decodeWpEntities("Tom &amp; Jerry &#39;99&#x21;")).toBe("Tom & Jerry '99!");
    expect(decodeWpEntities("A&nbsp;B", { nbspChar: "\u00a0" })).toBe("A\u00a0B");
    expect(wpText("<span> 2018 &amp; <b>Ford</b> </span>")).toBe("2018 & Ford");
    expect(() =>
      decodeWpEntities("&unknown;", { strict: true, allowedNamed: new Map([["amp", "&"]]) }),
    ).toThrow(/Unsupported WordPress HTML entity/u);
    expect(() => decodeWpEntities("&#55296;", { strict: true })).toThrow(
      /Invalid WordPress HTML character reference/u,
    );
  });

  test("strips raw text blocks and rejects unclosed comments or scripts", () => {
    expect(
      stripWpRawText("<div>ok</div><!-- c --><script>alert(1)</script><style>a{}</style>"),
    ).toBe("<div>ok</div>");
    expect(() => stripWpRawText("<div><!-- unclosed")).toThrow(/Unclosed/u);
  });

  test("parses HTML attributes, classes, balanced elements, and table sections", () => {
    const tag = '<div id="main" class="box primary" data-id=42>';

    expect(wpHtmlAttribute(tag, "id")).toBe("main");
    expect(wpHtmlAttribute(tag, "data-id")).toBe("42");
    expect(wpHasClass(tag, "primary")).toBe(true);
    expect(wpHasClass(tag, "missing")).toBe(false);
    expect(() => wpHtmlAttribute('<a href="a" href="b">', "href")).toThrow(/Duplicate/u);

    const html = '<div class="outer"><div class="inner">hi</div></div>';
    const outer = wpOneElement(html, "div", (t) => wpHasClass(t, "outer"));

    expect(outer.body).toBe('<div class="inner">hi</div>');
    expect(wpBalancedElements(html, "div").length).toBe(1);
    expect(() => wpBalancedElements("<div>unclosed", "div")).toThrow(/Unclosed/u);

    const sections = wpTableSections(
      "<thead><tr><th>A</th></tr></thead><tbody><tr><td>1</td></tr></tbody>",
    );

    expect(sections.head).toContain("<th>A</th>");
    expect(sections.body).toContain("<td>1</td>");
    expect(() => wpTableSections("<tbody><tr><td><table></table></td></tr></tbody>")).toThrow(
      /Nested/u,
    );
  });

  test("validates complete HTML, US dates, photo URLs, and builds yards", () => {
    expect(
      assertCompleteWpHtml("<html><body>ok</body></html>", "demo", { requireSingleBody: true }),
    ).toContain("ok");
    expect(() => assertCompleteWpHtml("<html><body>trunc", "demo")).toThrow(/truncated/u);

    expect(parseUsSlashDate("3/5/2026", "iso-date")).toBe("2026-03-05");
    expect(parseUsSlashDate("02/29/2025", "iso-date")).toBeNull();
    expect(parseUsSlashDate("12/29/2026", "iso-timestamp")).toBe("2026-12-29T00:00:00.000Z");

    expect(
      validateWpPhotoUrl(
        "https://example.com/wp-content/uploads/car.jpg",
        ["example.com"],
        /^\/wp-content\/uploads\/.+\.jpg$/u,
        { rejectPlaceholders: true },
      ),
    ).toBe("https://example.com/wp-content/uploads/car.jpg");

    expect(
      validateWpPhotoUrl(
        "https://example.com/wp-content/uploads/no-image.jpg",
        ["example.com"],
        /^\/wp-content\/uploads\/.+\.jpg$/u,
        { rejectPlaceholders: true },
      ),
    ).toBeNull();

    const yard = buildWpYard({
      source: "weller",
      code: "wyoming",
      name: "Weller Self Serve",
      operator: "Weller Self Serve",
      address: "2525 Chicago Dr SW",
      city: "Wyoming",
      state: "MI",
      postalCode: "49519",
      lat: 42.9,
      lng: -85.7,
      websiteUrl: "https://www.wellerselfserve.com/",
      phone: "616-257-1360",
      email: null,
      initialMinimumCount: 10,
    });

    expect(yard.stateName).toBe("Michigan");
    expect(yard.state).toBe("MI");
  });
});
