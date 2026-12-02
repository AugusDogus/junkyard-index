import { expect, test } from "bun:test";
import { Effect } from "effect";
import { cards } from "./documents.ts";
import { directory } from "./discovery.ts";
import { readUrgiisCensus } from "./census.ts";
import { URGIIS_TENANTS } from "./tenant.ts";

const site = URGIIS_TENANTS.norbs;
const makePath = "/parts/CHRYSLER/";
const publishedPath = makePath + "TOWN_-and_COUNTRY/";
const requestPath = makePath + "TOWN_&_COUNTRY/";
const empty = "No Results Found. Try Browsing Our Parts Or Search Again";

const card =
  '<div class="card-price"><div class="car-details"><b>Year:</b>2011<br><b>Make/Model:</b>CHRYSLER TOWN &amp; COUNTRY<br><b>Stock:</b>A17<br><b>Purchase Date:</b>11/05/26<br></div></div>';

function document(path: string, content: string) {
  return {
    url: new URL(path, site.origin).href,
    html: `<html><head><title>Latest Arrivals</title><script>var urgid = 'EE91';</script></head><body>${content}</body></html>`,
  };
}

function menu(path: string, region: string, href: string, label: string, count: number) {
  return document(
    path,
    `<div id="iiscont"><div ${region}><a href="${href}">${label} <span class="badge">${count}</span></a></div></div>`,
  );
}

function fixture() {
  const owner = document(site.ownerPath, site.ownerClaims.join(" "));
  const makes = menu(site.makesPath, 'class="iisMakesMenu"', makePath, "CHRYSLER", 1);
  const models = menu(makePath, 'id="menumodellist"', publishedPath, "TOWN &amp; COUNTRY", 1);

  return [
    owner,
    makes,
    document(site.arrivalsPath, empty),
    models,
    document(requestPath, `<div id="iiscont">${card}</div>`),
    owner,
    makes,
    models,
  ];
}

function replay(rows: ReturnType<typeof fixture>) {
  const records = rows.values();

  return readUrgiisCensus(site, () => Promise.resolve(records.next().value));
}

async function failure(rows: ReturnType<typeof fixture>) {
  return Effect.runPromise(replay(rows).pipe(Effect.flip));
}

test("reads both directory passes in order and retains the published model identity", async () => {
  const rows = fixture();
  const result = await Effect.runPromise(replay(rows));
  expect(result.responses).toBe(8);
  expect(result.bytes).toBe(rows.reduce((n, row) => n + Buffer.byteLength(row.html), 0));
  expect(result.pages).toMatchObject([
    {
      model: { path: publishedPath, label: "TOWN & COUNTRY", count: 1 },
      records: [
        {
          years: ["2011"],
          titles: ["CHRYSLER TOWN & COUNTRY"],
          stock: "A17",
          purchaseDate: "11/05/26",
        },
      ],
    },
  ]);
  expect(result.arrivals).toEqual([]);
  expect(result.badgeDrift).toEqual({ makes: 0, models: 0 });
});

test("rejects the published slug when the native request requires a literal ampersand", async () => {
  const rows = fixture();
  rows[4] = document(publishedPath, `<div id="iiscont">${card}</div>`);
  expect(await failure(rows)).toMatchObject({
    url: new URL(requestPath, site.origin).href,
    message: expect.stringContaining("URL"),
  });
});

test("requires the official supplier and owner on the closing response and the complete closing directory", async () => {
  const rows = fixture();
  rows[5] = document(site.ownerPath, "Another yard");
  expect((await failure(rows)).message).toContain("ownership");
  rows[5] = {
    url: site.origin + "/",
    html: document("/", site.ownerClaims.join(" ")).html.replace(
      "var urgid = 'EE91'",
      "var urgid = 'MS06'",
    ),
  };
  expect((await failure(rows)).message).toContain("supplier identity");
  expect((await failure(fixture().slice(0, -1))).message).toContain("Missing");
  expect((await failure([...fixture(), document("/", empty)])).message).toContain("Unexpected");
});

test("rejects newly advertised model identities and excess badge drift at closing", async () => {
  const rows = fixture();
  rows[7] = menu(makePath, 'id="menumodellist"', publishedPath, "DIFFERENT", 1);
  expect((await failure(rows)).message).toContain("label");
  rows[7] = menu(makePath, 'id="menumodellist"', publishedPath, "TOWN &amp; COUNTRY", 5);
  expect((await failure(rows)).message).toContain("above the limit 3");
  rows[7] = menu(makePath, 'id="menumodellist"', publishedPath, "TOWN &amp; COUNTRY", 4);
  expect((await Effect.runPromise(replay(rows))).badgeDrift.models).toBe(3);
});

