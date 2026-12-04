import {
  inventoryHtmlAttribute,
  stripInventoryRawText,
} from "./inventory-html";
import { IPULLUPULL_MAX_RESPONSE_BYTES } from "./ipullupull-response-text";
import { MEEKS_ORIGIN } from "./meeks-yard-metadata";

const entities = new Map([
  ["amp", "&"],
  ["lt", "<"],
  ["gt", ">"],
  ["quot", '"'],
  ["apos", "'"],
  ["nbsp", " "],
]);

export function meeksText(raw: string, optional = false): string {
  let valid = true;
  const value = raw
    .replace(/<[^>]*>/g, " ")
    .replace(/&(#x[\da-f]+|#\d+|[a-z]+);/gi, (_entity: string, key: string) => {
      if (!key.startsWith("#")) {
        const decoded = entities.get(key.toLowerCase());
        if (decoded === undefined) valid = false;
        return decoded ?? "";
      }
      const hex = /^#x/i.test(key);
      const point = Number.parseInt(key.slice(hex ? 2 : 1), hex ? 16 : 10);
      if (
        point <= 0 ||
        point > 0x10ffff ||
        (point >= 0xd800 && point <= 0xdfff)
      ) {
        valid = false;
        return "";
      }
      return String.fromCodePoint(point);
    })
    .trim();
  if (valid && value.length <= 300) return value;
  if (optional) return "";
  throw new Error(
    "Meeks required cell has an unsupported character reference or exceeds 300 characters; inspect the saved row before continuing",
  );
}

function meeksDocumentHtml(
  raw: string,
  bytes: number,
): { ok: true; html: string } | { ok: false; fault: string } {
  if (bytes > IPULLUPULL_MAX_RESPONSE_BYTES)
    return {
      ok: false,
      fault: `oversized (over ${IPULLUPULL_MAX_RESPONSE_BYTES / 1024 / 1024} MiB)`,
    };
  let html: string;
  try {
    html = stripInventoryRawText(raw);
  } catch {
    // The only throw is a comment or script/style element left open.
    return {
      ok: false,
      fault: "incomplete (unclosed comment or script/style element)",
    };
  }
  return /<\/html>\s*$/i.test(html)
    ? { ok: true, html }
    : { ok: false, fault: "incomplete (no closing </html>)" };
}

export function meeksDocument(raw: string, canonical: string): string {
  const bytes = Buffer.byteLength(raw);
  const document = meeksDocumentHtml(raw, bytes);
  if (!document.ok) {
    const { fault } = document;
    const start = raw
      .replace(/\s+/g, " ")
      .replace(/\p{C}/gu, "")
      .trim()
      .slice(0, 120);
    // meeks-client returns only HTTP 200 text/html bodies.
    throw new Error(
      `Meeks ${canonical} HTTP 200 text/html body is ${fault}: ${bytes} bytes, starting ${JSON.stringify(start)}; prior inventory is preserved. Compare the live page before retrying the start checkpoint`,
    );
  }
  const { html } = document;
  const links = [...html.matchAll(/<link\b[^>]*>/gi)].filter(
    ([tag]) => inventoryHtmlAttribute(tag, "rel") === "canonical",
  );
  if (
    links.length !== 1 ||
    inventoryHtmlAttribute(links[0]?.[0] ?? "", "href") !== canonical
  )
    throw new Error(
      "Meeks canonical destination changed or is filtered; inspect the native page before reconciling",
    );
  return html;
}

export function meeksImageUrl(raw: string | null): string | null {
  const url = raw === null ? null : URL.parse(raw, MEEKS_ORIGIN);
  return url?.origin === MEEKS_ORIGIN &&
    !url.username &&
    !url.password &&
    !url.search &&
    !url.hash &&
    /^\/vehicle_photos\/[a-z0-9_-]+\.(?:jpe?g|png|webp)$/i.test(url.pathname)
    ? url.href
    : null;
}
