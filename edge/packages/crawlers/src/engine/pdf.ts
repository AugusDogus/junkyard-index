import { inflateSync } from "node:zlib";

export interface BoundedPdfOptions {
  readonly maxInputBytes?: number | undefined;
  readonly maxPages?: number | undefined;
  readonly maxIndirectObjects?: number | undefined;
  readonly maxStreamBytes?: number | undefined;
  readonly maxTotalDecodedBytes?: number | undefined;
  readonly maxStreams?: number | undefined;
  readonly maxDepth?: number | undefined;
  readonly maxValues?: number | undefined;
  readonly expectedMediaBox?: readonly [number, number, number, number] | undefined;
}

export interface PdfFontWidths {
  readonly firstChar: number;
  readonly widths: readonly number[];
}

export interface BoundedPdfPage {
  readonly pageNumber: number;
  readonly contentLatin1: string;
  readonly fonts: ReadonlyMap<string, PdfFontWidths>;
  readonly graphicsStates: ReadonlySet<string>;
}

type PdfVal =
  | { readonly kind: "null" }
  | { readonly kind: "boolean"; readonly value: boolean }
  | { readonly kind: "number"; readonly value: number }
  | { readonly kind: "name"; readonly value: string }
  | { readonly kind: "string"; readonly bytes: Uint8Array }
  | { readonly kind: "ref"; readonly obj: number; readonly gen: number }
  | { readonly kind: "array"; readonly items: readonly PdfVal[] }
  | { readonly kind: "dict"; readonly entries: ReadonlyMap<string, PdfVal> }
  | {
      readonly kind: "stream";
      readonly dict: ReadonlyMap<string, PdfVal>;
      readonly data: Uint8Array;
    };

type XrefEntry =
  | { readonly kind: "free" }
  | { readonly kind: "uncompressed"; readonly offset: number; readonly gen: number }
  | { readonly kind: "compressed"; readonly objStm: number; readonly index: number };

const DEFAULT_LIMITS = {
  maxInputBytes: 8 * 1024 * 1024,
  maxPages: 128,
  maxIndirectObjects: 150_000,
  maxStreamBytes: 1024 * 1024,
  maxTotalDecodedBytes: 16 * 1024 * 1024,
  maxStreams: 512,
  maxDepth: 64,
  maxValues: 250_000,
} as const;

function fail(reason: string): never {
  throw new Error(`Bounded PDF reader: ${reason}`);
}

function isPdfWs(b: number): boolean {
  return b === 0 || b === 9 || b === 10 || b === 12 || b === 13 || b === 32;
}

function isPdfDelim(b: number): boolean {
  return (
    isPdfWs(b) ||
    b === 40 || // (
    b === 41 || // )
    b === 60 || // <
    b === 62 || // >
    b === 91 || // [
    b === 93 || // ]
    b === 123 || // {
    b === 125 || // }
    b === 47 || // /
    b === 37 // %
  );
}

function bytesToLatin1(bytes: Uint8Array): string {
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("latin1");
}

function readBigEndianInt(bytes: Uint8Array, offset: number, width: number): number {
  let out = 0;

  for (let i = 0; i < width; i += 1) {
    out = out * 256 + (bytes[offset + i] ?? 0);
  }

  return out;
}

function asDict(val: PdfVal | undefined, label: string): ReadonlyMap<string, PdfVal> {
  if (val?.kind === "dict") return val.entries;
  fail(`expected dictionary for ${label}`);
}

function asArray(val: PdfVal | undefined, label: string): readonly PdfVal[] {
  if (val?.kind === "array") return val.items;
  fail(`expected array for ${label}`);
}

function asName(val: PdfVal | undefined, label: string): string {
  if (val?.kind === "name") return val.value;
  fail(`expected name for ${label}`);
}

function asNumber(val: PdfVal | undefined, label: string): number {
  if (val?.kind === "number" && Number.isFinite(val.value)) return val.value;
  fail(`expected number for ${label}`);
}

function asInt(val: PdfVal | undefined, label: string, max: number): number {
  const n = asNumber(val, label);

  if (!Number.isSafeInteger(n) || n < 0 || n > max) {
    fail(`${label} (${n}) outside integer bound [0, ${max}]`);
  }

  return n;
}

interface ParseBudget {
  readonly maxInputBytes: number;
  readonly maxIndirectObjects: number;
  readonly maxStreamBytes: number;
  readonly maxTotalDecodedBytes: number;
  readonly maxStreams: number;
  readonly maxDepth: number;
  readonly maxValues: number;
  streams: number;
  decodedBytes: number;
  values: number;
}

