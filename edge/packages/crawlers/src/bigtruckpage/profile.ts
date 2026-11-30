import { createHash } from "node:crypto";
import { Schema } from "effect";
import { inventoryHtmlAttribute, stripInventoryRawText } from "../inventory-html.ts";
import { BIGTRUCKPAGE_YARD, BIGTRUCKPAGE_CATALOG, BIGTRUCKPAGE_CATALOG_PATH } from "./yard.ts";
import { readNative } from "./native.ts";

export const Profile = Schema.Struct({
  name: Schema.Literal(BIGTRUCKPAGE_YARD.name),
  address: Schema.Literal("101 E Monticello ST Strafford MO 65757"),
  phone: Schema.Literal(BIGTRUCKPAGE_YARD.phone),
  catalogUrl: Schema.Literal(BIGTRUCKPAGE_CATALOG),
  fingerprint: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/)),
});

/** Verify native physical ownership before following this seller's catalog. */
function parseProfile(html: string) {
  const clean = stripInventoryRawText(html);

  if (Buffer.byteLength(html) > 4 * 1024 * 1024 || !/<\/html>\s*$/i.test(clean))
    throw new Error("BigTruckPage seller profile is oversized or truncated");
  const mains = [...clean.matchAll(/<main\b[^>]*>([\s\S]*?)<\/main>/gi)];
  const main = mains[0]?.[1] ?? "";

  const plain = (raw: string) =>
    raw
      .replace(/<[^>]*>/g, " ")
      .replace(/\s+/g, " ")
      .trim();

  const headings = [...main.matchAll(/<h1\b[^>]*>([\s\S]*?)<\/h1>/gi)];
  const phones = [...main.matchAll(/<dt\b[^>]*>Phone<\/dt>\s*<dd\b[^>]*>([\s\S]*?)<\/dd>/gi)];
  const addresses = [...main.matchAll(/<dt\b[^>]*>Address<\/dt>\s*<dd\b[^>]*>([\s\S]*?)<\/dd>/gi)];
  const phoneLinks = [...(phones[0]?.[1] ?? "").matchAll(/(<a\b[^>]*>)([\s\S]*?)<\/a>/gi)];

  const addressLinks = [
    ...(addresses[0]?.[1] ?? "").matchAll(/(<a\b[^>]*>)([\s\S]*?)<\/a>/gi),
  ].filter((match) =>
    inventoryHtmlAttribute(match[1] ?? "", "aria-label")?.startsWith("Open directions to "),
  );

  const mobileAddresses = [
    ...(addresses[0]?.[1] ?? "").matchAll(/<span\b[^>]*class="text-white"[^>]*>([^<]*)<\/span>/gi),
  ];

  const catalogLinks = [...main.matchAll(/(<a\b[^>]*>)([\s\S]*?)<\/a>/gi)].filter(
    (match) => inventoryHtmlAttribute(match[1] ?? "", "href") === BIGTRUCKPAGE_CATALOG_PATH,
  );

  const phone = plain(phoneLinks[0]?.[2] ?? "").replace(/\D/g, "");
  const address = plain(addressLinks[0]?.[2] ?? "");

  if (
    mains.length !== 1 ||
    headings.length !== 1 ||
    phones.length !== 1 ||
    addresses.length !== 1 ||
    phoneLinks.length !== 1 ||
    addressLinks.length !== 1 ||
    mobileAddresses.length !== 1 ||
    plain(mobileAddresses[0]?.[1] ?? "") !== address ||
    !catalogLinks.length ||
    !/<p\b[^>]*>Strafford\s*,\s*MO<\/p>/.test(main) ||
    inventoryHtmlAttribute(phoneLinks[0]?.[1] ?? "", "href") !== "tel:+1" + phone ||
    inventoryHtmlAttribute(addressLinks[0]?.[1] ?? "", "aria-label") !==
      "Open directions to " + address + " in Google Maps"
  )
    throw new Error("BigTruckPage seller physical identity is missing, conflicting or incomplete");

  return Schema.decodeUnknownSync(Profile)({
    name: plain(headings[0]?.[1] ?? ""),
    address,
    phone,
    catalogUrl: BIGTRUCKPAGE_CATALOG,
    fingerprint: createHash("sha256").update(html).digest("hex"),
  });
}

export const readSellerProfile = (raw: string) =>
  readNative(BIGTRUCKPAGE_YARD.websiteUrl, () => parseProfile(raw));
