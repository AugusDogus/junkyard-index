const COLOR_ALIASES: ReadonlyMap<string, string> = new Map(
  Object.entries({
    blk: "Black",
    blu: "Blue",
    brn: "Brown",
    brz: "Bronze",
    burg: "Burgundy",
    char: "Charcoal",
    gld: "Gold",
    grn: "Green",
    gry: "Gray",
    grey: "Gray",
    mrn: "Maroon",
    org: "Orange",
    pur: "Purple",
    sil: "Silver",
    tan: "Tan",
    wht: "White",
    yel: "Yellow",
    "grey/silver": "Silver",
  }),
);

function toTitleCase(value: string): string {
  return value.toLowerCase().replace(/\b\w/g, (char) => char.toUpperCase());
}

export function normalizeCanonicalColor(value: string | null): string | null {
  if (!value) return null;

  const trimmed = value.trim();

  if (!trimmed) return null;

  const unwrapped = trimmed.replace(/^\[(.+)\]$/, "$1").trim();

  if (!unwrapped) return null;

  const normalized = unwrapped.toLowerCase();

  if (normalized === "unknown" || normalized === "other") {
    return null;
  }

  return COLOR_ALIASES.get(normalized) ?? toTitleCase(unwrapped);
}