class SliceParser {
  pos: number;

  constructor(
    private readonly bytes: Uint8Array,
    start: number,
    private readonly end: number,
    private readonly budget: ParseBudget,
    private readonly allowStreams: boolean,
  ) {
    this.pos = start;
  }

  skipWs(): void {
    while (this.pos < this.end) {
      const b = this.bytes[this.pos] ?? -1;

      if (isPdfWs(b)) {
        this.pos += 1;
      } else if (b === 37) {
        // % comment until CR/LF
        while (this.pos < this.end) {
          const c = this.bytes[this.pos] ?? -1;
          this.pos += 1;

          if (c === 10 || c === 13) break;
        }
      } else {
        break;
      }
    }
  }

  readToken(): string {
    this.skipWs();
    const start = this.pos;

    while (this.pos < this.end && !isPdfDelim(this.bytes[this.pos] ?? 0)) {
      this.pos += 1;
    }

    return bytesToLatin1(this.bytes.subarray(start, this.pos));
  }

  readName(): string {
    this.pos += 1; // skip '/'
    const start = this.pos;

    while (this.pos < this.end && !isPdfDelim(this.bytes[this.pos] ?? 0)) {
      this.pos += 1;
    }

    const raw = bytesToLatin1(this.bytes.subarray(start, this.pos));

    return raw.replace(/#([\da-f]{2})/giu, (_m, hex: string) =>
      String.fromCharCode(Number.parseInt(hex, 16)),
    );
  }

  readLiteralString(): Uint8Array {
    this.pos += 1; // skip '('
    let depth = 1;
    const out: number[] = [];

    while (this.pos < this.end) {
      let b = this.bytes[this.pos] ?? 0;
      this.pos += 1;

      if (b === 92) {
        // backslash escape
        if (this.pos >= this.end) fail("unterminated string escape");
        b = this.bytes[this.pos] ?? 0;
        this.pos += 1;

        if (b >= 48 && b <= 55) {
          let oct = String.fromCharCode(b);

          for (let k = 0; k < 2 && this.pos < this.end; k += 1) {
            const nxt = this.bytes[this.pos] ?? 0;

            if (nxt >= 48 && nxt <= 55) {
              oct += String.fromCharCode(nxt);
              this.pos += 1;
            } else {
              break;
            }
          }

          out.push(Number.parseInt(oct, 8) & 0xff);
        } else if (b === 13 || b === 10) {
          if (b === 13 && this.bytes[this.pos] === 10) this.pos += 1;
        } else {
          const escMap = new Map<number, number>([
            [110, 10],
            [114, 13],
            [116, 9],
            [98, 8],
            [102, 12],
          ]);

          out.push(escMap.get(b) ?? b);
        }
      } else if (b === 40) {
        depth += 1;
        out.push(40);
      } else if (b === 41) {
        depth -= 1;

        if (depth === 0) return Uint8Array.from(out);
        out.push(41);
      } else if (b === 13) {
        if (this.bytes[this.pos] === 10) this.pos += 1;
        out.push(10);
      } else {
        out.push(b);
      }

      if (out.length > this.budget.maxStreamBytes) {
        fail(`literal string exceeds ${this.budget.maxStreamBytes} bytes`);
      }
    }

    fail("unterminated literal string");
  }

  readHexString(): Uint8Array {
    this.pos += 1; // skip '<'
    const hex: string[] = [];

    while (this.pos < this.end) {
      const b = this.bytes[this.pos] ?? 0;
      this.pos += 1;

      if (b === 62) break;

      if (isPdfWs(b)) continue;
      const ch = String.fromCharCode(b);

      if (!/^[\da-f]$/iu.test(ch)) fail("invalid hex string byte");
      hex.push(ch);

      if (hex.length > this.budget.maxStreamBytes * 2) {
        fail(`hex string exceeds ${this.budget.maxStreamBytes} bytes`);
      }
    }

    if (hex.length % 2 === 1) hex.push("0");
    const out = new Uint8Array(hex.length / 2);

    for (let i = 0; i < out.length; i += 1) {
      out[i] = Number.parseInt(`${hex[i * 2] ?? "0"}${hex[i * 2 + 1] ?? "0"}`, 16);
    }

    return out;
  }

