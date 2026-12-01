import { HOLLANDER_YARDS, type HollanderYard } from "../src/hollanderstores/yards.ts";

const offsets = new Map<string, number>(
  HOLLANDER_YARDS.map((yard, index) => [yard.code, (index + 1) * 100_000]),
);

export function hollanderProfileVin(yard: HollanderYard, ordinal: number) {
  const offset = offsets.get(yard.code);

  if (offset === undefined) throw new Error("Missing synthetic Hollander tenant.");
  const serial = String(offset + ordinal).padStart(8, "0");
  const checksum = [...serial].reduce((sum, digit, i) => sum + Number(digit) * (9 - i), 0) % 11;

  return "00000000" + (checksum === 10 ? "X" : String(checksum)) + serial;
}

export function hollanderProfileRejected(rows: number) {
  return Math.round((rows * 126) / 12_456);
}

export function hollanderProfileRoster(
  yard: HollanderYard,
  rows: number,
  bytes: number,
  phase: "opening" | "closing" = "opening",
) {
  if (
    !Number.isSafeInteger(rows) ||
    rows < 1 ||
    rows > 25_000 ||
    !Number.isSafeInteger(bytes) ||
    bytes < 1
  )
    throw new Error("Invalid synthetic Hollander row count or byte length.");

  const prefix =
    '<html><a class="hpdcLogo">' +
    yard.logo +
    "</a>\n<p>Showing " +
    rows +
    " Vehicles in Inventory</p>\n";

  const suffix = "</html>";
  const parts = [prefix];
  const available = bytes - Buffer.byteLength(prefix + suffix);
  const fixed = Math.floor(available / rows);
  const longer = available % rows;
  const rejects = hollanderProfileRejected(rows);

  // Spread padding among cards and exercise the tag, text, link and list scanners.
  const details =
    '<div class="stockDetail">\n<p><strong>Availability</strong> In stock</p>\n<ul><li>Contact the yard for availability</li></ul>\n<a href="/Help">Information</a>\n</div>\n';

  for (let i = 0; i < rows; i++) {
    const id = i + 1;
    const heading = i < rejects ? "UNKNOWN" : "Focus";

    const row =
      '<div class="individualPartHolder" data-phase="' +
      phase +
      '">\n<span>&#39;20 Ford ' +
      heading +
      "</span>\n<li>VIN " +
      hollanderProfileVin(yard, id) +
      "</li>\n<li>Stock# S" +
      id +
      '</li>\n<a href="/VehicleDealerShowParts/' +
      yard.tenant +
      "/" +
      id +
      '">Parts</a>\n';

    const end = "</div>\n";
    const padding = fixed + Number(i < longer) - Buffer.byteLength(row + end);

    if (padding < 0)
      throw new Error("Synthetic byte target is too small for its required donor rows.");
    parts.push(
      row,
      details.repeat(Math.floor(padding / details.length)),
      " ".repeat(padding % details.length),
      end,
    );
  }

  parts.push(suffix);

  return parts.join("");
}
