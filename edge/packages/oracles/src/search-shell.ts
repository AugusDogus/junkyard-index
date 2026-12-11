import type { CheerioAPI } from "cheerio";

export function readSearchShell(html: CheerioAPI) {
  const text = (value: string) => value.replace(/\s+/gu, " ").trim();

  const labels = new Map(
    html("[id]")
      .toArray()
      .map((node) => [html(node).attr("id"), text(html(node).text())]),
  );

  const name = (labelledBy: string | undefined, label: string | undefined, fallback = "") =>
    labelledBy
      ? text(
          labelledBy
            .split(/\s+/u)
            .map((id) => labels.get(id) ?? "")
            .join(" "),
        )
      : text(label ?? fallback);

  const regions = html("section, [role=region]")
    .toArray()
    .filter((node) => html(node).children("h1,h2").length > 0)
    .map((node) => {
      const region = html(node);

      return {
        name: name(region.attr("aria-labelledby"), region.attr("aria-label")),
        introduction: text(region.children("p").text()),
        navigation: region
          .find("nav, [role=navigation]")
          .toArray()
          .map((child) => {
            const nav = html(child);

            return {
              name: name(nav.attr("aria-labelledby"), nav.attr("aria-label")),
              links: nav
                .find("a[href]")
                .toArray()
                .map((link) => {
                  const anchor = html(link);

                  return [
                    name(anchor.attr("aria-labelledby"), anchor.attr("aria-label"), anchor.text()),
                    anchor.attr("href"),
                  ];
                }),
            };
          }),
      };
    });

  const prompts = html("button, [role=button]")
    .toArray()
    .flatMap((node) => {
      const button = html(node);
      const label = name(button.attr("aria-labelledby"), button.attr("aria-label"), button.text());

      if (label !== "Start search") return [];

      return [
        {
          name: label,
          prompt: text(button.closest("p").text()),
          enabled: button.attr("disabled") === undefined && button.attr("aria-disabled") !== "true",
        },
      ];
    });

  return {
    title: text(html("title").text()),
    headings: html("h1,h2,h3,h4,h5,h6")
      .toArray()
      .map((node) => [node.name, text(html(node).text())]),
    regions,
    prompts,
  };
}
