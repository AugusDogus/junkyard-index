import { describe, expect, test } from "bun:test";
import { deflateSync } from "node:zlib";
import { Effect, Result } from "effect";
import { EngineLimits } from "./limits.ts";
import { readBoundedPdfPages } from "./pdf.ts";
import { PageBody, type PageRequest, type SiteConfig } from "./public.ts";
import {
  EngineTransport,
  TransportFailure,
  createChunkTransportSession,
  createHttpTransportAdapter,
  type TransportAdapter,
  type TransportRegistry,
} from "./transport.ts";

function buildMinimalPdf(options?: {
  readonly contentStream?: string;
  readonly encrypt?: boolean;
  readonly mediaBox?: readonly [number, number, number, number];
  readonly rotate?: number;
  readonly parentRotate?: number;
  readonly rawFilter?: string;
}): Uint8Array {
  const streamText =
    options?.contentStream ?? "BT /F1 11.28 Tf 1 0 0 1 52.44 544.08 Tm [(OK)] TJ ET";

  const compressed = deflateSync(Buffer.from(streamText, "latin1"));
  const filter = options?.rawFilter ?? "/FlateDecode";
  const box = options?.mediaBox ?? [0, 0, 792, 612];
  const rotateEntry = options?.rotate !== undefined ? ` /Rotate ${options.rotate}` : "";

  const parentRotateEntry =
    options?.parentRotate !== undefined ? ` /Rotate ${options.parentRotate}` : "";

  const widths = Array.from({ length: 95 }, () => 500).join(" ");

  const objects: string[] = [
    "1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n",
    `2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1${parentRotateEntry} >>\nendobj\n`,
    `3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [${box.join(" ")}]${rotateEntry} /Resources << /Font << /F1 4 0 R >> /ExtGState << /GS1 5 0 R >> >> /Contents 6 0 R >>\nendobj\n`,
    `4 0 obj\n<< /Type /Font /Subtype /TrueType /Encoding /WinAnsiEncoding /FirstChar 32 /Widths [${widths}] >>\nendobj\n`,
    "5 0 obj\n<< /Type /ExtGState /BM /Normal /ca 1 /CA 1 >>\nendobj\n",
  ];

  const header = "%PDF-1.7\n";
  const parts: Uint8Array[] = [Buffer.from(header, "latin1")];
  const offsets: number[] = [0];
  let cursor = header.length;

  for (const obj of objects) {
    offsets.push(cursor);
    const buf = Buffer.from(obj, "latin1");
    parts.push(buf);
    cursor += buf.byteLength;
  }

  offsets.push(cursor);

  const sPrefix = Buffer.from(
    `6 0 obj\n<< /Length ${compressed.byteLength} /Filter ${filter} >>\nstream\n`,
    "latin1",
  );

  const sSuffix = Buffer.from("\nendstream\nendobj\n", "latin1");
  parts.push(sPrefix, compressed, sSuffix);
  cursor += sPrefix.byteLength + compressed.byteLength + sSuffix.byteLength;

  const xrefStart = cursor;

  const xrefLines = [
    `xref\n0 ${offsets.length}\n`,
    "0000000000 65535 f \n",
    ...offsets.slice(1).map((off) => `${String(off).padStart(10, "0")} 00000 n \n`),
  ];

  const encryptEntry = options?.encrypt === true ? " /Encrypt 99 0 R" : "";
  const trailer = `trailer\n<< /Size ${offsets.length} /Root 1 0 R${encryptEntry} >>\nstartxref\n${xrefStart}\n%%EOF\n`;
  parts.push(Buffer.from(xrefLines.join("") + trailer, "latin1"));

  return new Uint8Array(Buffer.concat(parts));
}

