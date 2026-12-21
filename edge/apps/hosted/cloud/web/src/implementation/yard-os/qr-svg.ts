/**
 * Minimal ISO/IEC 18004 QR Code encoder (Byte mode, Error Correction Level L,
 * Versions 1 through 6 — up to 134 UTF-8 bytes) for Yard OS operator invite URLs.
 */

interface VersionSpec {
  readonly version: number;
  readonly size: number;
  readonly dataCodewords: number;
  readonly ecCodewordsPerBlock: number;
  readonly numBlocks: number;
  readonly alignmentCenters: readonly number[];
}

const VERSIONS: readonly VersionSpec[] = [
  {
    version: 1,
    size: 21,
    dataCodewords: 19,
    ecCodewordsPerBlock: 7,
    numBlocks: 1,
    alignmentCenters: [],
  },
  {
    version: 2,
    size: 25,
    dataCodewords: 34,
    ecCodewordsPerBlock: 10,
    numBlocks: 1,
    alignmentCenters: [6, 18],
  },
  {
    version: 3,
    size: 29,
    dataCodewords: 55,
    ecCodewordsPerBlock: 15,
    numBlocks: 1,
    alignmentCenters: [6, 22],
  },
  {
    version: 4,
    size: 33,
    dataCodewords: 80,
    ecCodewordsPerBlock: 20,
    numBlocks: 1,
    alignmentCenters: [6, 26],
  },
  {
    version: 5,
    size: 37,
    dataCodewords: 108,
    ecCodewordsPerBlock: 26,
    numBlocks: 1,
    alignmentCenters: [6, 30],
  },
  {
    version: 6,
    size: 41,
    dataCodewords: 136,
    ecCodewordsPerBlock: 18,
    numBlocks: 2,
    alignmentCenters: [6, 34],
  },
];

const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);

{
  let value = 1;

  for (let i = 0; i < 255; i += 1) {
    GF_EXP[i] = value;
    GF_LOG[value] = i;
    value <<= 1;

    if (value >= 256) value ^= 0x11d;
  }

  for (let i = 255; i < 512; i += 1) {
    GF_EXP[i] = GF_EXP[i - 255] ?? 0;
  }
}

function gfMul(a: number, b: number): number {
  if (a === 0 || b === 0) return 0;

  return GF_EXP[(GF_LOG[a] ?? 0) + (GF_LOG[b] ?? 0)] ?? 0;
}

function rsGenerator(degree: number): Uint8Array {
  let poly = new Uint8Array([1]);

  for (let i = 0; i < degree; i += 1) {
    const next = new Uint8Array(poly.length + 1);
    const factor = GF_EXP[i] ?? 1;

    for (let j = 0; j < poly.length; j += 1) {
      const coeff = poly[j] ?? 0;
      next[j] = (next[j] ?? 0) ^ coeff;
      next[j + 1] = (next[j + 1] ?? 0) ^ gfMul(coeff, factor);
    }

    poly = next;
  }

  return poly;
}

function rsRemainder(data: Uint8Array, ecCount: number): Uint8Array {
  const gen = rsGenerator(ecCount);
  const result = new Uint8Array(ecCount);

  for (const byte of data) {
    const factor = byte ^ (result[0] ?? 0);

    for (let i = 0; i < ecCount - 1; i += 1) {
      result[i] = result[i + 1] ?? 0;
    }

    result[ecCount - 1] = 0;

    if (factor !== 0) {
      for (let i = 0; i < ecCount; i += 1) {
        result[i] = (result[i] ?? 0) ^ gfMul(gen[i + 1] ?? 0, factor);
      }
    }
  }

  return result;
}

function appendBits(bits: number[], value: number, count: number): void {
  for (let i = count - 1; i >= 0; i -= 1) {
    bits.push((value >>> i) & 1);
  }
}

function encodeCodewords(bytes: Uint8Array, spec: VersionSpec): Uint8Array {
  const bits: number[] = [];
  appendBits(bits, 0b0100, 4); // Byte mode
  appendBits(bits, bytes.length, 8); // Character count indicator (V1-V9 = 8 bits)

  for (const byte of bytes) {
    appendBits(bits, byte, 8);
  }

  const totalBits = spec.dataCodewords * 8;
  const terminator = Math.min(4, totalBits - bits.length);

  for (let i = 0; i < terminator; i += 1) bits.push(0);

  while (bits.length % 8 !== 0) bits.push(0);

  const data = new Uint8Array(spec.dataCodewords);
  const byteLen = bits.length / 8;

  for (let i = 0; i < byteLen; i += 1) {
    let b = 0;

    for (let j = 0; j < 8; j += 1) {
      b = (b << 1) | (bits[i * 8 + j] ?? 0);
    }

    data[i] = b;
  }

  let padIndex = 0;

  for (let i = byteLen; i < spec.dataCodewords; i += 1) {
    data[i] = padIndex % 2 === 0 ? 0xec : 0x11;
    padIndex += 1;
  }

  const blockSize = spec.dataCodewords / spec.numBlocks;
  const dataBlocks: Uint8Array[] = [];
  const ecBlocks: Uint8Array[] = [];

  for (let b = 0; b < spec.numBlocks; b += 1) {
    const slice = data.subarray(b * blockSize, (b + 1) * blockSize);
    dataBlocks.push(slice);
    ecBlocks.push(rsRemainder(slice, spec.ecCodewordsPerBlock));
  }

  const out: number[] = [];

  for (let i = 0; i < blockSize; i += 1) {
    for (const block of dataBlocks) out.push(block[i] ?? 0);
  }

  for (let i = 0; i < spec.ecCodewordsPerBlock; i += 1) {
    for (const block of ecBlocks) out.push(block[i] ?? 0);
  }

  return new Uint8Array(out);
}

