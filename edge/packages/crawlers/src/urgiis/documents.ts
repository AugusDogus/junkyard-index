import { stripInventoryRawText } from "../inventory-html.ts";
import type { UrgiisTenant } from "./tenant.ts";

export function nativeDocument(raw: string, site: UrgiisTenant) {
  if (Buffer.byteLength(raw) > 4 * 1024 * 1024) throw new Error("IIS document exceeds 4 MiB");
  const html = stripInventoryRawText(raw);

  if (
    ![/<html\b/gi, /<body\b/gi, /<\/body\s*>/gi, /<\/html\s*>/gi].every(
      (pattern) => [...html.matchAll(pattern)].length === 1,
    ) ||
    !/<\/body\s*>\s*<\/html\s*>\s*$/i.test(html)
  )
    throw new Error("IIS document is incomplete");

  const ids = [
    ...raw.replace(/<!--[\s\S]*?-->/g, "").matchAll(/<script\b[^>]*>([\s\S]*?)<\/script\s*>/gi),
  ].flatMap((match) =>
    [...(match[1] ?? "").matchAll(/\bvar\s+urgid\s*=\s*(['"])(.*?)\1\s*;/g)].map((id) => id[2]),
  );

  if (!ids.length || ids.some((id) => id !== site.urgid))
    throw new Error("IIS supplier identity changed for " + site.code);

  return html;
}