describe("readBoundedPdfPages", () => {
  test("parses FlateDecode content streams, WinAnsi fonts, and ExtGState", () => {
    const pdf = buildMinimalPdf();
    const pages = readBoundedPdfPages(pdf, { expectedMediaBox: [0, 0, 792, 612] });

    expect(pages.length).toBe(1);
    expect(pages[0]?.pageNumber).toBe(1);
    expect(pages[0]?.contentLatin1).toContain("[(OK)] TJ");
    expect(pages[0]?.fonts.get("F1")?.firstChar).toBe(32);
    expect(pages[0]?.graphicsStates.has("GS1")).toBe(true);
  });

  test("fails closed on encrypted, rotated, mismatched MediaBox, unsupported filter, or truncated PDFs", () => {
    expect(() => readBoundedPdfPages(buildMinimalPdf({ encrypt: true }))).toThrow(/encrypted/iu);
    expect(() => readBoundedPdfPages(buildMinimalPdf({ rotate: 90 }))).toThrow(/rotation/iu);
    expect(() =>
      readBoundedPdfPages(buildMinimalPdf({ mediaBox: [0, 0, 612, 792] }), {
        expectedMediaBox: [0, 0, 792, 612],
      }),
    ).toThrow(/MediaBox/iu);
    expect(() => readBoundedPdfPages(buildMinimalPdf({ rawFilter: "/ASCIIHexDecode" }))).toThrow(
      /unsupported stream filter/iu,
    );
    expect(() => readBoundedPdfPages(Buffer.from("not a pdf"))).toThrow(/%PDF-1/iu);

    const truncated = buildMinimalPdf().subarray(0, 64);
    expect(() => readBoundedPdfPages(truncated)).toThrow(/%%EOF/iu);
  });

  test("fails closed quickly on blanked trailer, massive numeric array, cyclic ObjStm, and inherited /Rotate", () => {
    // 1. Blanked trailer keyword must fail closed immediately without looping forever.
    const valid = buildMinimalPdf();

    const blankedTrailer = Buffer.from(
      Buffer.from(valid).toString("latin1").replace("trailer", "       "),
      "latin1",
    );

    const t0 = performance.now();
    expect(() => readBoundedPdfPages(new Uint8Array(blankedTrailer))).toThrow(/xref|trailer/iu);
    expect(performance.now() - t0).toBeLessThan(100);

    // 2. Massive numeric array exceeds maxValues cap before blowing up memory.
    const manyZeros = Array.from({ length: 500 }, () => "0").join(" ");
    const arrayObj = `1 0 obj\n<< /Type /Catalog /Pages 2 0 R /Junk [${manyZeros}] >>\nendobj\n`;
    const header = "%PDF-1.7\n";
    const off1 = header.length;
    const xrefStart = off1 + arrayObj.length;

    const arrayPdf = Buffer.from(
      `${header}${arrayObj}xref\n0 2\n0000000000 65535 f \n${String(off1).padStart(10, "0")} 00000 n \ntrailer\n<< /Size 2 /Root 1 0 R >>\nstartxref\n${xrefStart}\n%%EOF\n`,
      "latin1",
    );

    expect(() => readBoundedPdfPages(new Uint8Array(arrayPdf), { maxValues: 100 })).toThrow(
      /values exceed/iu,
    );

    // 3. Self-referencing object stream (object 1 compressed inside ObjStm 1) fails closed without stack overflow.
    const xrefData = new Uint8Array([
      0,
      0,
      0,
      0, // obj 0: free
      2,
      0,
      1,
      0, // obj 1: compressed inside ObjStm 1 index 0
      1,
      0,
      9,
      0, // obj 2: XRef stream itself at offset 9
    ]);

    const xrefStreamOff = header.length;

    const pre = Buffer.from(
      `${header}2 0 obj\n<< /Type /XRef /Size 3 /W [1 2 1] /Root 1 0 R /Length ${xrefData.byteLength} >>\nstream\n`,
      "latin1",
    );

    const suf = Buffer.from(`\nendstream\nendobj\nstartxref\n${xrefStreamOff}\n%%EOF\n`, "latin1");

    const cyclicPdf = new Uint8Array(Buffer.concat([pre, xrefData, suf]));
    expect(() => readBoundedPdfPages(cyclicPdf)).toThrow(/cyclic/iu);

    // 4. Inherited /Rotate 90 on parent /Pages node fails closed even when child /Page omits /Rotate.
    expect(() => readBoundedPdfPages(buildMinimalPdf({ parentRotate: 90 }))).toThrow(/rotation/iu);
  });
});