  parseValue(depth = 0): PdfVal {
    if (depth > this.budget.maxDepth) fail(`object nesting exceeds ${this.budget.maxDepth}`);
    this.budget.values += 1;

    if (this.budget.values > this.budget.maxValues) {
      fail(`parsed PDF values exceed ${this.budget.maxValues}`);
    }

    this.skipWs();

    if (this.pos >= this.end) fail("unexpected end of PDF input");
    const b = this.bytes[this.pos] ?? 0;

    if (b === 47) return { kind: "name", value: this.readName() };

    if (b === 40) return { kind: "string", bytes: this.readLiteralString() };

    if (b === 60) {
      if (this.bytes[this.pos + 1] === 60) {
        return this.parseDictOrStream(depth + 1);
      }

      return { kind: "string", bytes: this.readHexString() };
    }

    if (b === 91) {
      this.pos += 1;
      const items: PdfVal[] = [];

      for (;;) {
        this.skipWs();

        if (this.pos >= this.end) fail("unterminated array");

        if (this.bytes[this.pos] === 93) {
          this.pos += 1;

          return { kind: "array", items };
        }

        items.push(this.parseValue(depth + 1));
      }
    }

    const tok = this.readToken();

    if (tok === "null") return { kind: "null" };

    if (tok === "true") return { kind: "boolean", value: true };

    if (tok === "false") return { kind: "boolean", value: false };

    if (/^[+-]?(?:\d+\.?\d*|\.\d+)$/u.test(tok)) {
      const n = Number(tok);

      if (!Number.isFinite(n)) fail(`non-finite number ${tok}`);

      // Lookahead for indirect ref `<obj> <gen> R`
      if (/^\d+$/u.test(tok)) {
        const saved = this.pos;
        const tok2 = this.readToken();

        if (/^\d+$/u.test(tok2)) {
          const tok3 = this.readToken();

          if (tok3 === "R") {
            const gen = Number(tok2);

            if (n > this.budget.maxIndirectObjects || gen > 65535) {
              fail(`indirect reference ${n} ${gen} R exceeds bounds`);
            }

            return { kind: "ref", obj: n, gen };
          }
        }

        this.pos = saved;
      }

      return { kind: "number", value: n };
    }

    fail(`unexpected token "${tok}" at offset ${this.pos}`);
  }

  private parseDictOrStream(depth: number): PdfVal {
    this.pos += 2; // skip '<<'
    const entries = new Map<string, PdfVal>();

    for (;;) {
      this.skipWs();

      if (this.pos >= this.end) fail("unterminated dictionary");

      if (this.bytes[this.pos] === 62 && this.bytes[this.pos + 1] === 62) {
        this.pos += 2;
        break;
      }

      if (this.bytes[this.pos] !== 47) fail("dictionary key must be a name");
      const key = this.readName();
      const val = this.parseValue(depth + 1);
      entries.set(key, val);
    }

    if (!this.allowStreams) return { kind: "dict", entries };

    const saved = this.pos;
    this.skipWs();

    if (
      this.pos + 6 <= this.end &&
      bytesToLatin1(this.bytes.subarray(this.pos, this.pos + 6)) === "stream"
    ) {
      let sPos = this.pos + 6;

      if (this.bytes[sPos] === 13 && this.bytes[sPos + 1] === 10) sPos += 2;
      else if (this.bytes[sPos] === 10) sPos += 1;
      else fail("missing newline after stream keyword");

      this.budget.streams += 1;

      if (this.budget.streams > this.budget.maxStreams) {
        fail(`stream count exceeds ${this.budget.maxStreams}`);
      }

      const rawLen = asInt(entries.get("Length"), "stream Length", this.budget.maxInputBytes);

      if (sPos + rawLen > this.end) fail("stream length exceeds PDF bounds");
      const raw = this.bytes.subarray(sPos, sPos + rawLen);
      this.pos = sPos + rawLen;
      this.skipWs();
      const endTok = this.readToken();

      if (endTok !== "endstream") fail(`expected endstream, got "${endTok}"`);

      if (entries.get("DecodeParms") !== undefined) fail("DecodeParms are unsupported");
      const filter = entries.get("Filter");

      if (filter !== undefined) {
        const filterName = asName(filter, "stream Filter");

        if (filterName !== "FlateDecode") fail(`unsupported stream filter "${filterName}"`);
      }

      const data =
        filter === undefined
          ? new Uint8Array(raw)
          : new Uint8Array(inflateSync(raw, { maxOutputLength: this.budget.maxStreamBytes }));

      if (data.byteLength > this.budget.maxStreamBytes) {
        fail(`decoded stream exceeds ${this.budget.maxStreamBytes} bytes`);
      }

      this.budget.decodedBytes += data.byteLength;

      if (this.budget.decodedBytes > this.budget.maxTotalDecodedBytes) {
        fail(`aggregate decoded streams exceed ${this.budget.maxTotalDecodedBytes} bytes`);
      }

      return { kind: "stream", dict: entries, data };
    }

    this.pos = saved;

    return { kind: "dict", entries };
  }
}

