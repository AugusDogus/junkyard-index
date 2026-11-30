import { Schema } from "effect";
import { inventoryHtmlAttribute } from "../inventory-html.ts";
import { BIGTRUCKPAGE_CATALOG_PATH, BIGTRUCKPAGE_ORIGIN } from "./yard.ts";
import { anchors, href, sellerLinks, text } from "./native.ts";

function isBigtruckpageDonorUrl(raw: string): boolean {
  const url = URL.parse(raw);

  return (
    url !== null &&
    url.origin === BIGTRUCKPAGE_ORIGIN &&
    !url.username &&
    !url.password &&
    !url.search &&
    !url.hash &&
    new RegExp(`^${BIGTRUCKPAGE_CATALOG_PATH}/[a-z0-9]+(?:-[a-z0-9]+)*-\\d{6}$`).test(
      url.pathname,
    ) &&
    url.href === raw
  );
}

function isBigtruckpageImageUrl(raw: string): boolean {
  const url = URL.parse(raw);

  return (
    url !== null &&
    url.origin === "https://firebasestorage.googleapis.com" &&
    !url.username &&
    !url.password &&
    !url.hash &&
    /^\/v0\/b\/bigtruckpage\.firebasestorage\.app\/o\/trucks%2F[^/]+$/i.test(url.pathname) &&
    url.searchParams.get("alt") === "media" &&
    [...url.searchParams.keys()].every((key) => ["alt", "token"].includes(key)) &&
    [...url.searchParams.keys()].length === new Set(url.searchParams.keys()).size
  );
}

const bounded = (limit: number) => Schema.String.check(Schema.isMaxLength(limit));

export const TruckCard = Schema.Struct({
  url: bounded(1000).check(Schema.makeFilter(isBigtruckpageDonorUrl)),
  year: bounded(100),
  make: bounded(500),
  model: bounded(500),
  vin: bounded(100),
  label: bounded(1000),
  nativeTitle: Schema.NullOr(bounded(1000)),
  imageUrl: Schema.NullOr(bounded(2000).check(Schema.makeFilter(isBigtruckpageImageUrl))),
});

export type TruckCard = typeof TruckCard.Type;

export function readCard(card: string) {
  const cardLinks = anchors(card);

  const links = cardLinks.filter((match) =>
    inventoryHtmlAttribute(match[1] ?? "", "aria-label")?.startsWith("Open donor truck:"),
  );

  const link = links[0];
  const content = link?.[2] ?? "";
  const h3s = [...content.matchAll(/<h3\b[^>]*>([\s\S]*?)<\/h3>/gi)];
  const identity = /^(.*?)<!-- --> <!-- -->(.*?)$/.exec(h3s[0]?.[1] ?? "");

  if (
    links.length !== 1 ||
    h3s.length !== 1 ||
    !identity ||
    /<|>/.test((identity[1] ?? "") + (identity[2] ?? "")) ||
    /<a\b/i.test(content) ||
    cardLinks.length !== 2 ||
    sellerLinks(card) !== 1
  )
    throw new Error("BigTruckPage donor card identity boundaries or seller ownership changed");
  const years = [...content.matchAll(/<span\b[^>]*>(\d{4})<\/span>/gi)];
  const vins = [...content.matchAll(/<p\b[^>]*>VIN <!-- -->([^<]*)<\/p>/gi)];
  const images = [...content.matchAll(/<img\b[^>]*>/gi)];

  if (years.length !== 1 || vins.length !== 1 || images.length > 1)
    throw new Error("BigTruckPage native donor scalars are missing or repeated");
  const image = images[0]?.[0];
  const imageUrl = image ? text(inventoryHtmlAttribute(image, "src") ?? "") : "";
  const nativeTitle = image ? text(inventoryHtmlAttribute(image, "alt") ?? "") : "";

  return Schema.decodeUnknownSync(TruckCard)({
    url: href(link?.[1] ?? ""),
    year: text(years[0]?.[1] ?? ""),
    make: text(identity[1] ?? ""),
    model: text(identity[2] ?? ""),
    vin: text(vins[0]?.[1] ?? ""),
    label: text(inventoryHtmlAttribute(link?.[1] ?? "", "aria-label") ?? ""),
    nativeTitle: nativeTitle || null,
    imageUrl: imageUrl && isBigtruckpageImageUrl(imageUrl) ? imageUrl : null,
  });
}
