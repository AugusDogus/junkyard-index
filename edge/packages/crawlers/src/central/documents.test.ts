import { expect, test } from "bun:test";
import { Effect } from "effect";
import {
  readCentralMakes,
  readCentralModel,
  readCentralModels,
  readCentralRoot,
} from "./documents.ts";

const make = { path: "/used-parts/ACURA", label: "ACURA", count: 1 };
const model = { path: "/used-parts/ACURA/ILX", label: "ILX", count: 1 };

const document = (body: string) =>
  `<html><body><h1>Central Auto Liquidators</h1><a href="tel:9738273696">Call</a><p>245 Davis Road, Franklin NJ 07416. On-Site</p><a href="/used-parts/">Parts</a><script>var urgid = 'DD15';</script>${body}</body></html>`;

const control = (kind: string, path: string, label: string) =>
  `<a class="aps-${kind}-link" href="${path}"><span class="aps-make-link__label">${label}</span><span class="aps-make-link__count">1</span></a>`;

const card = `<div class="aps-la-card-wrapper"><div class="aps-la-card-premium"><a class="aps-la-card-link-premium" href="https://centralautoliq.com/used-parts/ACURA/ILX/ST1/2003"><h3 class="aps-la-title-premium">ACURA ILX</h3><p class="aps-la-subtitle-premium--vin">VIN: 1HGCM82633A000001</p><div class="aps-la-right-val-premium"><span>Year</span>2003</div><div class="aps-la-stat--stock"><div class="aps-la-stat-value">ST1</div></div></a></div></div>`;
const page = document('<h1>Used ACURA ILX</h1><div class="aps-la-grid">' + card + "</div>");

test("reads the Franklin owner, make and model controls and the donor named on the listing", () => {
  expect(Effect.runSync(readCentralRoot(document("")))).toHaveLength(64);
  expect(
    Effect.runSync(readCentralMakes(document(control("make", make.path, make.label)))),
  ).toEqual([make]);
  expect(
    Effect.runSync(readCentralModels(document(control("model", model.path, model.label)), make)),
  ).toEqual([model]);
  const result = Effect.runSync(readCentralModel(page, make, model));
  expect(result.records).toEqual([
    ["1HGCM82633A000001", "2003", "ACURA ILX", "ST1", "/used-parts/ACURA/ILX/ST1/2003", null],
  ]);
});

test("rejects a changed supplier, a foreign make, and controls belonging to another make", () => {
  expect(
    Effect.runSync(Effect.flip(readCentralRoot(document("").replace("DD15", "DD16"))))._tag,
  ).toBe("InvalidCentralDocument");
  expect(
    Effect.runSync(
      Effect.flip(
        readCentralMakes(document(control("make", "https://example.org" + make.path, "ACURA"))),
      ),
    ).url,
  ).toBe("https://centralautoliq.com/used-parts/");
  expect(
    Effect.runSync(
      Effect.flip(
        readCentralModels(document(control("model", "/used-parts/HONDA/FIT", "FIT")), make),
      ),
    ).message,
  ).toContain("make binding");
});

test("rejects extra inventory pages, missing donors, and unclassified nested card wrappers", () => {
  for (const html of [
    page.replace("</body>", '<a rel="next" href="?page=2">Next</a></body>'),
    page.replace(card, ""),
    page.replace(
      card,
      card.replace(
        '<div class="aps-la-card-wrapper">',
        '<div class="aps-la-card-wrapper"><div class="aps-la-card-wrapper"></div>',
      ),
    ),
  ]) {
    expect(Effect.runSync(Effect.flip(readCentralModel(html, make, model)))._tag).toBe(
      "InvalidCentralDocument",
    );
  }
});

test("bounds document bytes before scanning for supplier declarations or markup", () => {
  const oversized = "é".repeat(1024 * 1024 + 1);
  expect(Effect.runSync(Effect.flip(readCentralRoot(oversized))).message).toContain("oversized");
});
