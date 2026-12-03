import { Option, Schema } from "effect";
import { inventoryHtmlAttribute, stripInventoryRawText } from "../inventory-html.ts";
import { IPULLUPULL_DIRECTORY_URL as DIRECTORY_URL } from "./controls.ts";

const nonempty = Schema.String.check(Schema.makeFilter((text) => text.trim().length > 0));

const YardMetadataSchema = Schema.Struct({
  "@type": Schema.Literal("AutoDealer"),
  address: Schema.Struct({
    streetAddress: nonempty,
    addressLocality: nonempty,
    postalCode: nonempty,
    addressCountry: Schema.Literal("USA"),
  }),
  telephone: Schema.optional(Schema.String),
  geo: Schema.Struct({
    latitude: Schema.Finite.check(Schema.isBetween({ minimum: -90, maximum: 90 })),
    longitude: Schema.Finite.check(Schema.isBetween({ minimum: -180, maximum: 180 })),
  }),
});

const parseYard = Schema.decodeUnknownOption(Schema.fromJsonString(YardMetadataSchema));

/** Follow only same-origin yard links actually published in the directory. */
function ipullUPullDirectoryLinks(html: string): URL[] {
  const links = new Map<string, URL>();

  for (const match of stripInventoryRawText(html).matchAll(/<a\b(?:[^>"']|"[^"]*"|'[^']*')*>/gi)) {
    const url = URL.parse(inventoryHtmlAttribute(match[0], "href") ?? "", DIRECTORY_URL);

    if (
      url?.origin === "https://ipullupull.com" &&
      !url.username &&
      !url.password &&
      /^\/locations\/[a-z]+(?:-[a-z]+)*-[a-z]{2}\/$/.test(url.pathname)
    ) {
      url.search = "";
      url.hash = "";
      links.set(url.href, url);
    }
  }

  return [...links.values()];
}

/** Only the directory's location cards establish eligibility, not historical
 * CSV cities or navigation/footer links. Reject incomplete or ambiguous lists.
 */
function locationListing(body: string): string {
  const content = body
    .replace(/<(header|footer)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, "")
    .replace(/<nav\b[^>]*>[\s\S]*?<\/nav\s*>/gi, "");

  if (/<\/?(?:header|footer|nav)\b/i.test(content))
    throw new Error("iPull-uPull directory has incomplete navigation landmarks");

  const sections = [...content.matchAll(/<div\b(?:[^>"']|"[^"]*"|'[^']*')*>/gi)].filter(([tag]) => {
    const classes = (inventoryHtmlAttribute(tag, "class") ?? "").split(/\s+/);

    return ["section", "breakout", "bg_black"].every((name) => classes.includes(name));
  });

  const section = sections[0];

  if (sections.length !== 1 || !section)
    throw new Error("iPull-uPull directory lacks one identifiable location-listing section");
  const rest = content.slice(section.index + section[0].length);
  let depth = 1;

  for (const tag of rest.matchAll(/<\/?div\b(?:[^>"']|"[^"]*"|'[^']*')*>/gi)) {
    depth += /^<\//.test(tag[0]) ? -1 : 1;

    if (depth === 0) return rest.slice(0, tag.index);
  }

  throw new Error("iPull-uPull directory has an unclosed location-listing section");
}

export function parseIPullUPullDirectory(html: string): ReadonlyMap<string, URL> {
  const clean = stripInventoryRawText(html);
  const bodies = [...clean.matchAll(/<body\b[^>]*>([\s\S]*?)<\/body\s*>/gi)];
  const body = bodies[0]?.[1];

  if (bodies.length !== 1 || body === undefined || !/<\/html\s*>\s*$/i.test(clean.trim()))
    throw new Error("iPull-uPull directory is missing a complete HTML document");
  const listing = locationListing(body);

  const figures = [
    ...listing.matchAll(/<figure\b((?:[^>"']|"[^"]*"|'[^']*')*)>([\s\S]*?)<\/figure\s*>/gi),
  ];

  if (figures.length * 2 !== [...listing.matchAll(/<\/?figure\b/gi)].length)
    throw new Error("iPull-uPull directory has incomplete location cards");
  const directory = new Map<string, URL>();

  for (const figure of figures) {
    if (
      !(inventoryHtmlAttribute(figure[1] ?? "", "class") ?? "")
        .split(/\s+/)
        .includes("wp-block-image")
    )
      throw new Error("iPull-uPull directory location-card markup changed");
    const links = ipullUPullDirectoryLinks(figure[2] ?? "");
    const url = links[0];
    const slug = url ? /^\/locations\/(.+)-[a-z]{2}\/$/.exec(url.pathname)?.[1] : undefined;

    if (links.length !== 1 || !url || !slug)
      throw new Error("iPull-uPull directory location card lacks one unambiguous yard link");
    const city = slug.replaceAll("-", " ").toUpperCase();

    if (directory.has(city)) throw new Error(`iPull-uPull directory has ambiguous city ${city}`);
    directory.set(city, url);
  }

  if (directory.size === 0) throw new Error("iPull-uPull directory returned no location cards");

  return directory;
}

const yardCode = (slug: string) => `IPULLUPULL-${slug.toUpperCase()}`;

export function parseIPullUPullYard(html: string, url: URL, city: string) {
  for (const script of html.matchAll(
    /<script\b[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi,
  )) {
    const parsed = parseYard(script[1] ?? "");

    if (Option.isNone(parsed)) continue;
    const data = parsed.value;
    // The current first-party JSON-LD puts state in addressLocality, not addressRegion.
    const locality = /^(.+), ([A-Z]{2})$/.exec(data.address.addressLocality.trim());
    const name = locality?.[1];
    const state = locality?.[2];
    const slug = url.pathname.split("/")[2];

    if (
      !name ||
      !state ||
      !slug ||
      name.toUpperCase() !== city ||
      !slug.endsWith(`-${state.toLowerCase()}`)
    )
      continue;
    const { latitude: lat, longitude: lng } = data.geo;

    if (lat === 0 && lng === 0) continue;

    return {
      source: "ipullupull" as const,
      code: yardCode(slug),
      name: `iPull-uPull - ${name}`,
      operator: "iPull-uPull",
      address: data.address.streetAddress.trim(),
      city: name,
      state,
      postalCode: data.address.postalCode.trim(),
      lat,
      lng,
      websiteUrl: url.href,
      phone: data.telephone?.trim() || null,
      email: null,
    };
  }

  return null;
}

export type IPullUPullYard = NonNullable<ReturnType<typeof parseIPullUPullYard>>;
