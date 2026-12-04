import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { Effect } from "effect";
import { readCentralCensus } from "./census.ts";

const origin = "https://centralautoliq.com";
const make = "/used-parts/FORD";
const modelNames = ["F150", "MUSTANG"] as const;

const doc = (body: string) =>
  `<html><body>Central Auto Liquidators <a href="tel:9738273696">Phone</a> 245 Davis Road, Franklin 07416 On-Site <a href="/used-parts/">Parts</a><script>var urgid='DD15';</script>${body}</body></html>`;

const link = (kind: "make" | "model", path: string, label: string, count: number) =>
  `<a class="aps-${kind}-link" href="${path}"><span class="aps-make-link__label">${label}</span><span class="aps-make-link__count">${count}</span></a>`;

const digest = <A>(value: A) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

test("a cold census follows the literal menus, closes owner and directory, and matches the terminal cursor fingerprint", async () => {
  const root = doc(""),
    directory = doc(link("make", make, "FORD", 1985));

  const groups = modelNames.map((label, i) => {
    const count = i === 0 ? 1000 : 985,
      path = make + "/" + label;

    const records = Array.from({ length: count }, (_, j) => {
      const n = 1000 * i + j,
        vin = "1HGCM82633A" + String(n).padStart(6, "0"),
        stock = "S" + n;

      return [vin, "2003", "FORD " + label, stock, path + "/" + stock + "/2003", null] as const;
    });

    const cards = records.map(
      ([vin, year, title, stock, destination]) =>
        `<div class="aps-la-card-wrapper"><div class="aps-la-card-premium"><a class="aps-la-card-link-premium" href="${origin}${destination}"><p class="aps-la-subtitle-premium--vin">VIN: ${vin}</p><h3 class="aps-la-title-premium">${title}</h3><div class="aps-la-right-val-premium">${year}</div><div class="aps-la-stat--stock"><div class="aps-la-stat-value">${stock}</div></div></a></div></div>`,
    );

    return {
      label,
      count,
      path,
      records,
      body: doc("<h1>FORD " + label + '</h1><div class="aps-la-grid">' + cards.join("") + "</div>"),
    };
  });

  const menu = doc(groups.map((g) => link("model", g.path, g.label, g.count)).join(""));

  const pages = [
    { url: origin + "/", body: root },
    { url: origin + "/used-parts/", body: directory },
    { url: origin + make, body: menu },
    ...groups.map((g) => ({ url: origin + g.path, body: g.body })),
    { url: origin + "/", body: root },
    { url: origin + "/used-parts/", body: directory },
  ];

  let reads = 0;

  const output = await Effect.runPromise(
    readCentralCensus(20000, null, (url) =>
      Effect.sync(() => {
        const page = pages[reads++];

        if (!page || page.url !== url) throw new Error("Unexpected Central census request");

        return page.body;
      }),
    ),
  );

  expect(output.requests).toBe(pages.length);
  expect(output.vehicles).toHaveLength(1985);
  expect(output.fingerprint).toBe(
    digest(
      groups.map(({ label, path, count, records }) => [
        JSON.stringify([make, "FORD", path, label]),
        count,
        digest({ hash: digest(records), records }),
      ]),
    ),
  );
});
