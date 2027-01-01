import { socialCardUrl, yardOgImageUrl } from "@junkyard-index/marketing/social-card";
import { describe, expect, test } from "bun:test";
import { yardDocument } from "./yard-page-route.ts";

const yardShell =
  '<html><head><title>YARD_DOCUMENT_TITLE</title><meta name="description" content="YARD_DOCUMENT_DESCRIPTION"><link rel="canonical" href="https://junkyardindex.com/YARD_CANONICAL_PATH"><meta property="og:image" content="YARD_DOCUMENT_IMAGE"><meta property="og:image:alt" content="YARD_DOCUMENT_IMAGE_ALT"><meta name="twitter:image" content="YARD_DOCUMENT_IMAGE"><meta name="twitter:image:alt" content="YARD_DOCUMENT_IMAGE_ALT"></head><body><div data-yard-content></div></body></html>';

describe("yardDocument OG image wiring", () => {
  test("emits versioned yard OG image URL for canonical /junkyards/<state>/<slug> pages", () => {
    const html = yardDocument(yardShell, {
      title: "Pick-n-Pull Austin Inventory",
      description: "Live inventory in Austin, TX",
      canonical: "/junkyards/texas/pick-n-pull-austin",
      noIndexFollow: false,
      html: "<section>Yard</section>",
    });

    const expected = yardOgImageUrl("texas", "pick-n-pull-austin");
    expect(html).not.toBeNull();
    expect(html).toContain(`property="og:image" content="${expected}"`);
    expect(html).toContain(`name="twitter:image" content="${expected}"`);
    expect(html).toContain(`property="og:image:alt" content="Pick-n-Pull Austin Inventory"`);
  });

  test("falls back to shared socialCardUrl for filtered yard sub-routes", () => {
    const html = yardDocument(yardShell, {
      title: "Ford at Pick-n-Pull Austin",
      description: "Live Ford inventory",
      canonical: "/junkyards/texas/pick-n-pull-austin/make/ford",
      noIndexFollow: true,
      html: "<section>Yard</section>",
    });

    expect(html).not.toBeNull();
    expect(html).toContain(`property="og:image" content="${socialCardUrl}"`);
    expect(html).toContain(`name="twitter:image" content="${socialCardUrl}"`);
  });
});