function formatBitsForMask0LevelL(): number {
  // Format info: EC level L = 01, Mask 0 = 000 -> 5-bit data = 01000 (0x08)
  const data = 0b01000;
  let rem = data << 10;

  for (let i = 4; i >= 0; i -= 1) {
    if (((rem >>> (i + 10)) & 1) !== 0) {
      rem ^= 0x537 << i;
    }
  }

  return ((data << 10) | rem) ^ 0x5412;
}

export interface QrMatrix {
  readonly size: number;
  readonly modules: readonly boolean[];
}

export function encodeQrMatrix(text: string): QrMatrix | null {
  const bytes = new TextEncoder().encode(text);

  const spec = VERSIONS.find((candidate) => bytes.length + 2 <= candidate.dataCodewords);

  if (!spec) return null;

  const size = spec.size;
  const modules = new Array<boolean>(size * size).fill(false);
  const reserved = new Array<boolean>(size * size).fill(false);

  const setModule = (x: number, y: number, dark: boolean, isFunction: boolean) => {
    if (x < 0 || y < 0 || x >= size || y >= size) return;

    const idx = y * size + x;
    modules[idx] = dark;

    if (isFunction) reserved[idx] = true;
  };

  // Finder patterns + separators
  const drawFinder = (cx: number, cy: number) => {
    for (let dy = -4; dy <= 4; dy += 1) {
      for (let dx = -4; dx <= 4; dx += 1) {
        const dist = Math.max(Math.abs(dx), Math.abs(dy));
        const dark = dist !== 2 && dist !== 4;
        setModule(cx + dx, cy + dy, dark, true);
      }
    }
  };

  drawFinder(3, 3);
  drawFinder(size - 4, 3);
  drawFinder(3, size - 4);

  // Timing patterns
  for (let i = 8; i < size - 8; i += 1) {
    setModule(i, 6, i % 2 === 0, true);
    setModule(6, i, i % 2 === 0, true);
  }

  // Alignment patterns
  for (const cy of spec.alignmentCenters) {
    for (const cx of spec.alignmentCenters) {
      const overlapsFinder =
        (cx === 6 && cy === 6) || (cx === 6 && cy === size - 7) || (cx === size - 7 && cy === 6);

      if (overlapsFinder) continue;

      for (let dy = -2; dy <= 2; dy += 1) {
        for (let dx = -2; dx <= 2; dx += 1) {
          const dist = Math.max(Math.abs(dx), Math.abs(dy));
          setModule(cx + dx, cy + dy, dist !== 1, true);
        }
      }
    }
  }

  // Reserve format info + dark module
  const format = formatBitsForMask0LevelL();

  for (let i = 0; i <= 5; i += 1) setModule(8, i, ((format >>> i) & 1) !== 0, true);

  setModule(8, 7, ((format >>> 6) & 1) !== 0, true);
  setModule(8, 8, ((format >>> 7) & 1) !== 0, true);
  setModule(7, 8, ((format >>> 8) & 1) !== 0, true);

  for (let i = 9; i < 15; i += 1) setModule(14 - i, 8, ((format >>> i) & 1) !== 0, true);

  for (let i = 0; i < 8; i += 1) setModule(size - 1 - i, 8, ((format >>> i) & 1) !== 0, true);

  for (let i = 8; i < 15; i += 1) setModule(8, size - 15 + i, ((format >>> i) & 1) !== 0, true);

  setModule(8, size - 8, true, true);

  // Place data + EC bits in standard zig-zag order with Mask 0 ((x + y) % 2 === 0)
  const codewords = encodeCodewords(bytes, spec);
  let bitIndex = 0;
  let upward = true;

  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;

    for (let step = 0; step < size; step += 1) {
      const y = upward ? size - 1 - step : step;

      for (let colOffset = 0; colOffset < 2; colOffset += 1) {
        const x = right - colOffset;
        const idx = y * size + x;

        if (reserved[idx]) continue;

        let dark = false;

        if (bitIndex < codewords.length * 8) {
          const byte = codewords[bitIndex >>> 3] ?? 0;
          dark = ((byte >>> (7 - (bitIndex & 7))) & 1) !== 0;
        }

        bitIndex += 1;

        // Apply Mask 0: invert if (x + y) % 2 === 0
        modules[idx] = (x + y) % 2 === 0 ? !dark : dark;
      }
    }

    upward = !upward;
  }

  return { size, modules };
}

export function qrSvgPath(matrix: QrMatrix): string {
  const parts: string[] = [];

  for (let y = 0; y < matrix.size; y += 1) {
    for (let x = 0; x < matrix.size; x += 1) {
      if (matrix.modules[y * matrix.size + x]) {
        parts.push(`M${x} ${y}h1v1h-1z`);
      }
    }
  }

  return parts.join("");
}
