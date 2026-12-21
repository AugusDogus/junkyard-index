const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] as const;

export interface ParsedImageHeader {
  readonly mime: "image/jpeg" | "image/png";
  readonly width: number;
  readonly height: number;
}

function readUint16BE(bytes: Uint8Array, offset: number): number {
  return ((bytes[offset] ?? 0) << 8) | (bytes[offset + 1] ?? 0);
}

function readUint32BE(bytes: Uint8Array, offset: number): number {
  return (
    (((bytes[offset] ?? 0) << 24) |
      ((bytes[offset + 1] ?? 0) << 16) |
      ((bytes[offset + 2] ?? 0) << 8) |
      (bytes[offset + 3] ?? 0)) >>>
    0
  );
}

function parsePngHeader(bytes: Uint8Array): ParsedImageHeader | null {
  if (bytes.length < 33) return null;
  for (let i = 0; i < PNG_SIGNATURE.length; i += 1) {
    if (bytes[i] !== PNG_SIGNATURE[i]) return null;
  }

  let offset = 8;
  let width = 0;
  let height = 0;
  let seenIhdr = false;
  let seenIend = false;

  while (offset + 12 <= bytes.length) {
    const length = readUint32BE(bytes, offset);
    const chunkEnd = offset + 12 + length;
    if (chunkEnd > bytes.length) return null;

    const type = String.fromCharCode(
      bytes[offset + 4] ?? 0,
      bytes[offset + 5] ?? 0,
      bytes[offset + 6] ?? 0,
      bytes[offset + 7] ?? 0,
    );

    if (!seenIhdr) {
      if (type !== "IHDR" || length !== 13) return null;
      width = readUint32BE(bytes, offset + 8);
      height = readUint32BE(bytes, offset + 12);
      seenIhdr = true;
    } else if (type === "acTL") {
      // Reject animated PNGs (multi-frame).
      return null;
    } else if (type === "IEND") {
      if (length !== 0) return null;
      seenIend = true;
      break;
    }

    offset = chunkEnd;
  }

  if (!seenIhdr || !seenIend || width <= 0 || height <= 0) return null;
  return { mime: "image/png", width, height };
}

function isSofMarker(marker: number): boolean {
  return (
    (marker >= 0xc0 && marker <= 0xc3) ||
    (marker >= 0xc5 && marker <= 0xc7) ||
    (marker >= 0xc9 && marker <= 0xcb) ||
    (marker >= 0xcd && marker <= 0xcf)
  );
}

function parseJpegHeader(bytes: Uint8Array): ParsedImageHeader | null {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return null;

  let offset = 2;
  let width = 0;
  let height = 0;

  while (offset + 4 <= bytes.length) {
    if (bytes[offset] !== 0xff) break;
    while (offset < bytes.length && bytes[offset] === 0xff) offset += 1;
    if (offset >= bytes.length) break;
    const marker = bytes[offset] ?? 0;
    offset += 1;

    if (marker === 0xd9) break; // EOI
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) continue;

    if (offset + 2 > bytes.length) return null;
    const segmentLength = readUint16BE(bytes, offset);
    if (segmentLength < 2 || offset + segmentLength > bytes.length) return null;

    if (isSofMarker(marker)) {
      if (segmentLength < 7) return null;
      height = readUint16BE(bytes, offset + 3);
      width = readUint16BE(bytes, offset + 5);
    }

    offset += segmentLength;

    if (marker === 0xda) {
      // Start of Scan: verify EOI marker (FF D9) exists in the trailing data.
      let foundEoi = false;
      for (let i = bytes.length - 2; i >= offset; i -= 1) {
        if (bytes[i] === 0xff && bytes[i + 1] === 0xd9) {
          foundEoi = true;
          break;
        }
      }
      if (!foundEoi) return null;
      break;
    }
  }

  if (width <= 0 || height <= 0) return null;
  return { mime: "image/jpeg", width, height };
}

/** Pure-TypeScript single-frame JPEG/PNG header + dimension validator used in
 * Cloudflare Workers where native `sharp` bindings are unavailable. */
export function parseDonorPhotoHeaderPureTs(
  bytes: Uint8Array,
): ParsedImageHeader | null {
  return parsePngHeader(bytes) ?? parseJpegHeader(bytes);
}
