import { describe, expect, test } from "bun:test";
import { deflateSync } from "node:zlib";
import { Predicate } from "effect";
import { MILLERSTOWN_SOURCE } from "./millerstown.ts";

function buildMillerstownPdf(rows: readonly (readonly [number, string][])[]): Uint8Array {
  const ops: string[] = ["q /GS1 gs"];

  for (const [rIdx, cells] of rows.entries()) {
    const y = (544.08 - rIdx * 18.84).toFixed(2);

    for (const [x, text] of cells) {
      ops.push(`BT /F1 11.28 Tf 1 0 0 1 ${x} ${y} Tm [(${text})] TJ ET`);
    }
  }

  ops.push("Q");
  const compressed = deflateSync(Buffer.from(ops.join("\n"), "latin1"));
  const widths = Array.from({ length: 95 }, () => 500).join(" ");

  const objects = [
    "1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n",
    "2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n",
    "3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 792 612] /Resources << /Font << /F1 4 0 R >> /ExtGState << /GS1 5 0 R >> >> /Contents 6 0 R >>\nendobj\n",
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

  const pre = Buffer.from(
    `6 0 obj\n<< /Length ${compressed.byteLength} /Filter /FlateDecode >>\nstream\n`,
    "latin1",
  );

  const suf = Buffer.from("\nendstream\nendobj\n", "latin1");
  parts.push(pre, compressed, suf);
  cursor += pre.byteLength + compressed.byteLength + suf.byteLength;

  const xrefStart = cursor;

  const xref = [
    `xref\n0 ${offsets.length}\n`,
    "0000000000 65535 f \n",
    ...offsets.slice(1).map((o) => `${String(o).padStart(10, "0")} 00000 n \n`),
    `trailer\n<< /Size ${offsets.length} /Root 1 0 R >>\nstartxref\n${xrefStart}\n%%EOF\n`,
  ].join("");

  parts.push(Buffer.from(xref, "latin1"));

  return new Uint8Array(Buffer.concat(parts));
}

describe("millerstown unified-engine source", () => {
  test("parses root guard, inventory PDF discovery, and binary PDF rows cleanly without UTF-8 corruption", () => {
    const ownerDivs = `<div id="site_title">Millerstown Pic-A-Part Yard</div><div id="text-4">Location: 3148 Lardintown Road Tarentum, PA 15084</div><div id="text-5">Contact Us: Tel: 724-224-4777 Fax: 724-224-4154</div>`;
    const rootHtml = `<html><head><link rel="canonical" href="http://picapartyard.com/"></head><body>${ownerDivs}<p>We are a self-service salvage yard</p><a href="/vehicles-on-premises/">Vehicles</a></body></html>`;
    const pdfUrl = "http://picapartyard.com/wp-content/uploads/2026/inv.pdf";
    const invHtml = `<html><head><title>Vehicles on Premises</title><link rel="canonical" href="http://picapartyard.com/vehicles-on-premises/"></head><body>${ownerDivs}<h1>Vehicles on Premises</h1><a href="${pdfUrl}">Download PDF</a><iframe src="https://docs.google.com/viewer?url=${encodeURIComponent(pdfUrl)}"></iframe></body></html>`;

    const start = MILLERSTOWN_SOURCE.start();
    const startPage = start.pages[0];

    if (startPage === undefined) throw new Error("expected start page");

    const o1 = MILLERSTOWN_SOURCE.read(
      startPage,
      {
        finalUrl: startPage.url,
        status: 200,
        fetchedAt: Date.parse("2026-12-29T06:00:00.000Z"),
        cache: { cfCacheStatus: null, ageSeconds: null },
        contentType: "text/html",
        bytes: rootHtml.length,
        body: rootHtml,
      },
      { state: undefined },
    );

    if (o1 instanceof Promise) throw new Error("unexpected async");
    const invPage = o1.next?.[0];

    if (invPage === undefined) throw new Error("expected inventory page");
    expect(invPage.url).toBe("http://picapartyard.com/vehicles-on-premises/");

    const o2 = MILLERSTOWN_SOURCE.read(
      invPage,
      {
        finalUrl: invPage.url,
        status: 200,
        fetchedAt: Date.parse("2026-12-29T06:00:00.000Z"),
        cache: { cfCacheStatus: null, ageSeconds: null },
        contentType: "text/html",
        bytes: invHtml.length,
        body: invHtml,
      },
      { state: undefined },
    );

    if (o2 instanceof Promise) throw new Error("unexpected async");
    const pdfPage = o2.next?.[0];

    if (pdfPage === undefined) throw new Error("expected PDF page");
    expect(pdfPage.expectedMime).toBe("application/pdf");

    const pdfBytes = buildMillerstownPdf([
      [
        [52.44, "Inventory"],
        [106.7, "VIN"],
        [231.62, "Type"],
        [271.37, "Make"],
        [314.57, "Model"],
        [360.53, "Year"],
        [409.25, "Color"],
        [461.35, "Trim"],
        [504.55, "Engine"],
        [551.83, "Trans"],
        [592.39, "Style"],
      ],
      [
        [52.44, "2602012"],
        [106.7, "JH4DC4456YS013792"],
        [231.62, "Car"],
        [271.37, "Acura"],
        [314.57, "Integra"],
        [360.53, "2000"],
        [409.25, "Maroon"],
        [504.55, "1.8 4L"],
        [551.83, "Auto"],
      ],
    ]);

    const o3 = MILLERSTOWN_SOURCE.read(
      pdfPage,
      {
        finalUrl: pdfUrl,
        status: 200,
        fetchedAt: Date.parse("2026-12-29T06:00:00.000Z"),
        cache: { cfCacheStatus: null, ageSeconds: null },
        contentType: "application/pdf",
        bytes: pdfBytes.byteLength,
        body: "",
        rawBytes: pdfBytes,
      },
      { state: undefined },
    );

    if (o3 instanceof Promise) throw new Error("unexpected async");
    expect(o3.cars?.length).toBe(1);

    const yard =
      MILLERSTOWN_SOURCE.yards.kind === "static" ? MILLERSTOWN_SOURCE.yards.yards[0] : undefined;

    const firstCar = o3.cars?.[0];

    if (yard === undefined || firstCar === undefined) throw new Error("expected yard and car");
    const veh = MILLERSTOWN_SOURCE.toVehicle(firstCar.row, yard);
    expect(Predicate.isTagged("Accepted")(veh)).toBe(true);

    if (Predicate.isTagged("Accepted")(veh)) {
      expect(veh.vehicle.vin).toBe("JH4DC4456YS013792");
      expect(veh.vehicle.make).toBe("Acura");
      expect(veh.vehicle.model).toBe("Integra");
      expect(veh.vehicle.color).toBe("Maroon");
    }
  });
});