function parseIndirectAt(
  bytes: Uint8Array,
  offset: number,
  expectedObj: number,
  budget: ParseBudget,
): PdfVal {
  const parser = new SliceParser(bytes, offset, bytes.byteLength, budget, true);
  const objTok = parser.readToken();
  const genTok = parser.readToken();
  const kw = parser.readToken();

  if (
    !/^\d+$/u.test(objTok) ||
    !/^\d+$/u.test(genTok) ||
    Number(objTok) !== expectedObj ||
    !Number.isSafeInteger(Number(genTok)) ||
    kw !== "obj"
  ) {
    fail(`invalid indirect object header for ${expectedObj} at offset ${offset}`);
  }

  const val = parser.parseValue(0);
  const endKw = parser.readToken();

  if (endKw !== "endobj") fail(`missing endobj for object ${expectedObj}`);

  return val;
}

function loadXrefAndTrailer(bytes: Uint8Array, budget: ParseBudget) {
  const tailStart = Math.max(0, bytes.byteLength - 2048);
  const tail = bytesToLatin1(bytes.subarray(tailStart));
  const m = /startxref[\r\n\s]+(\d+)[\r\n\s]+%%EOF[\r\n\s]*$/u.exec(tail);

  if (m === null || m[1] === undefined) fail("missing startxref / %%EOF");
  let nextXrefOffset: number | null = Number(m[1]);
  const visitedOffsets = new Set<number>();
  const xref = new Map<number, XrefEntry>();
  let primaryTrailer: ReadonlyMap<string, PdfVal> | null = null;
  let totalXrefEntries = 0;

  while (nextXrefOffset !== null) {
    if (
      !Number.isSafeInteger(nextXrefOffset) ||
      nextXrefOffset < 0 ||
      nextXrefOffset >= bytes.byteLength ||
      visitedOffsets.has(nextXrefOffset) ||
      visitedOffsets.size >= 64
    ) {
      fail(`invalid, cyclic, or excessive xref offset ${nextXrefOffset}`);
    }

    visitedOffsets.add(nextXrefOffset);
    const parser = new SliceParser(bytes, nextXrefOffset, bytes.byteLength, budget, true);
    parser.skipWs();

    const peek = bytesToLatin1(
      bytes.subarray(parser.pos, Math.min(bytes.byteLength, parser.pos + 4)),
    );

    if (peek === "xref") {
      const xrefTok = parser.readToken();

      if (xrefTok !== "xref") fail(`expected xref keyword, got "${xrefTok}"`);
      let subsections = 0;

      for (;;) {
        parser.skipWs();

        if (parser.pos >= bytes.byteLength) fail("unterminated xref table (missing trailer)");
        const prevPos = parser.pos;
        const kw = parser.readToken();

        if (kw === "trailer") break;

        if (parser.pos <= prevPos || !/^\d+$/u.test(kw)) {
          fail(`expected xref subsection header or trailer, got "${kw}" at offset ${prevPos}`);
        }

        const countTok = parser.readToken();

        if (!/^\d+$/u.test(countTok)) {
          fail(`expected xref subsection count, got "${countTok}" at offset ${parser.pos}`);
        }

        const firstObj = Number(kw);
        const count = Number(countTok);
        subsections += 1;

        if (
          subsections > budget.maxIndirectObjects ||
          !Number.isSafeInteger(firstObj) ||
          !Number.isSafeInteger(count) ||
          firstObj < 0 ||
          count < 0 ||
          firstObj + count > budget.maxIndirectObjects ||
          totalXrefEntries + count > budget.maxIndirectObjects
        ) {
          fail("xref subsection exceeds indirect object bounds");
        }

        totalXrefEntries += count;

        for (let i = 0; i < count; i += 1) {
          const entryPos = parser.pos;
          const offTok = parser.readToken();
          const genTok = parser.readToken();
          const flag = parser.readToken();

          if (parser.pos <= entryPos || !/^\d+$/u.test(offTok) || !/^\d+$/u.test(genTok)) {
            fail(`invalid xref entry at offset ${entryPos}`);
          }

          const entryOff = Number(offTok);
          const entryGen = Number(genTok);
          const objNum = firstObj + i;

          if (!xref.has(objNum)) {
            if (flag === "n") {
              xref.set(objNum, { kind: "uncompressed", offset: entryOff, gen: entryGen });
            } else if (flag === "f") {
              xref.set(objNum, { kind: "free" });
            } else {
              fail(`invalid xref entry flag "${flag}"`);
            }
          }
        }
      }

      const trailer = asDict(parser.parseValue(0), "trailer");
      primaryTrailer ??= trailer;

      // Handle hybrid-reference PDFs with /XRefStm
      const xrefStmVal = trailer.get("XRefStm");

      if (xrefStmVal !== undefined) {
        const stmOff = asInt(xrefStmVal, "XRefStm", bytes.byteLength);
        readXrefStreamAt(bytes, stmOff, budget, xref);
      }

      const prevVal = trailer.get("Prev");
      nextXrefOffset = prevVal !== undefined ? asInt(prevVal, "Prev", bytes.byteLength) : null;
    } else {
      const trailer = readXrefStreamAt(bytes, nextXrefOffset, budget, xref);
      primaryTrailer ??= trailer;
      const prevVal = trailer.get("Prev");
      nextXrefOffset = prevVal !== undefined ? asInt(prevVal, "Prev", bytes.byteLength) : null;
    }
  }

  if (primaryTrailer === null) fail("missing PDF trailer");

  return { xref, trailer: primaryTrailer };
}

