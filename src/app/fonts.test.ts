import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";

// The first entries of WOFF2's known-table list; a table directory entry
// names its tag by index here, or by 63 followed by the four tag bytes.
const KNOWN_TAGS = [
  "cmap",
  "head",
  "hhea",
  "hmtx",
  "maxp",
  "name",
  "OS/2",
  "post",
  "cvt ",
  "fpgm",
  "glyf",
  "loca",
  "prep",
];

/** Table tags from a WOFF2 file's table directory. */
function woff2Tables(bytes: Uint8Array): string[] {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  expect(new TextDecoder().decode(bytes.subarray(0, 4))).toBe("wOF2");
  let offset = 48;
  const base128 = () => {
    let value = 0;
    for (let i = 0; i < 5; i++) {
      const byte = view.getUint8(offset++);
      value = value * 128 + (byte & 0x7f);
      if ((byte & 0x80) === 0) return value;
    }
    throw new Error(`Malformed WOFF2 UIntBase128 at byte ${offset}`);
  };
  return Array.from({ length: view.getUint16(12) }, () => {
    const flags = view.getUint8(offset++);
    const index = flags & 0x3f;
    let tag = KNOWN_TAGS[index] ?? `#${index}`;
    if (index === 63) {
      tag = new TextDecoder().decode(bytes.subarray(offset, offset + 4));
      offset += 4;
    }
    // origLength, then transformLength when the table is transformed: glyf
    // and loca use version 3 for "not transformed", every other table 0.
    const transform = flags >> 6;
    base128();
    if (transform !== (tag === "glyf" || tag === "loca" ? 3 : 0)) base128();
    return tag;
  });
}

const font = (name: string) =>
  readFileSync(
    new URL(
      `../fonts/ioskeley-mono/IoskeleyMono-${name}.woff2`,
      import.meta.url,
    ),
  );

// Browsers rasterize web fonts without TrueType hinting on iOS and macOS,
// and these preloaded files ship on every page, so the bytecode is waste.
test.each(["Regular", "Medium"])(
  "the preloaded %s font carries no TrueType hinting tables",
  (name) => {
    const tables = woff2Tables(font(name));
    expect(tables).toContain("glyf");
    expect(tables).toContain("cmap");
    expect(
      tables.filter((tag) => ["cvt ", "fpgm", "prep"].includes(tag)),
    ).toEqual([]);
  },
);