test("requires an owned model directory and complete native controls", async () => {
  const rows = fixture();
  rows[3] = menu(
    makePath,
    'id="menumodellist"',
    "https://example.org" + publishedPath,
    "TOWN &amp; COUNTRY",
    1,
  );
  expect((await failure(rows)).message).toContain("destination");
  rows[3] = document(makePath, '<div id="iiscont"><button rel="next">More models</button></div>');
  expect((await failure(rows)).message).toContain("continuation");
});

test("blocks native 30-card and 500-card truncation and requires a fresh read for an ordinary empty model", async () => {
  const rows = fixture();
  const path = makePath + "OTHER/";
  rows[3] = menu(makePath, 'id="menumodellist"', path, "OTHER", 31);
  rows[4] = document(path, `<div id="iiscont">${card.repeat(30)}</div>`);
  expect((await failure(rows)).message).toContain("30-card");
  rows[4] = document(path, `<div id="iiscont">${card.repeat(500)}</div>`);
  expect((await failure(rows)).message).toContain("500-card");
  rows[4] = document(path, `<div id="iiscont">${empty}</div>`);
  expect((await failure(rows)).message).toContain("fresh read");
});

test("holds both opening and closing unreachable counts to 1% of model badges", async () => {
  const rows = fixture();
  rows[4] = document(requestPath, `<div id="iiscont">${empty}</div>`);
  expect((await failure(rows)).message).toContain("1/1");
  rows[3] = menu(makePath, 'id="menumodellist"', publishedPath, "TOWN &amp; COUNTRY", 0);
  expect((await failure(rows)).message).toContain("1/1");
});

test("rejects mixed donor templates and orphan donor identity regions", async () => {
  const rows = fixture();
  rows[4] = document(
    requestPath,
    `<div id="iiscont">${card}<div class="aps-la-card-premium"><div class="aps-la-car-details"></div></div></div>`,
  );
  expect((await failure(rows)).message).toContain("mixes incompatible card layouts");
  rows[4] = document(
    requestPath,
    `<div id="iiscont">${card}<div class="aps-la-car-details"></div></div>`,
  );
  expect((await failure(rows)).message).toContain("outside accounted donor cards");
});

test("accepts Higgins' qualified arrivals title only on its own site", () => {
  const tenant = URGIIS_TENANTS.higgins;

  const html = document(site.arrivalsPath, empty)
    .html.replace("Latest Arrivals", "New Arrivals, Recycled Vehicles - Higgins Auto Parts")
    .replace(site.urgid, tenant.urgid);

  expect(cards(html, tenant, "arrivals")).toEqual([]);
  expect(() => cards(html.replace(tenant.urgid, site.urgid), site, "arrivals")).toThrow("title");
  expect(() => cards(html.replace("Higgins Auto Parts", "Other Yard"), tenant, "arrivals")).toThrow(
    "title",
  );
});

test("normalizes Stroud's slashless used-parts make without changing the model path", () => {
  const tenant = URGIIS_TENANTS.stroud;
  const asStroud = (html: string) => html.replace(site.urgid, tenant.urgid);
  const make = { path: "/used-parts/ACURA/", label: "ACURA", count: 1 };
  const root = menu(tenant.makesPath, 'class="iisMakesMenu"', "/used-parts/ACURA", "ACURA", 1);
  expect(directory(asStroud(root.html), tenant)).toEqual([make]);
  const model = menu(make.path, 'id="menumodellist"', "/used-parts/ACURA/MDX", "MDX", 1);
  expect(directory(asStroud(model.html), tenant, make)).toEqual([
    { path: "/used-parts/ACURA/MDX", label: "MDX", count: 1 },
  ]);
});

test("only an empty arrivals window may omit its listing shell around the inquiry modal", () => {
  const modal = '<div id="inquireModal"></div>';
  const html = (v: string) => document(site.arrivalsPath, v).html;
  expect(cards(html(modal), site, "arrivals")).toEqual([]);

  for (const extra of [modal, '<div id="vehicleCount">0</div>', '<div class="card-deck"></div>'])
    expect(() => cards(html(modal + extra), site, "arrivals")).toThrow();
  expect(() => cards(html('<div id="iiscont">' + modal + "</div>"), site, "model")).toThrow();
});
