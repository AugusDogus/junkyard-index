import type { CheerioAPI } from "cheerio";

// Next streams the pricing island after <main>. Compare its controls and plans
// independently of their transport container.
export function readPricingDocument(html: CheerioAPI) {
  const text = (value: string) => value.replace(/\s+/gu, " ").trim();

  const articles = html("article")
    .toArray()
    .map((node) => {
      const card = html(node);
      const price = card.find("p").eq(1);
      const action = card.find("a,button");

      return {
        heading: text(card.find("h2").text()),
        description: text(card.find("p").first().text()),
        amount: text(price.children().first().text()),
        unit: text(price.children().last().text()),
        billing: text(card.find("p").eq(2).text()),
        features: card
          .find("li")
          .toArray()
          .map((item) => text(html(item).text())),
        action: {
          label: text(action.text()),
          href: action.attr("href") ?? null,
          disabled: action.is("[disabled]"),
        },
      };
    });

  const choices = html('[role="group"][aria-label="Billing interval"] button')
    .toArray()
    .map((item) => ({
      label: text(html(item).text()),
      selected: html(item).attr("aria-pressed") ?? null,
    }));

  return {
    title: text(html("title").text()),
    description: html('meta[name="description"]').attr("content"),
    introduction: text(html("main h1").parent().find("p").text()),
    heading: text(html("main h1").text()),
    articles,
    choices,
    annualNote:
      html("p")
        .toArray()
        .map((p) => text(html(p).text()))
        .find((p) => p.startsWith("Annual plans are billed")) ?? null,
    closingHeading: text(
      html("main h2")
        .filter((_, node) => !html(node).closest("article").length)
        .text(),
    ),
    closingText: text(html('main a[href="/search"]').closest("div").parent().find("p").text()),
    links: html("main a[href], footer a[href], nav[aria-label=Main] a[href]")
      .toArray()
      .map((a) => [text(html(a).text()), html(a).attr("href")]),
  };
}
