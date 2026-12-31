import { readFileSync } from "node:fs";
import { describe, expect, test } from "bun:test";
import { compileEmailTemplates, compileEmailTemplatesSource, splitExact } from "./compile.tsx";
import * as compiled from "./compiled.ts";
import { escapeHtml, safeHref, safeImageSrc } from "./escape.ts";
import {
  factsBlock,
  linkSegment,
  neutralCalloutBlock,
  paragraphBlock,
  primaryButtonBlock,
  renderEmailLayout,
  searchHeaderBlock,
  strongSegment,
  textSegment,
  vehicleCardBlock,
  warningCalloutBlock,
} from "./index.ts";

describe("React Email compiled templates", () => {
  test("compiled.ts stays strictly in sync with primitives.tsx", async () => {
    const fresh = await compileEmailTemplates();

    expect(fresh).toEqual({
      shell: [...compiled.shellTemplate],
      paragraph: [...compiled.paragraphTemplate],
      mutedLeft: [...compiled.mutedLeftTemplate],
      mutedCenter: [...compiled.mutedCenterTemplate],
      mutedCenterItalic: [...compiled.mutedCenterItalicTemplate],
      footer: [...compiled.footerTemplate],
      footerSpaced: [...compiled.footerSpacedTemplate],
      footerBreakAll: [...compiled.footerBreakAllTemplate],
      factsBox: [...compiled.factsBoxTemplate],
      factRow: [...compiled.factRowTemplate],
      factRowLast: [...compiled.factRowLastTemplate],
      warnCallout: [...compiled.warnCalloutTemplate],
      neutralCallout: [...compiled.neutralCalloutTemplate],
      button: [...compiled.buttonTemplate],
      searchHeader: [...compiled.searchHeaderTemplate],
      vehicleCard: [...compiled.vehicleCardTemplate],
      vehiclePhoto: [...compiled.vehiclePhotoTemplate],
      vehiclePhotoFallback: compiled.vehiclePhotoFallbackTemplate,
      vehicleTitle: [...compiled.vehicleTitleTemplate],
      vehicleYard: [...compiled.vehicleYardTemplate],
      vehicleMeta: [...compiled.vehicleMetaTemplate],
      vehicleMetaSpaced: [...compiled.vehicleMetaSpacedTemplate],
      vehicleCodeLine: [...compiled.vehicleCodeLineTemplate],
      vehicleActionLink: [...compiled.vehicleActionLinkTemplate],
      inlineLink: [...compiled.inlineLinkTemplate],
      inlineSubtleLink: [...compiled.inlineSubtleLinkTemplate],
      inlineStrong: [...compiled.inlineStrongTemplate],
    });
  });

  test("compiled.ts is byte-identical to recompiled output", async () => {
    const expected = await compileEmailTemplatesSource();
    const actual = readFileSync(new URL("./compiled.ts", import.meta.url), "utf8");

    expect(actual).toBe(expected);
  });

  test("primaryButtonBlock renders centered markup for webmail and Outlook while body stays left-aligned", () => {
    const buttonHtml = primaryButtonBlock(
      "View request",
      "https://junkyardindex.com/bounties?bounty=1",
    ).html;

    expect(buttonHtml).toContain('align="center"');
    expect(buttonHtml).toContain("text-align:center");
    expect(buttonHtml).toContain("margin:0 auto");
    expect(buttonHtml).toContain("<!--[if mso]>");
    expect(buttonHtml).toContain('class="ji-btn"');
    expect(buttonHtml).not.toContain("text-align:left");

    const paragraphHtml = paragraphBlock([textSegment("Left-aligned body copy.")]).html;
    expect(paragraphHtml).not.toContain("text-align:center");

    const factsHtml = factsBlock([{ label: "Part", value: "Headlight" }]).html;
    expect(factsHtml).toContain('class="ji-muted ji-fact-label"');
    expect(factsHtml).not.toContain("text-align:center");
  });

  test("splitExact rejects missing, repeated, and out-of-order sentinels", () => {
    expect(splitExact("a__X__b__Y__c", ["__X__", "__Y__"], "ok")).toEqual(["a", "b", "c"]);
    expect(() => splitExact("a__X__b", ["__Y__"], "missing")).toThrow(/Missing sentinel/u);
    expect(() => splitExact("a__X__b__X__c", ["__X__"], "repeated")).toThrow(/Repeated sentinel/u);
    expect(() => splitExact("a__Y__b__X__c", ["__X__", "__Y__"], "order")).toThrow(
      /Out-of-order sentinel/u,
    );
  });

  test("renders the shared card shell with brand header, preview, blocks, and footer", () => {
    const html = renderEmailLayout({
      preview: "Preview snippet",
      heading: "Your update",
      blocks: [
        paragraphBlock([textSegment("Found "), strongSegment("3"), textSegment(" matches.")]),
        factsBlock([
          { label: "Price", value: "$60 a year" },
          { label: "Renews", value: "December 7, 2027" },
        ]),
        warningCalloutBlock("Do not renew twice."),
        primaryButtonBlock("View results", "https://junkyardindex.com/search"),
      ],
      footer: [
        {
          segments: [
            textSegment("Manage settings at "),
            linkSegment("Junkyard Index", "https://junkyardindex.com/settings"),
            textSegment("."),
          ],
        },
      ],
    });

    expect(html).toContain("<!DOCTYPE html");
    expect(html).toContain("https://junkyardindex.com/icon.png");
    expect(html).toContain("Junkyard Index");
    expect(html).toContain("Preview snippet");
    expect(html).toContain("Your update");
    expect(html).toContain("Price");
    expect(html).toContain("$60 a year");
    expect(html).toContain("Do not renew twice.");
    expect(html).toContain("View results");
    expect(html).toContain("prefers-color-scheme:dark");
    expect(html).not.toContain("\u2014");
  });

  test("escapes XSS payloads in every field and blocks unsafe URLs", () => {
    const xss = `<script>alert("x" & 'y')</script>`;

    const html = renderEmailLayout({
      preview: xss,
      heading: xss,
      blocks: [
        paragraphBlock([textSegment(xss), linkSegment(xss, "javascript:alert(1)")]),
        factsBlock([{ label: xss, value: xss }]),
        neutralCalloutBlock(xss, { label: xss }),
        primaryButtonBlock(xss, "javascript:alert(2)"),
        searchHeaderBlock(xss, xss),
        vehicleCardBlock({
          name: xss,
          imageUrl: "javascript:alert(3)",
          yardName: xss,
          locationLine: xss,
          rowLine: xss,
          arrivalLine: xss,
          color: xss,
          stockLine: xss,
          lastCheckedLine: xss,
          explanation: xss,
          identifier: { label: "VIN:", value: xss },
          actionLink: { label: xss, href: "data:text/html,<script>alert(4)</script>" },
        }),
      ],
      footer: [{ segments: [textSegment(xss)] }],
    });

    expect(html).not.toContain("<script>");
    expect(html).not.toContain("javascript:");
    expect(html).not.toContain("data:text/html");
    expect(html).toContain("&lt;script&gt;alert(&quot;x&quot; &amp; &#39;y&#39;)&lt;/script&gt;");
    expect(html).toContain("No image");

    expect(escapeHtml(`& < > " '`)).toBe("&amp; &lt; &gt; &quot; &#39;");
    expect(safeHref("https://junkyardindex.com/a?b=1&c=2")).toBe(
      "https://junkyardindex.com/a?b=1&amp;c=2",
    );
    expect(safeHref("javascript:alert(1)")).toBe("https://junkyardindex.com");
    expect(safeImageSrc("https://cdn.example.invalid/car.jpg")).toBe(
      "https://cdn.example.invalid/car.jpg",
    );
    expect(safeImageSrc("http://cdn.example.invalid/car.jpg?a=1&b=2")).toBe(
      "http://cdn.example.invalid/car.jpg?a=1&amp;b=2",
    );
    expect(safeImageSrc("data:image/png;base64,iVBORw0KGgo=")).toBeNull();
    expect(safeImageSrc("data:image/svg+xml;base64,PHN2Zz4=")).toBeNull();
  });
});
