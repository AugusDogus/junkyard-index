import { Schema } from "effect";
import type { Page } from "playwright-core";

/** Both documents run their inline streaming scripts before their SSR controls are read. */
export async function landingDocument(page: Page) {
  await page.locator("main #yard-map-title").waitFor({ state: "attached" });

  await page.locator('[hidden][id*="S:"]').first().waitFor({ state: "detached" });

  const fields = await page.evaluate(() => {
    const clean = (text: string | null | undefined) => text?.replace(/\s+/gu, " ").trim() ?? "";
    const nodes = (selector: string) => Array.from(document.querySelectorAll(selector));
    const label = (node: Element) => clean(node.getAttribute("aria-label") ?? node.textContent);

    return {
      title: document.title,
      canonicals: nodes('link[rel="canonical"]').map((node) => node.getAttribute("href")),
      structuredData: nodes('script[type="application/ld+json"]').map(
        (node) => node.textContent ?? "",
      ),
      headings: nodes("h1,h2,h3").map((node) => [node.tagName, label(node)]),
      guestLink: nodes("header a")
        .filter((node) => label(node) === "Sign in")
        .map((node) => node.getAttribute("href")),
      links: nodes("a[href]")
        .filter((node) => !(node.closest("header") && label(node) === "Sign in"))
        .map((node) => [node.getAttribute("href"), label(node)]),
      searchName: document.querySelector("#home-search")?.getAttribute("name") ?? null,
      inputs: nodes("main input").map((node) =>
        ["type", "placeholder", "autocomplete", "autocorrect", "autocapitalize"].map((key) =>
          node.getAttribute(key),
        ),
      ),
      buttons: nodes("main button").map(label),
      questions: nodes("main details summary").map(label),
      photos: nodes("#recent-vehicles img").map((node) =>
        ["src", "srcset", "sizes", "alt"].map((key) => node.getAttribute(key)),
      ),
      arrivals: nodes("#recent-vehicles a").map((node) => [node.getAttribute("href"), label(node)]),
      directorySize: nodes("#yard-directory [aria-setsize]").map((node) =>
        node.getAttribute("aria-setsize"),
      ),
    };
  });

  return {
    ...fields,
    structuredData: fields.structuredData.map((text) =>
      Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Json))(text),
    ),
  };
}
