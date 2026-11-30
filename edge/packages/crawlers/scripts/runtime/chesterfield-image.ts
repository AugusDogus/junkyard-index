// Generate a complete grayscale PNG close to the target size, then fill the
// remaining bytes with a valid ancillary chunk. No donor images leave storage.
import { deflateSync } from "node:zlib";

const polynomial = Array.from({ length: 256 }, (_, value) => {
  let crc = value;

  for (let bit = 0; bit < 8; bit++) crc = crc & 1 ? (crc >>> 1) ^ 0xedb88320 : crc >>> 1;

  return crc >>> 0;
});

function chunk(name: string, data: Uint8Array) {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(name, 4, "ascii");
  out.set(data, 8);
  let crc = 0xffffffff;

  for (const byte of out.subarray(4, out.length - 4))
    crc = (crc >>> 8) ^ (polynomial[(crc ^ byte) & 255] ?? 0);
  out.writeUInt32BE(~crc >>> 0, out.length - 4);

  return out;
}

export function fixtureImage(id: number, length: number) {
  const width = 256,
    height = Math.floor((length - 400) / (width + 1));

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  const pixels = Buffer.alloc(height * (width + 1));

  for (let row = 0; row < height; row++) {
    for (let x = 1; x <= width; x++) pixels[row * (width + 1) + x] = (x + row + (id % 251)) % 256;
  }

  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

  const head = chunk("IHDR", ihdr),
    data = chunk("IDAT", deflateSync(pixels, { level: 0 })),
    end = chunk("IEND", new Uint8Array());

  const padding = Buffer.alloc(
    length - signature.length - head.length - data.length - end.length - 12,
  );

  // PNG private binary ancillary chunk. Each donor binds to distinct content.
  padding.writeUInt32BE(id);

  return Buffer.concat([signature, head, chunk("jiDx", padding), data, end]);
}
