import { inventoryHtmlAttribute, stripInventoryRawText } from "../inventory-html.ts";
import { SANDW_CATALOG, SANDW_OWNER, SANDW_YARD } from "./yard.ts";

function document(raw: string, url: string) {
  const html = stripInventoryRawText(raw);

  if (!/<\/body\s*>\s*<\/html\s*>\s*$/i.test(html))
    throw new Error("S&W identity document is truncated");

  const canonicals = [...html.matchAll(/<link\b[^>]*>/gi)].filter(
    ([tag]) => inventoryHtmlAttribute(tag, "rel") === "canonical",
  );

  if (canonicals.length !== 1 || inventoryHtmlAttribute(canonicals[0]?.[0] ?? "", "href") !== url)
    throw new Error("S&W requested identity destination changed");

  const body = html
    .replace(/<[^>]+>/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ")
    .trim();

  if (
    ![SANDW_YARD.name, SANDW_YARD.address, "Lithonia, GA 30058", "(770) 482-9500"].every((value) =>
      body.includes(value),
    )
  )
    throw new Error("S&W native U-Pull operator, address or phone changed");

  return body;
}

export function parseSandwOwner(raw: string): void {
  const body = document(raw, SANDW_OWNER);

  if (
    !["Bring Your Own Tools", "$2 Admission", "S&W Full Service"].every((value) =>
      body.includes(value),
    )
  )
    throw new Error("S&W own-yard U-Pull scope changed");
}

export function parseSandwScope(raw: string): void {
  const body = document(raw, SANDW_CATALOG);

  if (
    ![
      "Search U-Pull Vehicles",
      "Listings come from the daily CRUSH yard report.",
      "U-Pull Vehicle Inventory",
    ].every((value) => body.includes(value))
  )
    throw new Error("S&W native vehicle-report membership or owned-yard binding changed");
}