function readXrefStreamAt(
  bytes: Uint8Array,
  offset: number,
  budget: ParseBudget,
  xref: Map<number, XrefEntry>,
): ReadonlyMap<string, PdfVal> {
  const parser = new SliceParser(bytes, offset, bytes.byteLength, budget, true);
  const objTok = parser.readToken();
  const genTok = parser.readToken();
  const kw = parser.readToken();

  if (
    !/^\d+$/u.test(objTok) ||
    !/^\d+$/u.test(genTok) ||
    !Number.isSafeInteger(Number(objTok)) ||
    !Number.isSafeInteger(Number(genTok)) ||
    kw !== "obj"
  ) {
    fail(`invalid XRef stream header at offset ${offset}`);
  }

  const val = parser.parseValue(0);

  if (val.kind !== "stream") {
    fail("expected stream object for XRef");
  }

  const dict = val.dict;

  if (asName(dict.get("Type"), "XRef Type") !== "XRef") fail("XRef stream missing /Type /XRef");
  const size = asInt(dict.get("Size"), "XRef Size", budget.maxIndirectObjects);
  const wArr = asArray(dict.get("W"), "XRef W");

  if (wArr.length !== 3) fail("XRef W must have 3 entries");
  const w0 = asInt(wArr[0], "XRef W[0]", 8);
  const w1 = asInt(wArr[1], "XRef W[1]", 8);
  const w2 = asInt(wArr[2], "XRef W[2]", 8);
  const rowWidth = w0 + w1 + w2;

  if (rowWidth === 0) fail("XRef row width is 0");

  const indexRaw = dict.get("Index");
  const ranges: [number, number][] = [];

  if (indexRaw !== undefined) {
    const idxArr = asArray(indexRaw, "XRef Index");

    if (idxArr.length % 2 !== 0) fail("XRef Index must have even length");

    for (let i = 0; i < idxArr.length; i += 2) {
      ranges.push([
        asInt(idxArr[i], "XRef Index start", budget.maxIndirectObjects),
        asInt(idxArr[i + 1], "XRef Index count", budget.maxIndirectObjects),
      ]);
    }
  } else {
    ranges.push([0, size]);
  }

  const totalEntries = ranges.reduce((sum, [, count]) => sum + count, 0);

  if (val.data.byteLength !== totalEntries * rowWidth) {
    fail(`XRef decoded bytes (${val.data.byteLength}) != expected (${totalEntries * rowWidth})`);
  }

  let cursor = 0;

  for (const [startObj, count] of ranges) {
    for (let i = 0; i < count; i += 1) {
      const type = w0 === 0 ? 1 : readBigEndianInt(val.data, cursor, w0);
      const f1 = w1 === 0 ? 0 : readBigEndianInt(val.data, cursor + w0, w1);
      const f2 = w2 === 0 ? 0 : readBigEndianInt(val.data, cursor + w0 + w1, w2);
      cursor += rowWidth;
      const num = startObj + i;

      if (!xref.has(num)) {
        if (type === 0) xref.set(num, { kind: "free" });
        else if (type === 1) xref.set(num, { kind: "uncompressed", offset: f1, gen: f2 });
        else if (type === 2) xref.set(num, { kind: "compressed", objStm: f1, index: f2 });
        else fail(`unsupported XRef entry type ${type}`);
      }
    }
  }

  return dict;
}

