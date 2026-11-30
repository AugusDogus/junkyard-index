import { Schema, Effect } from "effect";
import { createHash } from "node:crypto";
import { stripInventoryRawText, attribute, visibleText, elements } from "../inventory-html.ts";

export const ALSHNED_ORIGIN = "https://alshnedauto.com";
export const ALSHNED_CATALOG = ALSHNED_ORIGIN + "/collections/new-arrivals-1";
export const ALSHNED_CONTACT = ALSHNED_ORIGIN + "/pages/contact";
export const ALSHNED_MAX_BYTES = 2 * 1024 * 1024;

const ALSHNED_OWNER_HASH = createHash("sha256")
  .update(
    JSON.stringify([
      "Alshned Auto Parts",
      "1231 Hayes Blvd suite b",
      "Bristol PA 19007",
      "2678189509",
    ]),
  )
  .digest("hex");

export function owned(raw: string): URL | null {
  const u = URL.parse(raw, ALSHNED_ORIGIN);

  return u && u.origin === ALSHNED_ORIGIN && !u.username && !u.password && !u.hash ? u : null;
}

export function alshnedListingPage(raw: string): number | null {
  const u = owned(raw);

  if (!u || u.pathname !== "/collections/new-arrivals-1") return null;

  if (!u.search) return 1;
  const m = /^\?page=([1-9]\d{0,2}|1000)$/.exec(u.search);

  return m ? Number(m[1]) : null;
}

export function alshnedDonorHandle(raw: string): string | null {
  const u = owned(raw);

  return u && !u.search
    ? (/^\/products\/(donor-vehicle-[a-z0-9]+(?:-[a-z0-9]+)*)$/.exec(u.pathname)?.[1] ?? null)
    : null;
}

export const boundedText = (size: number) => Schema.String.check(Schema.isMaxLength(size));

export const boundedInt = (min: number, max: number) =>
  Schema.Int.check(Schema.isBetween({ minimum: min, maximum: max }));

export const Card = Schema.Struct({
  handle: boundedText(250),
  url: boundedText(1000),
  title: boundedText(300),
  vendor: boundedText(100),
}).check(
  Schema.makeFilter(
    (c) =>
      alshnedDonorHandle(c.url) === c.handle && c.url === ALSHNED_ORIGIN + "/products/" + c.handle,
  ),
);

export type Card = typeof Card.Type;

class InvalidDocument extends Schema.TaggedError<InvalidDocument>()("InvalidDocument", {
  url: Schema.String,
  message: Schema.String,
}) {}

export const parseDocument = <T>(url: string, parse: () => T) =>
  Effect.try({
    try: parse,
    catch: (cause) =>
      new InvalidDocument({
        url,
        message: cause instanceof Error ? cause.message : "Invalid native document.",
      }),
  });

function blockedText(html: string) {
  return /access denied|checking your browser|just a moment|request rejected|unusual traffic/i.test(
    visibleText(html),
  );
}

export const bristolChallenge = (raw: string) => blockedText(stripInventoryRawText(raw));

export const isBristolDestination = (url: string) =>
  URL.parse(url)?.href === url &&
  (url === ALSHNED_CONTACT || alshnedListingPage(url) !== null || alshnedDonorHandle(url) !== null);

export function document(raw: string): string {
  const html = stripInventoryRawText(raw);

  if (
    Buffer.byteLength(raw) > ALSHNED_MAX_BYTES ||
    [/<html\b/gi, /<body\b/gi, /<\/body\s*>/gi, /<\/html\s*>/gi].some(
      (p) => [...html.matchAll(p)].length !== 1,
    ) ||
    !/<\/body\s*>\s*<\/html\s*>\s*$/i.test(html) ||
    blockedText(html)
  )
    throw new Error("Alshned response is incomplete, oversized or contains access-control content");
  const footers = elements(html, "footer");
  const footer = visibleText(footers[0]?.body ?? "");

  if (
    footers.length !== 1 ||
    ![
      "Alshned Auto Parts",
      "1231 Hayes Blvd suite b, Bristol, Pennsylvania 19007, United States",
      "+1 267-818-9509",
    ].every((v) => footer.includes(v))
  )
    throw new Error("Alshned native physical operator, address or phone changed");

  return html;
}

export function canonical(html: string, url: string) {
  const links = [...html.matchAll(/<link\b[^>]*>/gi)].filter(
    ([t]) => attribute(t, "rel") === "canonical",
  );

  if (links.length !== 1 || attribute(links[0]?.[0] ?? "", "href") !== url)
    throw new Error("Alshned canonical destination changed");
}

function readOwner(raw: string): string {
  const html = document(raw);
  canonical(html, ALSHNED_CONTACT);
  const mains = elements(html, "main");

  if (
    mains.length !== 1 ||
    !visibleText(mains[0]?.body ?? "").includes(
      "1231 Hayes Blvd suite b, Bristol, Pennsylvania 19007, United States",
    )
  )
    throw new Error("Alshned native contact identity changed");

  return ALSHNED_OWNER_HASH;
}

export const parseOwner = (raw: string) => parseDocument(ALSHNED_CONTACT, () => readOwner(raw));