describe("engine transport extensions (binary PDF, userAgentProfile, cookie merge, HTTP 206)", () => {
  test("preserves exact binary PDF bytes without UTF-8 corruption, applies userAgentProfile, merges per-page cookies, and rejects HTTP 206/Content-Range", async () => {
    const rawPdf = new Uint8Array([
      0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37, 0xff, 0xfe, 0x80, 0x00,
    ]);

    const seenHeaders: Record<string, string>[] = [];

    const adapter = createHttpTransportAdapter(async (input, init) => {
      const url = input instanceof URL ? input.href : String(input);
      const hdrs: Record<string, string> = {};

      if (init?.headers && !(init.headers instanceof Headers) && !Array.isArray(init.headers)) {
        for (const [k, v] of Object.entries(init.headers)) hdrs[k.toLowerCase()] = String(v);
      }

      seenHeaders.push(hdrs);

      if (url.endsWith("/file.pdf")) {
        return new Response(rawPdf, {
          status: 200,
          headers: {
            "content-type": "application/pdf",
            "set-cookie": "session=abc; Path=/",
          },
        });
      }

      if (url.endsWith("/partial")) {
        return new Response("partial", {
          status: 206,
          headers: { "content-type": "text/html", "content-range": "bytes 0-6/100" },
        });
      }

      return new Response("<html></html>", {
        status: 200,
        headers: { "content-type": "text/html" },
      });
    });

    const transports: TransportRegistry = {
      adapters: new Map<SiteConfig["transport"], TransportAdapter>([["http", adapter]]),
    };

    const limits = Effect.runSync(
      EngineLimits.resolve({ spacingMs: { value: 0, reason: "Unit test without spacing." } }),
    );

    const session = createChunkTransportSession(1_000);

    const site: SiteConfig = {
      baseUrl: "https://pdf.example",
      platform: "test",
      transport: "http",
      userAgentProfile: "bot",
    };

    const pdfPage: PageRequest = {
      key: "p1",
      kind: "listing",
      url: "https://pdf.example/file.pdf",
      expectedMime: "application/pdf",
    };

    const pdfBody = await Effect.runPromise(
      EngineTransport.executePage({
        site,
        page: pdfPage,
        limits,
        transports,
        session,
        now: () => 1_000,
        sleep: () => Effect.void,
      }),
    );

    expect(PageBody.readBytes(pdfBody)).toEqual(rawPdf);
    expect(seenHeaders[0]?.["user-agent"]).toBe("JunkyardIndex/1.0");
    expect(seenHeaders[0]?.accept).toBe("application/pdf");

    // Next request carries explicit cookie merged with session cookie jar.
    const cookiePage: PageRequest = {
      key: "p2",
      kind: "listing",
      url: "https://pdf.example/next",
      expectedMime: "text/html",
      extraHeaders: { Cookie: "fnx_location=2" },
    };

    await Effect.runPromise(
      EngineTransport.executePage({
        site,
        page: cookiePage,
        limits,
        transports,
        session,
        now: () => 1_000,
        sleep: () => Effect.void,
      }),
    );

    expect(seenHeaders[1]?.cookie).toBe("fnx_location=2; session=abc");

    // HTTP 206 partial response fails closed.
    const partialRes = await Effect.runPromise(
      Effect.result(
        EngineTransport.executePage({
          site,
          page: {
            key: "p3",
            kind: "listing",
            url: "https://pdf.example/partial",
            expectedMime: "text/html",
          },
          limits,
          transports,
          session,
          now: () => 1_000,
          sleep: () => Effect.void,
        }),
      ),
    );

    expect(Result.isFailure(partialRes)).toBe(true);

    if (Result.isFailure(partialRes)) {
      expect(TransportFailure.$is("HttpError")(partialRes.failure)).toBe(true);
    }
  });
});