class PdfResolver {
  private readonly cache = new Map<number, PdfVal>();
  private readonly objStmCache = new Map<number, ReadonlyMap<number, PdfVal>>();
  private readonly activeObjects = new Set<number>();
  private readonly activeObjStms = new Set<number>();

  constructor(
    private readonly bytes: Uint8Array,
    private readonly xref: ReadonlyMap<number, XrefEntry>,
    private readonly budget: ParseBudget,
  ) {}

  getObject(objNum: number): PdfVal {
    const cached = this.cache.get(objNum);

    if (cached !== undefined) return cached;

    if (this.activeObjects.has(objNum)) fail(`cyclic indirect object reference ${objNum}`);
    const entry = this.xref.get(objNum);

    if (entry === undefined || entry.kind === "free") {
      fail(`missing or free indirect object ${objNum}`);
    }

    this.activeObjects.add(objNum);

    try {
      if (entry.kind === "uncompressed") {
        const val = parseIndirectAt(this.bytes, entry.offset, objNum, this.budget);
        this.cache.set(objNum, val);

        return val;
      }

      const stmMap = this.loadObjStm(entry.objStm);
      const val = stmMap.get(objNum);

      if (val === undefined) fail(`object ${objNum} not found in ObjStm ${entry.objStm}`);
      this.cache.set(objNum, val);

      return val;
    } finally {
      this.activeObjects.delete(objNum);
    }
  }

  resolve(val: PdfVal | undefined): PdfVal | undefined {
    if (val?.kind === "ref") {
      return this.getObject(val.obj);
    }

    return val;
  }

  private loadObjStm(objStmNum: number): ReadonlyMap<number, PdfVal> {
    const cached = this.objStmCache.get(objStmNum);

    if (cached !== undefined) return cached;

    if (this.activeObjStms.has(objStmNum)) fail(`cyclic ObjStm reference ${objStmNum}`);
    this.activeObjStms.add(objStmNum);

    try {
      const stm = this.getObject(objStmNum);

      if (stm.kind !== "stream") {
        fail(`ObjStm ${objStmNum} is not a stream`);
      }

      if (asName(stm.dict.get("Type"), "ObjStm Type") !== "ObjStm") {
        fail(`object ${objStmNum} is not /Type /ObjStm`);
      }

      if (stm.data.includes(37)) fail("ObjStm percent/comment syntax is unsupported");
      const n = asInt(stm.dict.get("N"), "ObjStm N", 1000);
      const first = asInt(stm.dict.get("First"), "ObjStm First", 64 * 1024);

      if (n <= 0 || first <= 0 || first >= stm.data.byteLength) {
        fail(`invalid ObjStm N/First on ${objStmNum}`);
      }

      const headerBytes = stm.data.subarray(0, first);

      if (!headerBytes.every((b) => (b >= 48 && b <= 57) || isPdfWs(b))) {
        fail(`ObjStm ${objStmNum} header contains non-integer bytes`);
      }

      const pairs = bytesToLatin1(headerBytes)
        .replaceAll("\0", " ")
        .trim()
        .split(/[\t\n\f\r ]+/u)
        .map(Number);

      if (pairs.length !== n * 2) fail(`ObjStm ${objStmNum} header pair mismatch`);
      const out = new Map<number, PdfVal>();

      for (let i = 0; i < n; i += 1) {
        const num = pairs[i * 2];
        const relOff = pairs[i * 2 + 1];
        const nextRelOff = pairs[(i + 1) * 2 + 1] ?? stm.data.byteLength - first;

        if (
          num === undefined ||
          relOff === undefined ||
          num <= 0 ||
          num > this.budget.maxIndirectObjects ||
          out.has(num) ||
          nextRelOff <= relOff ||
          first + nextRelOff > stm.data.byteLength
        ) {
          fail(`invalid ObjStm ${objStmNum} entry ${i}`);
        }

        const sub = new SliceParser(
          stm.data,
          first + relOff,
          first + nextRelOff,
          this.budget,
          false,
        );

        out.set(num, sub.parseValue(0));
      }

      this.objStmCache.set(objStmNum, out);

      return out;
    } finally {
      this.activeObjStms.delete(objStmNum);
    }
  }
}

function checkPageBox(
  resolver: PdfResolver,
  val: PdfVal | undefined,
  expected: readonly [number, number, number, number],
  label: string,
): void {
  const arr = asArray(resolver.resolve(val), label);

  if (arr.length !== 4) fail(`${label} must have 4 coordinates`);

  for (let i = 0; i < 4; i += 1) {
    if (asNumber(resolver.resolve(arr[i]), `${label}[${i}]`) !== expected[i]) {
      fail(`${label} dimensions differ from expected [${expected.join(", ")}]`);
    }
  }
}

export function readBoundedPdfPages(
  input: Uint8Array,
  options?: BoundedPdfOptions,
): readonly BoundedPdfPage[] {
  const maxInputBytes = options?.maxInputBytes ?? DEFAULT_LIMITS.maxInputBytes;
  const maxPages = options?.maxPages ?? DEFAULT_LIMITS.maxPages;

  if (input.byteLength === 0 || input.byteLength > maxInputBytes) {
    fail(`input length ${input.byteLength} outside [1, ${maxInputBytes}]`);
  }

  const bytes = new Uint8Array(input);
  const head = bytesToLatin1(bytes.subarray(0, Math.min(16, bytes.byteLength)));

  if (!/^%PDF-1\.[0-7]/u.test(head)) fail("missing %PDF-1.x header");

  const budget: ParseBudget = {
    maxInputBytes,
    maxIndirectObjects: options?.maxIndirectObjects ?? DEFAULT_LIMITS.maxIndirectObjects,
    maxStreamBytes: options?.maxStreamBytes ?? DEFAULT_LIMITS.maxStreamBytes,
    maxTotalDecodedBytes: options?.maxTotalDecodedBytes ?? DEFAULT_LIMITS.maxTotalDecodedBytes,
    maxStreams: options?.maxStreams ?? DEFAULT_LIMITS.maxStreams,
    maxDepth: options?.maxDepth ?? DEFAULT_LIMITS.maxDepth,
    maxValues: options?.maxValues ?? DEFAULT_LIMITS.maxValues,
    streams: 0,
    decodedBytes: 0,
    values: 0,
  };

  const { xref, trailer } = loadXrefAndTrailer(bytes, budget);

  if (trailer.get("Encrypt") !== undefined) fail("encrypted PDFs are unsupported");
  const resolver = new PdfResolver(bytes, xref, budget);
  const catalog = asDict(resolver.resolve(trailer.get("Root")), "Catalog");

  if (asName(catalog.get("Type"), "Catalog Type") !== "Catalog") {
    fail("Root object is not /Type /Catalog");
  }

  const pagesRef = catalog.get("Pages");

  if (pagesRef?.kind !== "ref") {
    fail("Catalog /Pages must be an indirect reference");
  }

  const pageEntries: {
    readonly dict: ReadonlyMap<string, PdfVal>;
    readonly rotate: PdfVal | undefined;
  }[] = [];

  const visitedNodes = new Set<number>();

  const visit = (
    nodeObjNum: number,
    parentObjNum: number | null,
    depth: number,
    inheritedRotate: PdfVal | undefined,
  ): number => {
    if (depth > budget.maxDepth || visitedNodes.has(nodeObjNum) || visitedNodes.size >= 256) {
      fail("cyclic, repeated or excessive page tree");
    }

    visitedNodes.add(nodeObjNum);
    const dict = asDict(resolver.getObject(nodeObjNum), `page tree node ${nodeObjNum}`);
    const declaredParent = dict.get("Parent");

    if (parentObjNum === null) {
      if (declaredParent !== undefined) fail("root Pages node must not have /Parent");
    } else if (declaredParent?.kind !== "ref" || declaredParent.obj !== parentObjNum) {
      fail("page tree node /Parent disagrees with containing node");
    }

    const effectiveRotate = dict.get("Rotate") ?? inheritedRotate;
    const type = asName(dict.get("Type"), `node ${nodeObjNum} Type`);

    if (type === "Page") {
      pageEntries.push({ dict, rotate: effectiveRotate });

      if (pageEntries.length > maxPages) fail(`page count exceeds ${maxPages}`);

      return 1;
    }

    if (type !== "Pages") fail(`unexpected page tree node Type "${type}"`);
    const kids = asArray(resolver.resolve(dict.get("Kids")), `node ${nodeObjNum} Kids`);

    if (kids.length === 0 || kids.length > maxPages) fail("empty or excessive page-tree Kids");
    let count = 0;

    for (const kid of kids) {
      if (kid.kind !== "ref") {
        fail("page-tree Kid must be an indirect reference");
      }

      count += visit(kid.obj, nodeObjNum, depth + 1, effectiveRotate);
    }

    const declaredCount = asNumber(resolver.resolve(dict.get("Count")), "Pages Count");

    if (declaredCount !== count) fail(`Pages Count ${declaredCount} != enumerated ${count}`);

    return count;
  };

  visit(pagesRef.obj, null, 0, undefined);

  if (pageEntries.length === 0) fail("PDF contains 0 pages");

  const expectedBox = options?.expectedMediaBox;
  const pages: BoundedPdfPage[] = [];

  for (const [idx, entry] of pageEntries.entries()) {
    const page = entry.dict;
    const pageNumber = idx + 1;
    const scope = `page ${pageNumber}`;

    if (expectedBox !== undefined) {
      checkPageBox(resolver, page.get("MediaBox"), expectedBox, `${scope} MediaBox`);

      if (page.get("CropBox") !== undefined) {
        checkPageBox(resolver, page.get("CropBox"), expectedBox, `${scope} CropBox`);
      }
    }

    const rotateVal = entry.rotate;

    if (rotateVal !== undefined && asNumber(resolver.resolve(rotateVal), `${scope} Rotate`) !== 0) {
      fail(`${scope} has unsupported rotation`);
    }

    if (page.get("UserUnit") !== undefined) fail(`${scope} has unsupported UserUnit`);

    const contentsVal = resolver.resolve(page.get("Contents"));

    if (contentsVal?.kind !== "stream") {
      fail(`${scope} requires one raw Contents stream`);
    }

    const resources = asDict(resolver.resolve(page.get("Resources")), `${scope} Resources`);
    const fonts = new Map<string, PdfFontWidths>();
    const fontDictVal = resources.get("Font");

    if (fontDictVal !== undefined) {
      const fontDict = asDict(resolver.resolve(fontDictVal), `${scope} Font`);

      for (const [fontName, fontRef] of fontDict.entries()) {
        const font = asDict(resolver.resolve(fontRef), `${scope} Font ${fontName}`);

        if (asName(font.get("Subtype"), `${scope} Font Subtype`) !== "TrueType") {
          fail(`${scope} font ${fontName} is not TrueType`);
        }

        if (asName(font.get("Encoding"), `${scope} Font Encoding`) !== "WinAnsiEncoding") {
          fail(`${scope} font ${fontName} is not WinAnsiEncoding`);
        }

        const firstChar = asInt(resolver.resolve(font.get("FirstChar")), `${scope} FirstChar`, 255);
        const widthsArr = asArray(resolver.resolve(font.get("Widths")), `${scope} Widths`);

        const widths = widthsArr.map((w, i) =>
          asNumber(resolver.resolve(w), `${scope} Width[${i}]`),
        );

        fonts.set(fontName, { firstChar, widths });
      }
    }

    const graphicsStates = new Set<string>();
    const extGStateVal = resources.get("ExtGState");

    if (extGStateVal !== undefined) {
      const extDict = asDict(resolver.resolve(extGStateVal), `${scope} ExtGState`);

      for (const [gsName, gsRef] of extDict.entries()) {
        const gs = asDict(resolver.resolve(gsRef), `${scope} ExtGState ${gsName}`);
        graphicsStates.add(gsName);

        for (const [k, v] of gs.entries()) {
          if (!["Type", "BM", "ca", "CA"].includes(k)) {
            fail(`${scope} unsupported ExtGState key "${k}"`);
          }

          if (k === "Type" && asName(v, "ExtGState Type") !== "ExtGState") {
            fail(`${scope} invalid ExtGState Type`);
          } else if (k === "BM" && asName(v, "ExtGState BM") !== "Normal") {
            fail(`${scope} unsupported blend mode`);
          } else if ((k === "ca" || k === "CA") && asNumber(v, `ExtGState ${k}`) !== 1) {
            fail(`${scope} non-opaque graphics state ${k}`);
          }
        }
      }
    }

    pages.push({
      pageNumber,
      contentLatin1: bytesToLatin1(contentsVal.data),
      fonts,
      graphicsStates,
    });
  }

  return pages;
}
