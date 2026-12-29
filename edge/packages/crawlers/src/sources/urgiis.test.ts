import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { VerifiedYardOutcomes } from "../engine/brand.ts";
import {
  EngineProgress,
  type EngineCursorEnvelope,
  type StagedVehicleEntry,
} from "../engine/progress.ts";
import type {
  CensusVehicle,
  KeptYardReason,
  PriorRunSnapshot,
  TransportKind,
} from "../engine/public.ts";
import { ChunkRunOutcome, runEngineChunk } from "../engine/runner.ts";
import {
  createHttpTransportAdapter,
  type TransportAdapter,
  type TransportRegistry,
} from "../engine/transport.ts";
import { URGIIS_TENANTS, type UrgiisTenantConfig } from "../platforms/urgiis-tenants.ts";
import { createInMemoryPartStore } from "../testing/replay.ts";
import { URGIIS_SOURCE, createUrgiisSource } from "./urgiis.ts";

const DAY = "2026-12-29" as const;

// Valid 17-char check-digit VIN generator for deterministic tests.
function makeVin(seed: number): string {
  const weights = [8, 7, 6, 5, 4, 3, 2, 10, 0, 9, 8, 7, 6, 5, 4, 3, 2] as const;
  const letters = "ABCDEFGHJKLMNPRSTUVWXYZ";
  const values = "12345678123457923456789";
  const prefix8 = "1FA6P8CF";
  const suffix8 = `H5${String(100000 + seed).slice(-6)}`;
  const draft = `${prefix8}0${suffix8}`;
  let sum = 0;

  for (let i = 0; i < 17; i += 1) {
    const ch = draft[i] ?? "0";
    const val = /^\d$/u.test(ch) ? Number(ch) : Number(values[letters.indexOf(ch)]);
    sum += val * (weights[i] ?? 0);
  }

  const rem = sum % 11;
  const check = rem === 10 ? "X" : String(rem);

  return `${prefix8}${check}${suffix8}`;
}

function ownerHtml(urgid: string, claims: readonly string[]): string {
  return `<!doctype html><html><head><script>var urgid = '${urgid}';</script></head><body><h1>${claims.join(" - ")}</h1></body></html>`;
}

function makesHtml(
  urgid: string,
  makes: readonly { readonly path: string; readonly label: string; readonly count: number }[],
  premium = false,
): string {
  const items = makes
    .map((m) =>
      premium
        ? `<a href="${m.path}"><span class="aps-make-link__label">${m.label}</span><span class="aps-make-link__count">${m.count}</span></a>`
        : `<a href="${m.path}">${m.label} <span class="badge">${m.count}</span></a>`,
    )
    .join("");

  return `<!doctype html><html><head><script>var urgid = '${urgid}';</script></head><body><div id="iiscont"><div class="iisMakesMenu">${items}</div></div></body></html>`;
}

function menuHtml(
  urgid: string,
  models: readonly { readonly path: string; readonly label: string; readonly count: number }[],
): string {
  const items = models
    .map((m) => `<a href="${m.path}">${m.label} <span class="badge">${m.count}</span></a>`)
    .join("");

  return `<!doctype html><html><head><script>var urgid = '${urgid}';</script></head><body><div id="iiscont"><div id="menumodellist">${items}</div></div></body></html>`;
}

interface CardSpec {
  readonly vin: string;
  readonly year: number;
  readonly title: string;
  readonly stock: string;
  readonly dest: string;
  readonly image?: string | undefined;
  readonly date?: string | undefined;
}

function classicCardsHtml(
  urgid: string,
  cards: readonly CardSpec[],
  surface: "model" | "arrivals" = "model",
  arrivalsTitle = "Latest Arrivals",
): string {
  const body =
    cards.length === 0
      ? `<h3>No Results Found. Try Browsing Our Parts Or Search Again</h3>`
      : `<div class="card-deck">${cards
          .map(
            (c) =>
              `<div class="card-price">${
                c.image !== undefined ? `<div class="card-img"><img src="${c.image}"></div>` : ""
              }<div class="car-details"><b>Year:</b> ${c.year}<br><b>Make/Model:</b> ${c.title}<br><b>VIN:</b> ${c.vin}<br><b>Stock:</b> ${c.stock}<br>${
                c.date !== undefined ? `<b>Enter Date:</b> ${c.date}<br>` : ""
              }</div><a href="${c.dest}">See Parts</a></div>`,
          )
          .join("")}</div>`;

  const inner = surface === "model" ? `<div id="iiscont">${body}</div>` : body;

  return `<!doctype html><html><head><title>${arrivalsTitle}</title><script>var urgid = '${urgid}';</script></head><body>${inner}</body></html>`;
}

function detailSellerHtml(
  urgid: string,
  stock: string,
  year: number,
  vin: string,
  seller: string,
): string {
  return `<!doctype html><html><head><script>var urgid = '${urgid}';</script></head><body><div id="iiscont"><input name="stockno" value="${stock}"><input name="yearin" value="${year}"><input name="sellingurgid" value="${seller}"><ul><li class="iispartpagevin">VIN: ${vin}</li><li class="iis-lisku">SKU: ${seller}99999</li></ul></div></body></html>`;
}

function makeTenant(
  code: string,
  origin: string,
  urgid: string,
  transport: TransportKind,
  overrides: Partial<UrgiisTenantConfig> = {},
): UrgiisTenantConfig {
  return {
    code,
    origin,
    urgid,
    pathStyle: "parts",
    makesPath: "/parts/makes/",
    ownerPath: "/",
    arrivalsPath: "/latest-arrivals/",
    cookie: "urg_hv=1",
    transport,
    pageTimeoutMs: 40_000,
    ownerClaims: [`Yard ${code}`, "123 Main St"],
    minimumInventory: 1,
    photoCodes: [urgid.toLowerCase()],
    placeholderStocks: [],
    yards: [
      {
        code,
        name: `Yard ${code}`,
        operator: `Yard ${code}`,
        address: "123 Main St",
        city: "Springfield",
        state: "OH",
        postalCode: "45501",
        lat: 39.9242,
        lng: -83.8088,
        phone: "555-0100",
        email: null,
        websiteUrl: `${origin}/`,
        initialMinimumCount: 1,
      },
    ],
    ...overrides,
  };
}

async function runFullSource(
  definition: ReturnType<typeof createUrgiisSource>,
  handler: (url: string, transport: TransportKind) => Response | Promise<Response>,
  options: {
    readonly priorState?: PriorRunSnapshot | undefined;
    readonly baseTimeMs?: number | undefined;
    readonly maxChunks?: number | undefined;
    readonly perRequestMs?: number | undefined;
  } = {},
) {
  const callsByTransport: Record<TransportKind, string[]> = {
    http: [],
    proxy: [],
    browser: [],
  };

  let clockMs = options.baseTimeMs ?? Date.parse(`${DAY}T06:00:00.000Z`);

  const makeAdapter = (kind: TransportKind): TransportAdapter => {
    const base = createHttpTransportAdapter(async (input) => {
      const url = input instanceof URL ? input.href : input;
      callsByTransport[kind].push(url);

      if (options.perRequestMs !== undefined) clockMs += options.perRequestMs;

      return handler(url, kind);
    });

    return { ...base, kind, name: `test-${kind}` };
  };

  const transports: TransportRegistry = {
    adapters: new Map<TransportKind, TransportAdapter>([
      ["http", makeAdapter("http")],
      ["proxy", makeAdapter("proxy")],
      ["browser", makeAdapter("browser")],
    ]),
  };

  const partStore = createInMemoryPartStore();
  let cursor: EngineCursorEnvelope | null = null;
  let chunks = 0;
  let defers = 0;
  let cursorExceededSoftLimit = false;
  const warnings: string[] = [];
  const maxChunks = options.maxChunks ?? 40;

  while (chunks < maxChunks) {
    const out: ChunkRunOutcome = await Effect.runPromise(
      runEngineChunk({
        definition,
        day: DAY,
        runId: "test-urgiis",
        cursor,
        partStore,
        transports,
        priorState: options.priorState,
        now: () => clockMs,
        sleep: (ms) => Effect.sync(() => void (clockMs += ms)),
        onWarning: (w) => void warnings.push(w),
      }),
    );

    chunks += 1;

    if (out.diagnostics.cursorExceededSoftLimit) cursorExceededSoftLimit = true;

    if (ChunkRunOutcome.$is("Continue")(out)) {
      cursor = out.cursor;
      continue;
    }

    if (ChunkRunOutcome.$is("Defer")(out)) {
      defers += 1;
      clockMs += out.deferMs;
      cursor = out.cursor;
      continue;
    }

    const vehicles: StagedVehicleEntry[] = [];

    if (ChunkRunOutcome.$is("Complete")(out)) {
      for (const ref of out.vehicleParts) {
        vehicles.push(...(await Effect.runPromise(EngineProgress.readVehiclePart(partStore, ref))));
      }
    }

    return { out, vehicles, callsByTransport, chunks, defers, cursorExceededSoftLimit, warnings };
  }

  throw new Error(`Exceeded ${maxChunks} chunks in test.`);
}

function makePriorVehicle(
  yardCode: string,
  vin: string,
  year: number,
  make: string,
  model: string,
  stock: string,
  detailsUrl: string,
  imageUrl: string | null = null,
): CensusVehicle {
  return {
    source: "urgiis",
    vin,
    year,
    make,
    model,
    color: null,
    stockNumber: stock,
    imageUrl,
    availableDate: null,
    locationCode: yardCode,
    locationName: `Yard ${yardCode}`,
    locationCity: "Springfield",
    state: "Ohio",
    stateAbbr: "OH",
    lat: 39.9242,
    lng: -83.8088,
    section: null,
    row: null,
    space: null,
    detailsUrl,
    partsUrl: null,
    pricesUrl: null,
    engine: null,
    trim: null,
    transmission: null,
  };
}

describe("urgiis unified-engine multi-tenant source", () => {
  test("declares all 18 tenants / 19 yards across 3 transports and shared conflict lanes", () => {
    expect(URGIIS_TENANTS).toHaveLength(18);
    expect(URGIIS_SOURCE.yards.kind).toBe("static");

    if (URGIIS_SOURCE.yards.kind === "static") {
      expect(URGIIS_SOURCE.yards.yards).toHaveLength(19);
    }

    const byTransport = {
      http: URGIIS_TENANTS.filter((t) => t.transport === "http").map((t) => t.code),
      proxy: URGIIS_TENANTS.filter((t) => t.transport === "proxy").map((t) => t.code),
      browser: URGIIS_TENANTS.filter((t) => t.transport === "browser").map((t) => t.code),
    };

    expect(byTransport.http).toEqual(["eagle", "linders", "chucks", "higgins"]);
    expect(byTransport.proxy).toEqual([
      "tilghmans",
      "fitz",
      "chuckran",
      "ace-st-paul",
      "lambert",
      "norbs",
    ]);
    expect(byTransport.browser).toEqual([
      "stroud",
      "united",
      "ace-iowa",
      "lentini",
      "dings",
      "premier",
      "junior-sinn",
      "az",
    ]);

    expect(URGIIS_SOURCE.site.sharedOriginGroup).toBe("urg:66.42.115.19");
    expect(URGIIS_TENANTS.find((t) => t.code === "lambert")?.originLane).toBe(
      "shared:urg:66.42.115.19",
    );
    expect(URGIIS_TENANTS.find((t) => t.code === "tilghmans")?.originLane).toBe("shared:urg:aws");

    const started = URGIIS_SOURCE.start();
    expect(started.pages).toHaveLength(18);
    expect(started.pages.find((p) => p.key === "owner:eagle")?.transport).toBe("http");
    expect(started.pages.find((p) => p.key === "owner:lambert")?.transport).toBe("proxy");
    expect(started.pages.find((p) => p.key === "owner:stroud")?.transport).toBe("browser");
  });

  test("isolates failing tenants (owner change, 403 block, foreign photo spill) and routes each tenant to its own transport", async () => {
    const tHttp = makeTenant("alpha", "https://alpha.test", "AA01", "http");
    const tProxy = makeTenant("beta", "https://beta.test", "BB02", "proxy");
    const tBrowser = makeTenant("gamma", "https://gamma.test", "CC03", "browser");
    const tSpill = makeTenant("delta", "https://delta.test", "DD04", "http");

    const def = createUrgiisSource({ tenants: [tHttp, tProxy, tBrowser, tSpill] });
    const vinAlpha = makeVin(1);
    const vinGamma = makeVin(2);
    const vinDelta = makeVin(3);

    const pages = new Map<string, () => Response>([
      [
        "https://alpha.test/",
        () => new Response(ownerHtml("AA01", tHttp.ownerClaims), { status: 200 }),
      ],
      [
        "https://alpha.test/parts/makes/",
        () => new Response(makesHtml("AA01", [{ path: "/parts/FORD", label: "FORD", count: 1 }])),
      ],
      [
        "https://alpha.test/latest-arrivals/",
        () => new Response(classicCardsHtml("AA01", [], "arrivals")),
      ],
      [
        "https://alpha.test/parts/FORD",
        () =>
          new Response(menuHtml("AA01", [{ path: "/parts/FORD/F150/", label: "F150", count: 1 }])),
      ],
      [
        "https://alpha.test/parts/FORD/F150/",
        () =>
          new Response(
            classicCardsHtml("AA01", [
              {
                vin: vinAlpha,
                year: 2018,
                title: "FORD F150",
                stock: "A100",
                dest: "https://alpha.test/parts/FORD/F150/A100/2018",
              },
            ]),
          ),
      ],
      // beta fails with persistent 403
      ["https://beta.test/", () => new Response("Forbidden", { status: 403 })],
      // gamma succeeds via browser transport
      ["https://gamma.test/", () => new Response(ownerHtml("CC03", tBrowser.ownerClaims))],
      [
        "https://gamma.test/parts/makes/",
        () => new Response(makesHtml("CC03", [{ path: "/parts/HONDA", label: "HONDA", count: 1 }])),
      ],
      [
        "https://gamma.test/latest-arrivals/",
        () => new Response(classicCardsHtml("CC03", [], "arrivals")),
      ],
      [
        "https://gamma.test/parts/HONDA",
        () =>
          new Response(
            menuHtml("CC03", [{ path: "/parts/HONDA/CIVIC/", label: "CIVIC", count: 1 }]),
          ),
      ],
      [
        "https://gamma.test/parts/HONDA/CIVIC/",
        () =>
          new Response(
            classicCardsHtml("CC03", [
              {
                vin: vinGamma,
                year: 2020,
                title: "HONDA CIVIC",
                stock: "G200",
                dest: "https://gamma.test/parts/HONDA/CIVIC/G200/2020",
              },
            ]),
          ),
      ],
      // delta has foreign CloudFront photo spill
      ["https://delta.test/", () => new Response(ownerHtml("DD04", tSpill.ownerClaims))],
      [
        "https://delta.test/parts/makes/",
        () =>
          new Response(makesHtml("DD04", [{ path: "/parts/TOYOTA", label: "TOYOTA", count: 1 }])),
      ],
      [
        "https://delta.test/latest-arrivals/",
        () => new Response(classicCardsHtml("DD04", [], "arrivals")),
      ],
      [
        "https://delta.test/parts/TOYOTA",
        () =>
          new Response(
            menuHtml("DD04", [{ path: "/parts/TOYOTA/CAMRY/", label: "CAMRY", count: 1 }]),
          ),
      ],
      [
        "https://delta.test/parts/TOYOTA/CAMRY/",
        () =>
          new Response(
            classicCardsHtml("DD04", [
              {
                vin: vinDelta,
                year: 2019,
                title: "TOYOTA CAMRY",
                stock: "D300",
                dest: "https://delta.test/parts/TOYOTA/CAMRY/D300/2019",
                image: "https://da8h1v3w8q6n5.cloudfront.net/zz99/images/D300/D300_0.jpg",
              },
            ]),
          ),
      ],
    ]);

    const res = await runFullSource(def, (url) => {
      const fn = pages.get(url);

      if (fn === undefined) throw new Error(`Unexpected URL: ${url}`);

      return fn();
    });

    expect(ChunkRunOutcome.$is("Complete")(res.out)).toBe(true);

    if (!ChunkRunOutcome.$is("Complete")(res.out)) return;

    type OutcomeSummary =
      | { readonly kind: "accepted"; readonly count: number }
      | { readonly kind: "kept"; readonly reason: KeptYardReason };

    const byCode = new Map<string, OutcomeSummary>(
      res.out.outcomes.map((o): readonly [string, OutcomeSummary] =>
        VerifiedYardOutcomes.$is("AcceptedYard")(o)
          ? [o.yard.code, { kind: "accepted", count: o.observedCount }]
          : [o.code, { kind: "kept", reason: o.reason }],
      ),
    );

    expect(byCode.get("alpha")).toEqual({ kind: "accepted", count: 1 });
    expect(byCode.get("gamma")).toEqual({ kind: "accepted", count: 1 });
    expect(byCode.get("beta")).toEqual({ kind: "kept", reason: "transport-blocked" });
    expect(byCode.get("delta")).toEqual({ kind: "kept", reason: "owner-or-config-changed" });

    // Multi-transport routing isolation
    expect(
      res.callsByTransport.http.every(
        (u) => u.startsWith("https://alpha.test") || u.startsWith("https://delta.test"),
      ),
    ).toBe(true);
    expect(res.callsByTransport.proxy.every((u) => u.startsWith("https://beta.test"))).toBe(true);
    expect(res.callsByTransport.browser.every((u) => u.startsWith("https://gamma.test"))).toBe(
      true,
    );
    expect(res.callsByTransport.browser.length).toBeGreaterThan(0);
  });

  test("norbs <=30% unreadable-model retention preserves prior live cars while >30% holds the yard", async () => {
    const tNorbs = makeTenant("norbs", "https://norbs.test", "EE91", "proxy", {
      minimumInventory: 7,
      yards: [
        {
          code: "norbs",
          name: "Norb's Auto Salvage",
          operator: "Norb's Auto Salvage",
          address: "123 Main St",
          city: "Denmark",
          state: "WI",
          postalCode: "54208",
          lat: 44.35,
          lng: -87.84,
          phone: "920-863-2524",
          email: null,
          websiteUrl: "https://norbs.test/",
          initialMinimumCount: 7,
        },
      ],
    });

    const def = createUrgiisSource({ tenants: [tNorbs] });
    const readableVins = Array.from({ length: 8 }, (_, i) => makeVin(100 + i));
    const priorUnreadableVin = makeVin(200);

    // 2 of 10 badges (20% <= 30%) are unreadable; PG has 1 normalized-model prior car ("F-150")
    const makeHtmlFor = (unreadableCount: number) => {
      const readableCount = 10 - unreadableCount;

      return new Map<string, string>([
        ["https://norbs.test/", ownerHtml("EE91", tNorbs.ownerClaims)],
        [
          "https://norbs.test/parts/makes/",
          makesHtml("EE91", [{ path: "/parts/FORD", label: "FORD", count: 10 }]),
        ],
        ["https://norbs.test/latest-arrivals/", classicCardsHtml("EE91", [], "arrivals")],
        [
          "https://norbs.test/parts/FORD",
          menuHtml("EE91", [
            { path: "/parts/FORD/FOCUS/", label: "FOCUS", count: readableCount },
            {
              path: "/parts/FORD/FORD_F150_PICKUP/",
              label: "FORD F150 PICKUP",
              count: unreadableCount,
            },
          ]),
        ],
        [
          "https://norbs.test/parts/FORD/FOCUS/",
          classicCardsHtml(
            "EE91",
            readableVins.slice(0, readableCount).map((vin, idx) => ({
              vin,
              year: 2017,
              title: "FORD FOCUS",
              stock: `F${idx}`,
              dest: `https://norbs.test/parts/FORD/FOCUS/F${idx}/2017`,
            })),
          ),
        ],
        ["https://norbs.test/parts/FORD/FORD_F150_PICKUP/", classicCardsHtml("EE91", [], "model")],
      ]);
    };

    const priorF150 = makePriorVehicle(
      "norbs",
      priorUnreadableVin,
      2016,
      "Ford",
      "F-150",
      "U1",
      "https://norbs.test/parts/FORD/FORD_F150_PICKUP/U1/2016",
    );

    const priorFocusCars = readableVins
      .slice(0, 8)
      .map((vin, idx) =>
        makePriorVehicle(
          "norbs",
          vin,
          2017,
          "Ford",
          "Focus",
          `F${idx}`,
          `https://norbs.test/parts/FORD/FOCUS/F${idx}/2017`,
        ),
      );

    const priorState: PriorRunSnapshot = {
      priorCountsByYard: new Map([["norbs", 9]]),
      priorVehiclesByYard: new Map([["norbs", [...priorFocusCars, priorF150]]]),
    };

    // Case 1: 2/10 (20% <= 30%) -> Accepted, 8 published + 1 prior F-150 preserved in keptVehicles
    const underCapPages = makeHtmlFor(2);

    const underCap = await runFullSource(
      def,
      (url) => new Response(underCapPages.get(url) ?? "", { status: 200 }),
      { priorState },
    );

    expect(ChunkRunOutcome.$is("Complete")(underCap.out)).toBe(true);

    if (ChunkRunOutcome.$is("Complete")(underCap.out)) {
      const acc = underCap.out.outcomes[0];
      expect(acc !== undefined && VerifiedYardOutcomes.$is("AcceptedYard")(acc)).toBe(true);

      if (acc !== undefined && VerifiedYardOutcomes.$is("AcceptedYard")(acc)) {
        expect(acc.observedCount).toBe(8);
        expect(acc.keptVehicles.map((k) => k.vin)).toEqual([priorUnreadableVin]);
        expect(acc.keptVehicles[0]?.source).toBe("unreadable-slice");
      }
    }

    // Case 2: 4/10 (40% > 30%) -> Yard held as KeptYard("claimed-total-mismatch")
    const overCapPages = makeHtmlFor(4);

    const overCap = await runFullSource(
      def,
      (url) => new Response(overCapPages.get(url) ?? "", { status: 200 }),
      { priorState },
    );

    expect(ChunkRunOutcome.$is("Failed")(overCap.out)).toBe(true);

    if (ChunkRunOutcome.$is("Failed")(overCap.out)) {
      const held = overCap.out.outcomes[0];
      expect(held !== undefined && VerifiedYardOutcomes.$is("KeptYard")(held)).toBe(true);

      if (held !== undefined && VerifiedYardOutcomes.$is("KeptYard")(held)) {
        expect(held.reason).toBe("claimed-total-mismatch");
      }
    }
  });

  test("carries unchanged exact-badge models on warm priorRun, fetches cold runs in full, and never leaks synthetic departed cars", async () => {
    const t = makeTenant("carry", "https://carry.test", "CR01", "http");
    const def = createUrgiisSource({ tenants: [t], sweepDays: 6 });
    const vinA = makeVin(301);
    const vinB = makeVin(302);
    const vinC = makeVin(303);
    const vinDeparted = makeVin(399);

    const htmlMap = new Map<string, string>([
      ["https://carry.test/", ownerHtml("CR01", t.ownerClaims)],
      [
        "https://carry.test/parts/makes/",
        makesHtml("CR01", [{ path: "/parts/FORD", label: "FORD", count: 3 }]),
      ],
      [
        "https://carry.test/latest-arrivals/",
        classicCardsHtml(
          "CR01",
          [
            {
              vin: vinB,
              year: 2020,
              title: "FORD FUSION",
              stock: "S2",
              dest: "https://carry.test/parts/FORD/FUSION/S2/2020",
              date: "2026-12-28",
            },
          ],
          "arrivals",
        ),
      ],
      [
        "https://carry.test/parts/FORD",
        menuHtml("CR01", [
          { path: "/parts/FORD/ESCAPE/", label: "ESCAPE", count: 1 },
          { path: "/parts/FORD/FUSION/", label: "FUSION", count: 1 },
          { path: "/parts/FORD/TAURUS/", label: "TAURUS", count: 1 },
        ]),
      ],
      [
        "https://carry.test/parts/FORD/ESCAPE/",
        classicCardsHtml("CR01", [
          {
            vin: vinA,
            year: 2019,
            title: "FORD ESCAPE",
            stock: "S1",
            dest: "https://carry.test/parts/FORD/ESCAPE/S1/2019",
          },
        ]),
      ],
      [
        "https://carry.test/parts/FORD/FUSION/",
        classicCardsHtml("CR01", [
          {
            vin: vinB,
            year: 2020,
            title: "FORD FUSION",
            stock: "S2",
            dest: "https://carry.test/parts/FORD/FUSION/S2/2020",
          },
        ]),
      ],
      [
        "https://carry.test/parts/FORD/TAURUS/",
        classicCardsHtml("CR01", [
          {
            vin: vinC,
            year: 2018,
            title: "FORD TAURUS",
            stock: "S3",
            dest: "https://carry.test/parts/FORD/TAURUS/S3/2018",
          },
        ]),
      ],
    ]);

    const priorVehicles: CensusVehicle[] = [
      makePriorVehicle(
        "carry",
        vinA,
        2019,
        "Ford",
        "Escape",
        "S1",
        "https://carry.test/parts/FORD/ESCAPE/S1/2019",
      ),
      makePriorVehicle(
        "carry",
        vinB,
        2020,
        "Ford",
        "Fusion",
        "S2",
        "https://carry.test/parts/FORD/FUSION/S2/2020",
      ),
      makePriorVehicle(
        "carry",
        vinC,
        2018,
        "Ford",
        "Taurus",
        "S3",
        "https://carry.test/parts/FORD/TAURUS/S3/2018",
      ),
    ];

    const cold = await runFullSource(
      def,
      (url) => new Response(htmlMap.get(url) ?? "", { status: 200 }),
    );

    expect(ChunkRunOutcome.$is("Complete")(cold.out)).toBe(true);
    expect(cold.vehicles).toHaveLength(3);
    expect(cold.callsByTransport.http).toHaveLength(7); // owner + makes + arrivals + 1 menu + 3 models

    const warm = await runFullSource(
      def,
      (url) => new Response(htmlMap.get(url) ?? "", { status: 200 }),
      {
        priorState: {
          priorCountsByYard: new Map([["carry", 3]]),
          priorVehiclesByYard: new Map([["carry", priorVehicles]]),
        },
      },
    );

    expect(ChunkRunOutcome.$is("Complete")(warm.out)).toBe(true);
    expect(warm.vehicles).toHaveLength(3);
    // Warm carry skips unchanged non-sweep models (fewer HTTP requests than cold!)
    expect(warm.callsByTransport.http.length).toBeLessThan(cold.callsByTransport.http.length);
    // Arrival Enter Date merged onto carried model car!
    expect(warm.vehicles.find((e) => e.vehicle.vin === vinB)?.vehicle.availableDate).toBe(
      "2026-12-28",
    );

    // Inject synthetic departed car cloning ESCAPE's detailsUrl -> forces fetch and never leaks!
    const departed = makePriorVehicle(
      "carry",
      vinDeparted,
      2019,
      "Ford",
      "Escape",
      "DEP99",
      "https://carry.test/parts/FORD/ESCAPE/S1/2019",
    );

    const synth = await runFullSource(
      def,
      (url) => new Response(htmlMap.get(url) ?? "", { status: 200 }),
      {
        priorState: {
          priorCountsByYard: new Map([["carry", 4]]),
          priorVehiclesByYard: new Map([["carry", [...priorVehicles, departed]]]),
        },
      },
    );

    expect(ChunkRunOutcome.$is("Complete")(synth.out)).toBe(true);
    expect(synth.vehicles.map((v) => v.vehicle.vin).sort()).toEqual([vinA, vinB, vinC].sort());
    expect(synth.callsByTransport.http).toContain("https://carry.test/parts/FORD/ESCAPE/");
  });

  test("lentini routes seller attribution across two yards, reuses priorRun sellers, and tolerates single detail 404", async () => {
    const tLentini = makeTenant("lentini", "https://las.test", "NJ29,II08,NJ12", "browser", {
      minimumInventory: 2,
      sellerYards: {
        NJ29: "lentini-ringoes",
        NJ12: "lentini-ringoes",
        II08: "lentini-port-murray",
      },
      yards: [
        {
          code: "lentini-ringoes",
          name: "Lentini Ringoes",
          operator: "Lentini",
          address: "130 US-202",
          city: "Ringoes",
          state: "NJ",
          postalCode: "08551",
          lat: 40.46,
          lng: -74.86,
          phone: "800-735-8464",
          email: null,
          websiteUrl: "https://las.test/",
          initialMinimumCount: 1,
        },
        {
          code: "lentini-port-murray",
          name: "Lentini Port Murray",
          operator: "Lentini",
          address: "89 Brickyard Rd.",
          city: "Port Murray",
          state: "NJ",
          postalCode: "07865",
          lat: 40.78,
          lng: -74.91,
          phone: "800-452-9782",
          email: null,
          websiteUrl: "https://las.test/",
          initialMinimumCount: 1,
        },
      ],
    });

    const def = createUrgiisSource({ tenants: [tLentini] });
    const vinRingoes1 = makeVin(401);
    const vinRingoes2 = makeVin(404);
    const vinRingoes3 = makeVin(405);
    const vinRingoes4 = makeVin(406);
    const vinPort = makeVin(402);
    const vinMissing404 = makeVin(403);

    const htmlMap = new Map<string, Response>([
      ["https://las.test/", new Response(ownerHtml("NJ29,II08,NJ12", tLentini.ownerClaims))],
      [
        "https://las.test/parts/makes/",
        new Response(
          makesHtml("NJ29,II08,NJ12", [{ path: "/parts/FORD", label: "FORD", count: 7 }]),
        ),
      ],
      [
        "https://las.test/latest-arrivals/",
        new Response(classicCardsHtml("NJ29,II08,NJ12", [], "arrivals")),
      ],
      [
        "https://las.test/parts/FORD",
        new Response(
          menuHtml("NJ29,II08,NJ12", [
            { path: "/parts/FORD/F150/", label: "F150", count: 6 },
            { path: "/parts/FORD/FOCUS/", label: "FOCUS", count: 1 },
          ]),
        ),
      ],
      [
        "https://las.test/parts/FORD/F150/",
        new Response(
          classicCardsHtml("NJ29,II08,NJ12", [
            {
              vin: vinRingoes1,
              year: 2021,
              title: "FORD F150",
              stock: "R1",
              dest: "https://las.test/parts/FORD/F150/R1/2021",
            },
            {
              vin: vinRingoes2,
              year: 2021,
              title: "FORD F150",
              stock: "R2",
              dest: "https://las.test/parts/FORD/F150/R2/2021",
            },
            {
              vin: vinRingoes3,
              year: 2021,
              title: "FORD F150",
              stock: "R3",
              dest: "https://las.test/parts/FORD/F150/R3/2021",
            },
            {
              vin: vinRingoes4,
              year: 2021,
              title: "FORD F150",
              stock: "R4",
              dest: "https://las.test/parts/FORD/F150/R4/2021",
            },
            {
              vin: vinPort,
              year: 2022,
              title: "FORD F150",
              stock: "P2",
              dest: "https://las.test/parts/FORD/F150/P2/2022",
            },
            {
              vin: vinMissing404,
              year: 2023,
              title: "FORD F150",
              stock: "M3",
              dest: "https://las.test/parts/FORD/F150/M3/2023",
            },
          ]),
        ),
      ],
      // Secondary-yard-only model page (0 cars for primary yard lentini-ringoes) must not trigger unreadable-opening!
      [
        "https://las.test/parts/FORD/FOCUS/",
        new Response(
          classicCardsHtml("NJ29,II08,NJ12", [
            {
              vin: makeVin(409),
              year: 2019,
              title: "FORD FOCUS",
              stock: "P9",
              dest: "https://las.test/parts/FORD/FOCUS/P9/2019",
            },
          ]),
        ),
      ],
      [
        "https://las.test/parts/FORD/FOCUS/P9/2019",
        new Response(detailSellerHtml("NJ29,II08,NJ12", "P9", 2019, makeVin(409), "II08")),
      ],
      [
        "https://las.test/parts/FORD/F150/P2/2022",
        new Response(detailSellerHtml("NJ29,II08,NJ12", "P2", 2022, vinPort, "II08")),
      ],
      ["https://las.test/parts/FORD/F150/M3/2023", new Response("Not Found", { status: 404 })],
    ]);

    // Ringoes cars are already known in priorRun -> 0 detail fetches for R1..R4; P2 fetched; M3 404 rejected cleanly.
    const priorRingoesList = [
      makePriorVehicle(
        "lentini-ringoes",
        vinRingoes1,
        2021,
        "Ford",
        "F150",
        "R1",
        "https://las.test/parts/FORD/F150/R1/2021",
      ),
      makePriorVehicle(
        "lentini-ringoes",
        vinRingoes2,
        2021,
        "Ford",
        "F150",
        "R2",
        "https://las.test/parts/FORD/F150/R2/2021",
      ),
      makePriorVehicle(
        "lentini-ringoes",
        vinRingoes3,
        2021,
        "Ford",
        "F150",
        "R3",
        "https://las.test/parts/FORD/F150/R3/2021",
      ),
      makePriorVehicle(
        "lentini-ringoes",
        vinRingoes4,
        2021,
        "Ford",
        "F150",
        "R4",
        "https://las.test/parts/FORD/F150/R4/2021",
      ),
    ];

    const res = await runFullSource(
      def,
      (url) => {
        const r = htmlMap.get(url);

        if (r === undefined) throw new Error(`Unexpected URL: ${url}`);

        return r.clone();
      },
      {
        priorState: {
          priorCountsByYard: new Map([["lentini-ringoes", 4]]),
          priorVehiclesByYard: new Map([["lentini-ringoes", priorRingoesList]]),
        },
      },
    );

    expect(ChunkRunOutcome.$is("Complete")(res.out)).toBe(true);
    expect(res.callsByTransport.browser).not.toContain("https://las.test/parts/FORD/F150/R1/2021");
    expect(res.callsByTransport.browser).toContain("https://las.test/parts/FORD/F150/P2/2022");
    expect(res.vehicles.find((v) => v.vehicle.vin === vinRingoes1)?.vehicle.locationCode).toBe(
      "lentini-ringoes",
    );
    expect(res.vehicles.find((v) => v.vehicle.vin === vinPort)?.vehicle.locationCode).toBe(
      "lentini-port-murray",
    );
    expect(res.vehicles.some((v) => v.vehicle.vin === vinMissing404)).toBe(false);
  });

  test("holds tenant on model-menu badge truncation (<95% of make-menu badges) and quarantines cross-model VIN conflicts", async () => {
    const tTrunc = makeTenant("trunc", "https://trunc.test", "TR01", "http");
    const tConf = makeTenant("conf", "https://conf.test", "CF02", "http");
    const def = createUrgiisSource({ tenants: [tTrunc, tConf] });
    const goodVins = Array.from({ length: 6 }, (_, i) => makeVin(501 + i));
    const vinConflict = makeVin(599);

    const htmlMap = new Map<string, string>([
      ["https://trunc.test/", ownerHtml("TR01", tTrunc.ownerClaims)],
      [
        "https://trunc.test/parts/makes/",
        makesHtml("TR01", [{ path: "/parts/FORD", label: "FORD", count: 100 }]),
      ],
      ["https://trunc.test/latest-arrivals/", classicCardsHtml("TR01", [], "arrivals")],
      [
        "https://trunc.test/parts/FORD",
        // Only 50 of 100 badges (< 95%) -> immediate hold!
        menuHtml("TR01", [{ path: "/parts/FORD/F150/", label: "F150", count: 50 }]),
      ],
      ["https://conf.test/", ownerHtml("CF02", tConf.ownerClaims)],
      [
        "https://conf.test/parts/makes/",
        makesHtml("CF02", [{ path: "/parts/ACURA", label: "ACURA", count: 8 }]),
      ],
      ["https://conf.test/latest-arrivals/", classicCardsHtml("CF02", [], "arrivals")],
      [
        "https://conf.test/parts/ACURA",
        menuHtml("CF02", [
          { path: "/parts/ACURA/MDX/", label: "MDX", count: 7 },
          { path: "/parts/ACURA/TLX/", label: "TLX", count: 1 },
        ]),
      ],
      [
        "https://conf.test/parts/ACURA/MDX/",
        classicCardsHtml("CF02", [
          ...goodVins.map((vin, idx) => ({
            vin,
            year: 2021,
            title: "ACURA MDX",
            stock: `M${idx + 1}`,
            dest: `https://conf.test/parts/ACURA/MDX/M${idx + 1}/2021`,
          })),
          {
            vin: vinConflict,
            year: 2020,
            title: "ACURA MDX",
            stock: "X9",
            dest: "https://conf.test/parts/ACURA/MDX/X9/2020",
          },
        ]),
      ],
      [
        "https://conf.test/parts/ACURA/TLX/",
        classicCardsHtml("CF02", [
          {
            vin: vinConflict,
            year: 2020,
            title: "ACURA TLX",
            stock: "X9",
            dest: "https://conf.test/parts/ACURA/TLX/X9/2020",
          },
        ]),
      ],
    ]);

    const res = await runFullSource(
      def,
      (url) => new Response(htmlMap.get(url) ?? "", { status: 200 }),
    );

    expect(ChunkRunOutcome.$is("Complete")(res.out)).toBe(true);

    if (!ChunkRunOutcome.$is("Complete")(res.out)) return;

    const truncOut = res.out.outcomes.find(
      (o) => VerifiedYardOutcomes.$is("KeptYard")(o) && o.code === "trunc",
    );

    expect(truncOut !== undefined && VerifiedYardOutcomes.$is("KeptYard")(truncOut)).toBe(true);

    if (truncOut !== undefined && VerifiedYardOutcomes.$is("KeptYard")(truncOut)) {
      expect(truncOut.reason).toBe("claimed-total-mismatch");
    }

    // Cross-model conflicting VIN quarantined; clean VINs published!
    expect(res.vehicles.map((v) => v.vehicle.vin).sort()).toEqual([...goodVins].sort());
  });

  test("excludes placeholder stocks without VIN/photo and accepts multiple arrivals-only cars sharing arrivalsPath", async () => {
    const t = makeTenant("arr", "https://arr.test", "AR01", "http", {
      placeholderStocks: ["NOF"],
    });

    const def = createUrgiisSource({ tenants: [t] });
    const vinModel = makeVin(601);
    const vinArr1 = makeVin(602);
    const vinArr2 = makeVin(603);

    const htmlMap = new Map<string, string>([
      ["https://arr.test/", ownerHtml("AR01", t.ownerClaims)],
      [
        "https://arr.test/parts/makes/",
        makesHtml("AR01", [{ path: "/parts/FORD", label: "FORD", count: 2 }]),
      ],
      [
        "https://arr.test/latest-arrivals/",
        classicCardsHtml(
          "AR01",
          [
            {
              vin: vinArr1,
              year: 2021,
              title: "FORD ESCAPE",
              stock: "A1",
              dest: "https://arr.test/parts/FORD/ESCAPE/A1/2021",
              date: "2026-12-28",
            },
            {
              vin: vinArr2,
              year: 2022,
              title: "FORD FOCUS",
              stock: "A2",
              dest: "https://arr.test/parts/FORD/FOCUS/A2/2022",
              date: "2026-12-29",
            },
          ],
          "arrivals",
        ),
      ],
      [
        "https://arr.test/parts/FORD",
        menuHtml("AR01", [{ path: "/parts/FORD/F150/", label: "F150", count: 2 }]),
      ],
      [
        "https://arr.test/parts/FORD/F150/",
        classicCardsHtml("AR01", [
          {
            vin: vinModel,
            year: 2020,
            title: "FORD F150",
            stock: "M1",
            dest: "https://arr.test/parts/FORD/F150/M1/2020",
          },
          {
            vin: "",
            year: 2020,
            title: "FORD F150",
            stock: "NOF",
            dest: "https://arr.test/parts/FORD/F150/NOF/2020",
          },
        ]),
      ],
    ]);

    const res = await runFullSource(
      def,
      (url) => new Response(htmlMap.get(url) ?? "", { status: 200 }),
    );

    expect(ChunkRunOutcome.$is("Complete")(res.out)).toBe(true);
    expect(res.vehicles.map((v) => v.vehicle.vin).sort()).toEqual(
      [vinModel, vinArr1, vinArr2].sort(),
    );
    expect(res.vehicles.find((v) => v.vehicle.vin === vinArr1)?.vehicle.detailsUrl).toBe(
      "https://arr.test/latest-arrivals/",
    );
    expect(res.vehicles.find((v) => v.vehicle.vin === vinArr2)?.vehicle.detailsUrl).toBe(
      "https://arr.test/latest-arrivals/",
    );
  });

  test("chunk resume across tiny 2-page chunks matches single-chunk output and keeps cursor bounded", async () => {
    const tA = makeTenant("res-a", "https://resa.test", "RA01", "http");
    const tB = makeTenant("res-b", "https://resb.test", "RB02", "proxy");
    const baseDef = createUrgiisSource({ tenants: [tA, tB] });

    const smallChunkDef = {
      ...baseDef,
      site: {
        ...baseDef.site,
        limits: {
          ...baseDef.site.limits,
          maxPagesPerChunk: { value: 2, reason: "Test multi-chunk cursor resume boundaries." },
        },
      },
    };

    const vin1 = makeVin(701);
    const vin2 = makeVin(702);

    const htmlMap = new Map<string, string>([
      ["https://resa.test/", ownerHtml("RA01", tA.ownerClaims)],
      [
        "https://resa.test/parts/makes/",
        makesHtml("RA01", [{ path: "/parts/FORD", label: "FORD", count: 1 }]),
      ],
      ["https://resa.test/latest-arrivals/", classicCardsHtml("RA01", [], "arrivals")],
      [
        "https://resa.test/parts/FORD",
        menuHtml("RA01", [{ path: "/parts/FORD/F150/", label: "F150", count: 1 }]),
      ],
      [
        "https://resa.test/parts/FORD/F150/",
        classicCardsHtml("RA01", [
          {
            vin: vin1,
            year: 2020,
            title: "FORD F150",
            stock: "A1",
            dest: "https://resa.test/parts/FORD/F150/A1/2020",
          },
        ]),
      ],
      ["https://resb.test/", ownerHtml("RB02", tB.ownerClaims)],
      [
        "https://resb.test/parts/makes/",
        makesHtml("RB02", [{ path: "/parts/HONDA", label: "HONDA", count: 1 }]),
      ],
      ["https://resb.test/latest-arrivals/", classicCardsHtml("RB02", [], "arrivals")],
      [
        "https://resb.test/parts/HONDA",
        menuHtml("RB02", [{ path: "/parts/HONDA/CIVIC/", label: "CIVIC", count: 1 }]),
      ],
      [
        "https://resb.test/parts/HONDA/CIVIC/",
        classicCardsHtml("RB02", [
          {
            vin: vin2,
            year: 2021,
            title: "HONDA CIVIC",
            stock: "B1",
            dest: "https://resb.test/parts/HONDA/CIVIC/B1/2021",
          },
        ]),
      ],
    ]);

    const oneChunk = await runFullSource(
      baseDef,
      (url) => new Response(htmlMap.get(url) ?? "", { status: 200 }),
    );

    const multiChunk = await runFullSource(
      smallChunkDef,
      (url) => new Response(htmlMap.get(url) ?? "", { status: 200 }),
    );

    expect(oneChunk.chunks).toBe(1);
    expect(multiChunk.chunks).toBeGreaterThanOrEqual(5);
    expect(multiChunk.cursorExceededSoftLimit).toBe(false);
    expect(multiChunk.vehicles.map((v) => v.vehicle.vin).sort()).toEqual(
      oneChunk.vehicles.map((v) => v.vehicle.vin).sort(),
    );
  });

  test("P1 #1: Lentini malformed seller HTML and 25h stale cached model page each hold BOTH Ringoes and Port Murray", async () => {
    const lentini = makeTenant("lentini", "https://lentini.test", "NJ29", "browser", {
      arrivalsPath: "/recent-arrivals/",
      sellerYards: {
        NJ29: "lentini-ringoes",
        NJ12: "lentini-ringoes",
        II08: "lentini-port-murray",
      },
      yards: [
        {
          code: "lentini-ringoes",
          name: "Lentini Ringoes",
          operator: "Lentini Auto Salvage",
          address: "130 US-202",
          city: "Ringoes",
          state: "NJ",
          postalCode: "08551",
          lat: 40.44,
          lng: -74.84,
          phone: "908-782-2285",
          email: null,
          websiteUrl: "https://lentini.test/",
          initialMinimumCount: 1,
        },
        {
          code: "lentini-port-murray",
          name: "Lentini Port Murray",
          operator: "Lentini Auto Salvage",
          address: "89 Brickyard Rd.",
          city: "Port Murray",
          state: "NJ",
          postalCode: "07865",
          lat: 40.79,
          lng: -74.91,
          phone: "908-689-0233",
          email: null,
          websiteUrl: "https://lentini.test/",
          initialMinimumCount: 1,
        },
      ],
    });

    const sibling = makeTenant("sibling", "https://sibling.test", "SB01", "http");
    const def = createUrgiisSource({ tenants: [lentini, sibling] });

    const vinPort = makeVin(801);
    const vinRingoes = makeVin(802);
    const vinSibling = makeVin(803);

    // (a) Missing </li> on a Lentini seller detail page holds BOTH Ringoes and Port Murray (0 partial publish)
    // while the unrelated sibling tenant still publishes cleanly.
    const malformedDetailHtml = `<!doctype html><html><head><script>var urgid = 'NJ29';</script></head><body><div id="iiscont"><input name="stockno" value="S2"><input name="yearin" value="2020"><input name="sellingurgid" value="NJ29"><ul><li class="iispartpagevin">VIN: ${vinRingoes}</ul></div></body></html>`;

    const pagesA = new Map<string, string>([
      ["https://lentini.test/", ownerHtml("NJ29", lentini.ownerClaims)],
      [
        "https://lentini.test/parts/makes/",
        makesHtml("NJ29", [{ path: "/parts/FORD", label: "FORD", count: 2 }]),
      ],
      ["https://lentini.test/recent-arrivals/", classicCardsHtml("NJ29", [], "arrivals")],
      [
        "https://lentini.test/parts/FORD",
        menuHtml("NJ29", [
          { path: "/parts/FORD/ESCAPE/", label: "ESCAPE", count: 1 },
          { path: "/parts/FORD/FOCUS/", label: "FOCUS", count: 1 },
        ]),
      ],
      [
        "https://lentini.test/parts/FORD/ESCAPE/",
        classicCardsHtml("NJ29", [
          {
            vin: vinPort,
            year: 2021,
            title: "FORD ESCAPE",
            stock: "S1",
            dest: "https://lentini.test/parts/FORD/ESCAPE/S1/2021",
          },
        ]),
      ],
      [
        "https://lentini.test/parts/FORD/ESCAPE/S1/2021",
        detailSellerHtml("NJ29", "S1", 2021, vinPort, "II08"),
      ],
      [
        "https://lentini.test/parts/FORD/FOCUS/",
        classicCardsHtml("NJ29", [
          {
            vin: vinRingoes,
            year: 2020,
            title: "FORD FOCUS",
            stock: "S2",
            dest: "https://lentini.test/parts/FORD/FOCUS/S2/2020",
          },
        ]),
      ],
      ["https://lentini.test/parts/FORD/FOCUS/S2/2020", malformedDetailHtml],
      ["https://sibling.test/", ownerHtml("SB01", sibling.ownerClaims)],
      [
        "https://sibling.test/parts/makes/",
        makesHtml("SB01", [{ path: "/parts/HONDA", label: "HONDA", count: 1 }]),
      ],
      ["https://sibling.test/latest-arrivals/", classicCardsHtml("SB01", [], "arrivals")],
      [
        "https://sibling.test/parts/HONDA",
        menuHtml("SB01", [{ path: "/parts/HONDA/CIVIC/", label: "CIVIC", count: 1 }]),
      ],
      [
        "https://sibling.test/parts/HONDA/CIVIC/",
        classicCardsHtml("SB01", [
          {
            vin: vinSibling,
            year: 2019,
            title: "HONDA CIVIC",
            stock: "H1",
            dest: "https://sibling.test/parts/HONDA/CIVIC/H1/2019",
          },
        ]),
      ],
    ]);

    const resA = await runFullSource(
      def,
      (url) => new Response(pagesA.get(url) ?? "", { status: 200 }),
    );

    expect(ChunkRunOutcome.$is("Complete")(resA.out)).toBe(true);

    if (ChunkRunOutcome.$is("Complete")(resA.out)) {
      const ringoes = resA.out.outcomes.find(
        (o) => VerifiedYardOutcomes.$is("KeptYard")(o) && o.code === "lentini-ringoes",
      );

      const portMurray = resA.out.outcomes.find(
        (o) => VerifiedYardOutcomes.$is("KeptYard")(o) && o.code === "lentini-port-murray",
      );

      const sib = resA.out.outcomes.find(
        (o) => VerifiedYardOutcomes.$is("AcceptedYard")(o) && o.yard.code === "sibling",
      );

      expect(ringoes !== undefined).toBe(true);
      expect(portMurray !== undefined).toBe(true);
      expect(sib !== undefined).toBe(true);
      expect(resA.vehicles.map((v) => v.vehicle.vin)).toEqual([vinSibling]);
    }

    // (b) 25-hour stale cached Lentini model page holds BOTH Ringoes and Port Murray (0 partial publish)
    const resB = await runFullSource(def, (url) => {
      if (url === "https://lentini.test/parts/FORD/FOCUS/") {
        return new Response(pagesA.get(url) ?? "", {
          status: 200,
          headers: {
            "content-type": "text/html; charset=utf-8",
            "cf-cache-status": "HIT",
            age: String(25 * 3_600),
          },
        });
      }

      return new Response(pagesA.get(url) ?? "", { status: 200 });
    });

    expect(ChunkRunOutcome.$is("Complete")(resB.out)).toBe(true);

    if (ChunkRunOutcome.$is("Complete")(resB.out)) {
      const ringoes = resB.out.outcomes.find(
        (o) => VerifiedYardOutcomes.$is("KeptYard")(o) && o.code === "lentini-ringoes",
      );

      const portMurray = resB.out.outcomes.find(
        (o) => VerifiedYardOutcomes.$is("KeptYard")(o) && o.code === "lentini-port-murray",
      );

      expect(ringoes !== undefined).toBe(true);
      expect(portMurray !== undefined).toBe(true);
      expect(resB.vehicles.map((v) => v.vehicle.vin)).toEqual([vinSibling]);
    }
  });

  test("P1 #2: Lentini unreadable FORD/ESCAPE emits per-yard unreadable slices preserving both Ringoes and Port Murray prior cars", async () => {
    const lentini = makeTenant("lentini", "https://lentini2.test", "NJ29", "browser", {
      arrivalsPath: "/recent-arrivals/",
      sellerYards: {
        NJ29: "lentini-ringoes",
        NJ12: "lentini-ringoes",
        II08: "lentini-port-murray",
      },
      yards: [
        {
          code: "lentini-ringoes",
          name: "Lentini Ringoes",
          operator: "Lentini Auto Salvage",
          address: "130 US-202",
          city: "Ringoes",
          state: "NJ",
          postalCode: "08551",
          lat: 40.44,
          lng: -74.84,
          phone: "908-782-2285",
          email: null,
          websiteUrl: "https://lentini2.test/",
          initialMinimumCount: 1,
        },
        {
          code: "lentini-port-murray",
          name: "Lentini Port Murray",
          operator: "Lentini Auto Salvage",
          address: "89 Brickyard Rd.",
          city: "Port Murray",
          state: "NJ",
          postalCode: "07865",
          lat: 40.79,
          lng: -74.91,
          phone: "908-689-0233",
          email: null,
          websiteUrl: "https://lentini2.test/",
          initialMinimumCount: 1,
        },
      ],
    });

    const def = createUrgiisSource({ tenants: [lentini] });

    // 10 live Focus cars per yard (80% readable) + 2 prior Escape cars per yard (20% <= 30% unreadable)
    const ringoesFocus = Array.from({ length: 10 }, (_, i) => ({
      vin: makeVin(820 + i),
      stock: `RF${i}`,
    }));

    const pmFocus = Array.from({ length: 10 }, (_, i) => ({
      vin: makeVin(840 + i),
      stock: `PF${i}`,
    }));

    const ringoesEscape = [makeVin(860), makeVin(861), makeVin(862)];
    const pmEscape = [makeVin(870), makeVin(871)];

    const priorRingoes: CensusVehicle[] = [
      ...ringoesFocus.map((c) =>
        makePriorVehicle(
          "lentini-ringoes",
          c.vin,
          2019,
          "Ford",
          "Focus",
          c.stock,
          `https://lentini2.test/parts/FORD/FOCUS/${c.stock}/2019`,
        ),
      ),
      ...ringoesEscape.map((vin, i) =>
        makePriorVehicle(
          "lentini-ringoes",
          vin,
          2018,
          "Ford",
          "Escape",
          `RE${i}`,
          `https://lentini2.test/parts/FORD/ESCAPE/RE${i}/2018`,
        ),
      ),
    ];

    const priorPm: CensusVehicle[] = [
      ...pmFocus.map((c) =>
        makePriorVehicle(
          "lentini-port-murray",
          c.vin,
          2019,
          "Ford",
          "Focus",
          c.stock,
          `https://lentini2.test/parts/FORD/FOCUS/${c.stock}/2019`,
        ),
      ),
      ...pmEscape.map((vin, i) =>
        makePriorVehicle(
          "lentini-port-murray",
          vin,
          2018,
          "Ford",
          "Escape",
          `PE${i}`,
          `https://lentini2.test/parts/FORD/ESCAPE/PE${i}/2018`,
        ),
      ),
    ];

    const priorState: PriorRunSnapshot = {
      priorCountsByYard: new Map([
        ["lentini-ringoes", priorRingoes.length],
        ["lentini-port-murray", priorPm.length],
      ]),
      priorVehiclesByYard: new Map([
        ["lentini-ringoes", priorRingoes],
        ["lentini-port-murray", priorPm],
      ]),
    };

    const htmlMap = new Map<string, string>([
      ["https://lentini2.test/", ownerHtml("NJ29", lentini.ownerClaims)],
      [
        "https://lentini2.test/parts/makes/",
        makesHtml("NJ29", [{ path: "/parts/FORD", label: "FORD", count: 26 }]),
      ],
      ["https://lentini2.test/recent-arrivals/", classicCardsHtml("NJ29", [], "arrivals")],
      [
        "https://lentini2.test/parts/FORD",
        menuHtml("NJ29", [
          { path: "/parts/FORD/FOCUS/", label: "FOCUS", count: 20 },
          { path: "/parts/FORD/ESCAPE/", label: "ESCAPE", count: 6 },
        ]),
      ],
      [
        "https://lentini2.test/parts/FORD/FOCUS/",
        classicCardsHtml("NJ29", [
          ...ringoesFocus.map((c) => ({
            vin: c.vin,
            year: 2019,
            title: "FORD FOCUS",
            stock: c.stock,
            dest: `https://lentini2.test/parts/FORD/FOCUS/${c.stock}/2019`,
          })),
          ...pmFocus.map((c) => ({
            vin: c.vin,
            year: 2019,
            title: "FORD FOCUS",
            stock: c.stock,
            dest: `https://lentini2.test/parts/FORD/FOCUS/${c.stock}/2019`,
          })),
        ]),
      ],
      ["https://lentini2.test/parts/FORD/ESCAPE/", classicCardsHtml("NJ29", [], "model")],
    ]);

    const res = await runFullSource(
      def,
      (url) => {
        const html = htmlMap.get(url);

        if (html !== undefined) return new Response(html, { status: 200 });

        // Detail rechecks for ESCAPE return 503 so unreadable-slice retention is exercised for BOTH yards.
        return new Response("unavailable", { status: 503 });
      },
      { priorState },
    );

    expect(ChunkRunOutcome.$is("Complete")(res.out)).toBe(true);

    if (ChunkRunOutcome.$is("Complete")(res.out)) {
      const ringoesAcc = res.out.outcomes.find(
        (o) => VerifiedYardOutcomes.$is("AcceptedYard")(o) && o.yard.code === "lentini-ringoes",
      );

      const pmAcc = res.out.outcomes.find(
        (o) => VerifiedYardOutcomes.$is("AcceptedYard")(o) && o.yard.code === "lentini-port-murray",
      );

      expect(ringoesAcc !== undefined && VerifiedYardOutcomes.$is("AcceptedYard")(ringoesAcc)).toBe(
        true,
      );
      expect(pmAcc !== undefined && VerifiedYardOutcomes.$is("AcceptedYard")(pmAcc)).toBe(true);

      if (
        ringoesAcc !== undefined &&
        VerifiedYardOutcomes.$is("AcceptedYard")(ringoesAcc) &&
        pmAcc !== undefined &&
        VerifiedYardOutcomes.$is("AcceptedYard")(pmAcc)
      ) {
        expect(ringoesAcc.keptVehicles.map((k) => k.vin).sort()).toEqual([...ringoesEscape].sort());
        expect(pmAcc.keptVehicles.map((k) => k.vin).sort()).toEqual([...pmEscape].sort());
      }
    }
  });

  test("P1 #3: unreadable-model retention preserves arrivals-URL prior cars, drops departed cars via detail recheck, and fails closed on counts-without-vehicles", async () => {
    const norbs = makeTenant("norbs", "https://norbs3.test", "EE91", "proxy");
    const def = createUrgiisSource({ tenants: [norbs] });

    const focusVins = Array.from({ length: 10 }, (_, i) => makeVin(900 + i));
    const vinArrivalsUnreadable = makeVin(920);
    const vinArrivalsReadableDeparted = makeVin(921);
    const vinUnreadableLive = makeVin(922);
    const vinUnreadableDeparted = makeVin(923);
    const vinUnreadableInconclusive = makeVin(924);

    const priorFocus = focusVins.map((vin, i) =>
      makePriorVehicle(
        "norbs",
        vin,
        2019,
        "Ford",
        "Focus",
        `F${i}`,
        `https://norbs3.test/parts/FORD/FOCUS/F${i}/2019`,
      ),
    );

    const priorArrUnreadable: CensusVehicle = {
      ...makePriorVehicle(
        "norbs",
        vinArrivalsUnreadable,
        2018,
        "Ford",
        "Escape",
        "A1",
        "https://norbs3.test/latest-arrivals/",
      ),
      stockNumber: null,
    };

    const priorArrReadableDeparted: CensusVehicle = {
      ...makePriorVehicle(
        "norbs",
        vinArrivalsReadableDeparted,
        2019,
        "Ford",
        "Focus",
        "A2",
        "https://norbs3.test/latest-arrivals/",
      ),
      stockNumber: null,
    };

    const priorLive = makePriorVehicle(
      "norbs",
      vinUnreadableLive,
      2017,
      "Ford",
      "Escape",
      "EL1",
      "https://norbs3.test/parts/FORD/ESCAPE/EL1/2017",
    );

    const priorDeparted = makePriorVehicle(
      "norbs",
      vinUnreadableDeparted,
      2017,
      "Ford",
      "Escape",
      "ED2",
      "https://norbs3.test/parts/FORD/ESCAPE/ED2/2017",
    );

    const priorInconclusive = makePriorVehicle(
      "norbs",
      vinUnreadableInconclusive,
      2017,
      "Ford",
      "Escape",
      "EI3",
      "https://norbs3.test/parts/FORD/ESCAPE/EI3/2017",
    );

    const allPrior = [
      ...priorFocus,
      priorArrUnreadable,
      priorArrReadableDeparted,
      priorLive,
      priorDeparted,
      priorInconclusive,
    ];

    const detailLiveHtml = `<!doctype html><html><head><script>var urgid = 'EE91';</script></head><body><div id="iiscont"><input name="stockno" value="EL1"><input name="yearin" value="2017"><ul><li class="iispartpagevin">VIN: ${vinUnreadableLive}</li></ul></div></body></html>`;
    const detailGoneHtml = `<!doctype html><html><head><script>var urgid = 'EE91';</script></head><body><div id="iiscont"><h3>No Results.. Try Browsing Our Parts Or Search Again</h3></div></body></html>`;

    const htmlMap = new Map<string, string>([
      ["https://norbs3.test/", ownerHtml("EE91", norbs.ownerClaims)],
      [
        "https://norbs3.test/parts/makes/",
        makesHtml("EE91", [{ path: "/parts/FORD", label: "FORD", count: 14 }]),
      ],
      ["https://norbs3.test/latest-arrivals/", classicCardsHtml("EE91", [], "arrivals")],
      [
        "https://norbs3.test/parts/FORD",
        menuHtml("EE91", [
          { path: "/parts/FORD/FOCUS/", label: "FOCUS", count: 10 },
          { path: "/parts/FORD/ESCAPE/", label: "ESCAPE", count: 4 },
        ]),
      ],
      [
        "https://norbs3.test/parts/FORD/FOCUS/",
        classicCardsHtml(
          "EE91",
          focusVins.map((vin, i) => ({
            vin,
            year: 2019,
            title: "FORD FOCUS",
            stock: `F${i}`,
            dest: `https://norbs3.test/parts/FORD/FOCUS/F${i}/2019`,
          })),
        ),
      ],
      ["https://norbs3.test/parts/FORD/ESCAPE/", classicCardsHtml("EE91", [], "model")],
      ["https://norbs3.test/parts/FORD/ESCAPE/EL1/2017", detailLiveHtml],
      ["https://norbs3.test/parts/FORD/ESCAPE/ED2/2017", detailGoneHtml],
    ]);

    // (a) + (b): Arrivals-URL prior car for unreadable ESCAPE is preserved,
    // arrivals-URL departed car for readable FOCUS is NOT kept,
    // confirmed-live ESCAPE detail car is published fresh,
    // confirmed-departed ESCAPE detail car ("No Results..") is NEITHER published NOR kept,
    // and 503-inconclusive ESCAPE detail car is preserved in keptVehicles.
    const res = await runFullSource(
      def,
      (url) => {
        if (url === "https://norbs3.test/parts/FORD/ESCAPE/EI3/2017") {
          return new Response("unavailable", { status: 503 });
        }

        return new Response(htmlMap.get(url) ?? "", { status: 200 });
      },
      {
        priorState: {
          priorCountsByYard: new Map([["norbs", allPrior.length]]),
          priorVehiclesByYard: new Map([["norbs", allPrior]]),
        },
      },
    );

    expect(ChunkRunOutcome.$is("Complete")(res.out)).toBe(true);

    if (ChunkRunOutcome.$is("Complete")(res.out)) {
      const acc = res.out.outcomes[0];
      expect(acc !== undefined && VerifiedYardOutcomes.$is("AcceptedYard")(acc)).toBe(true);

      if (acc !== undefined && VerifiedYardOutcomes.$is("AcceptedYard")(acc)) {
        const pubVins = new Set(res.vehicles.map((v) => v.vehicle.vin));
        const keptVins = new Set(acc.keptVehicles.map((k) => k.vin));

        expect(pubVins.has(vinUnreadableLive)).toBe(true);
        expect(pubVins.has(vinUnreadableDeparted)).toBe(false);
        expect(keptVins.has(vinUnreadableDeparted)).toBe(false);
        expect(keptVins.has(vinArrivalsUnreadable)).toBe(true);
        expect(keptVins.has(vinUnreadableInconclusive)).toBe(true);
        expect(keptVins.has(vinArrivalsReadableDeparted)).toBe(false);
      }
    }

    // (c): Counts-without-vehicles MUST fail closed (hold yard) instead of silently dropping with advertisedCount=0.
    const countsOnlyRes = await runFullSource(
      def,
      (url) => new Response(htmlMap.get(url) ?? "", { status: 200 }),
      {
        priorState: {
          priorCountsByYard: new Map([["norbs", 15]]),
        },
      },
    );

    expect(ChunkRunOutcome.$is("Failed")(countsOnlyRes.out)).toBe(true);

    if (ChunkRunOutcome.$is("Failed")(countsOnlyRes.out)) {
      const held = countsOnlyRes.out.outcomes[0];
      expect(held !== undefined && VerifiedYardOutcomes.$is("KeptYard")(held)).toBe(true);

      if (held !== undefined && VerifiedYardOutcomes.$is("KeptYard")(held)) {
        expect(held.reason).toBe("unreadable-slice-unmatched-prior");
      }
    }
  });

  test("P1 #4: deterministic FNV-1a 6-day sweep refreshes every model across 6 consecutive UTC days despite daily menu insertions", async () => {
    const tenant = makeTenant("sweep", "https://sweep.test", "SW01", "http");
    const def = createUrgiisSource({ tenants: [tenant], sweepDays: 6 });

    const baseModels = Array.from({ length: 12 }, (_, i) => ({
      path: `/parts/FORD/MODEL_${String(i).padStart(2, "0")}/`,
      label: `MODEL ${String(i).padStart(2, "0")}`,
      vin: makeVin(950 + i),
      stock: `M${i}`,
    }));

    const refreshed = new Set<string>();
    const startUtcDayMs = Date.parse("2026-12-20T06:00:00.000Z");

    for (let dayOffset = 0; dayOffset < 6; dayOffset += 1) {
      // Insert a brand-new earlier model at the front of the menu every day so menu indices shift!
      const inserted = Array.from({ length: dayOffset + 1 }, (_, j) => ({
        path: `/parts/FORD/AAA_NEW_${j}/`,
        label: `AAA NEW ${j}`,
        vin: makeVin(970 + j),
        stock: `N${j}`,
      }));

      const todayModels = [...inserted, ...baseModels];

      const priorVehicles = baseModels.map((m) =>
        makePriorVehicle(
          "sweep",
          m.vin,
          2020,
          "Ford",
          m.label,
          m.stock,
          `https://sweep.test${m.path}${m.stock}/2020`,
        ),
      );

      const htmlMap = new Map<string, string>([
        ["https://sweep.test/", ownerHtml("SW01", tenant.ownerClaims)],
        [
          "https://sweep.test/parts/makes/",
          makesHtml("SW01", [{ path: "/parts/FORD", label: "FORD", count: todayModels.length }]),
        ],
        ["https://sweep.test/latest-arrivals/", classicCardsHtml("SW01", [], "arrivals")],
        [
          "https://sweep.test/parts/FORD",
          menuHtml(
            "SW01",
            todayModels.map((m) => ({ path: m.path, label: m.label, count: 1 })),
          ),
        ],
        ...todayModels.map(
          (m) =>
            [
              `https://sweep.test${m.path}`,
              classicCardsHtml("SW01", [
                {
                  vin: m.vin,
                  year: 2020,
                  title: `FORD ${m.label}`,
                  stock: m.stock,
                  dest: `https://sweep.test${m.path}${m.stock}/2020`,
                },
              ]),
            ] as const,
        ),
      ]);

      const res = await runFullSource(
        def,
        (url) => new Response(htmlMap.get(url) ?? "", { status: 200 }),
        {
          baseTimeMs: startUtcDayMs + dayOffset * 86_400_000,
          priorState: {
            priorCountsByYard: new Map([["sweep", priorVehicles.length]]),
            priorVehiclesByYard: new Map([["sweep", priorVehicles]]),
          },
        },
      );

      expect(ChunkRunOutcome.$is("Complete")(res.out)).toBe(true);

      for (const m of baseModels) {
        if (res.callsByTransport.http.includes(`https://sweep.test${m.path}`)) {
          refreshed.add(m.path);
        }
      }
    }

    expect(refreshed.size).toBe(baseModels.length);
  });

  test("P1 #5: short model page (United F-150 410 -> 12) is held/unreadable, Eagle 30-card cap passes cleanly, and dropped well-stocked makes hold tenant", async () => {
    // (a) United F-150 410 badge -> 12 rendered cards MUST NOT be accepted as complete (retries + holds).
    const united = makeTenant("united", "https://united5.test", "OH09", "browser");
    const unitedDef = createUrgiisSource({ tenants: [united] });

    const f150Cards = Array.from({ length: 12 }, (_, i) => ({
      vin: makeVin(1000 + i),
      year: 2019,
      title: "FORD F150 PICKUP",
      stock: `U${i}`,
      dest: `https://united5.test/parts/FORD/FORD_F150_PICKUP/U${i}/2019`,
    }));

    const focusCards = Array.from({ length: 10 }, (_, i) => ({
      vin: makeVin(1020 + i),
      year: 2018,
      title: "FORD FOCUS",
      stock: `UF${i}`,
      dest: `https://united5.test/parts/FORD/FOCUS/UF${i}/2018`,
    }));

    const shortPages = new Map<string, string>([
      ["https://united5.test/", ownerHtml("OH09", united.ownerClaims)],
      [
        "https://united5.test/parts/makes/",
        makesHtml("OH09", [{ path: "/parts/FORD", label: "FORD", count: 420 }]),
      ],
      ["https://united5.test/latest-arrivals/", classicCardsHtml("OH09", [], "arrivals")],
      [
        "https://united5.test/parts/FORD",
        menuHtml("OH09", [
          { path: "/parts/FORD/FORD_F150_PICKUP/", label: "FORD F150 PICKUP", count: 410 },
          { path: "/parts/FORD/FOCUS/", label: "FOCUS", count: 10 },
        ]),
      ],
      ["https://united5.test/parts/FORD/FORD_F150_PICKUP/", classicCardsHtml("OH09", f150Cards)],
      ["https://united5.test/parts/FORD/FOCUS/", classicCardsHtml("OH09", focusCards)],
    ]);

    const shortRes = await runFullSource(
      unitedDef,
      (url) => new Response(shortPages.get(url) ?? "", { status: 200 }),
    );

    expect(ChunkRunOutcome.$is("Failed")(shortRes.out)).toBe(true);
    // Retried the truncated F-150 page before failing closed.
    expect(
      shortRes.callsByTransport.browser.filter(
        (u) => u === "https://united5.test/parts/FORD/FORD_F150_PICKUP/",
      ).length,
    ).toBe(2);

    // (b) Eagle modelPageCap=30: 30 cards vs badge 62 passes cleanly while 12 cards vs 30 cap fails.
    const eagle = makeTenant("eagle", "https://eagle5.test", "EE52", "http", { modelPageCap: 30 });
    const eagleDef = createUrgiisSource({ tenants: [eagle] });

    const eagle30Cards = Array.from({ length: 30 }, (_, i) => ({
      vin: makeVin(1100 + i),
      year: 2018,
      title: "FORD ESCAPE",
      stock: `E${i}`,
      dest: `https://eagle5.test/parts/FORD/ESCAPE/E${i}/2018`,
    }));

    const eagleOtherModels = Array.from({ length: 12 }, (_, m) => {
      const cards = Array.from({ length: 25 }, (_, i) => ({
        vin: makeVin(2000 + m * 30 + i),
        year: 2017,
        title: `FORD M${m}`,
        stock: `EM${m}_${i}`,
        dest: `https://eagle5.test/parts/FORD/M${m}/EM${m}_${i}/2017`,
      }));

      return { path: `/parts/FORD/M${m}/`, label: `M${m}`, cards };
    });

    const eaglePages = new Map<string, string>([
      ["https://eagle5.test/", ownerHtml("EE52", eagle.ownerClaims)],
      [
        "https://eagle5.test/parts/makes/",
        makesHtml("EE52", [{ path: "/parts/FORD", label: "FORD", count: 62 + 12 * 25 }]),
      ],
      ["https://eagle5.test/latest-arrivals/", classicCardsHtml("EE52", [], "arrivals")],
      [
        "https://eagle5.test/parts/FORD",
        menuHtml("EE52", [
          { path: "/parts/FORD/ESCAPE/", label: "ESCAPE", count: 62 },
          ...eagleOtherModels.map((m) => ({ path: m.path, label: m.label, count: 25 })),
        ]),
      ],
      ["https://eagle5.test/parts/FORD/ESCAPE/", classicCardsHtml("EE52", eagle30Cards)],
      ...eagleOtherModels.map(
        (m) => [`https://eagle5.test${m.path}`, classicCardsHtml("EE52", m.cards)] as const,
      ),
    ]);

    const eagleOk = await runFullSource(
      eagleDef,
      (url) => new Response(eaglePages.get(url) ?? "", { status: 200 }),
    );

    expect(ChunkRunOutcome.$is("Complete")(eagleOk.out)).toBe(true);
    expect(eagleOk.vehicles).toHaveLength(30 + 12 * 25);

    // Eagle truncating to 12 of 30 capped cards triggers retry + short-page unreadable guard.
    const eagleShortRes = await runFullSource(eagleDef, (url) => {
      if (url === "https://eagle5.test/parts/FORD/ESCAPE/") {
        return new Response(classicCardsHtml("EE52", eagle30Cards.slice(0, 12)), { status: 200 });
      }

      return new Response(eaglePages.get(url) ?? "", { status: 200 });
    });

    expect(
      eagleShortRes.callsByTransport.http.filter(
        (u) => u === "https://eagle5.test/parts/FORD/ESCAPE/",
      ).length,
    ).toBe(2);

    // (c) United dropping Chevrolet + Mercedes (well-stocked makes) holds tenant even when aggregate coverage > 85%.
    const priorUnited: CensusVehicle[] = [
      ...Array.from({ length: 90 }, (_, i) =>
        makePriorVehicle(
          "united",
          makeVin(1200 + i),
          2018,
          "Ford",
          "Focus",
          `FD${i}`,
          `https://united5.test/parts/FORD/FOCUS/FD${i}/2018`,
        ),
      ),
      ...Array.from({ length: 90 }, (_, i) =>
        makePriorVehicle(
          "united",
          makeVin(1300 + i),
          2018,
          "Toyota",
          "Camry",
          `TY${i}`,
          `https://united5.test/parts/TOYOTA/CAMRY/TY${i}/2018`,
        ),
      ),
      ...Array.from({ length: 90 }, (_, i) =>
        makePriorVehicle(
          "united",
          makeVin(1400 + i),
          2018,
          "Honda",
          "Civic",
          `HN${i}`,
          `https://united5.test/parts/HONDA/CIVIC/HN${i}/2018`,
        ),
      ),
      ...Array.from({ length: 90 }, (_, i) =>
        makePriorVehicle(
          "united",
          makeVin(1500 + i),
          2018,
          "Nissan",
          "Altima",
          `NS${i}`,
          `https://united5.test/parts/NISSAN/ALTIMA/NS${i}/2018`,
        ),
      ),
      ...Array.from({ length: 20 }, (_, i) =>
        makePriorVehicle(
          "united",
          makeVin(1600 + i),
          2018,
          "Chevrolet",
          "Malibu",
          `CH${i}`,
          `https://united5.test/parts/CHEVROLET/MALIBU/CH${i}/2018`,
        ),
      ),
      ...Array.from({ length: 12 }, (_, i) =>
        makePriorVehicle(
          "united",
          makeVin(1650 + i),
          2018,
          "Mercedes-Benz",
          "C300",
          `MB${i}`,
          `https://united5.test/parts/MERCEDES/C300/MB${i}/2018`,
        ),
      ),
    ];

    // 360 / 392 = 91.8% aggregate vehicle coverage (>= 85%) and 4 / 6 = 66.7%... add 4 more small makes so make count >= 80% too!
    const extraMakes = ["Subaru", "Mazda", "Kia", "Hyundai", "Jeep", "Dodge"] as const;

    for (let m = 0; m < extraMakes.length; m += 1) {
      const mk = extraMakes[m] ?? "Subaru";

      for (let i = 0; i < 2; i += 1) {
        priorUnited.push(
          makePriorVehicle(
            "united",
            makeVin(1700 + m * 10 + i),
            2018,
            mk,
            "Base",
            `EX${m}_${i}`,
            `https://united5.test/parts/${mk.toUpperCase()}/BASE/EX${m}_${i}/2018`,
          ),
        );
      }
    }

    // 10 of 12 makes present (83.3% >= 80%) and 372 / 404 = 92.1% vehicles (>= 85%),
    // yet Chevrolet (20) + Mercedes-Benz (12) vanished -> MUST hold!
    const droppedMakesPages = new Map<string, string>([
      ["https://united5.test/", ownerHtml("OH09", united.ownerClaims)],
      [
        "https://united5.test/parts/makes/",
        makesHtml("OH09", [
          { path: "/parts/FORD", label: "FORD", count: 90 },
          { path: "/parts/TOYOTA", label: "TOYOTA", count: 90 },
          { path: "/parts/HONDA", label: "HONDA", count: 90 },
          { path: "/parts/NISSAN", label: "NISSAN", count: 90 },
          ...extraMakes.map((mk) => ({
            path: `/parts/${mk.toUpperCase()}`,
            label: mk.toUpperCase(),
            count: 2,
          })),
        ]),
      ],
    ]);

    const droppedRes = await runFullSource(
      unitedDef,
      (url) => new Response(droppedMakesPages.get(url) ?? "", { status: 200 }),
      {
        priorState: {
          priorCountsByYard: new Map([["united", priorUnited.length]]),
          priorVehiclesByYard: new Map([["united", priorUnited]]),
        },
      },
    );

    expect(ChunkRunOutcome.$is("Failed")(droppedRes.out)).toBe(true);

    if (ChunkRunOutcome.$is("Failed")(droppedRes.out)) {
      const held = droppedRes.out.outcomes[0];
      expect(held !== undefined && VerifiedYardOutcomes.$is("KeptYard")(held)).toBe(true);

      if (held !== undefined && VerifiedYardOutcomes.$is("KeptYard")(held)) {
        expect(held.reason).toBe("below-minimum-floor");
        expect(held.detail).toContain("disappeared makes");
      }
    }
  });

  test("Round 2 P1 #1 + P2 #4: duplicate arrivals-URL prior cars across multiple unreadable models deduplicate rechecks, keep all 11 cars, avoid double-counting, and finalize cleanly", async () => {
    const norbs = makeTenant("norbs", "https://norbs-dup.test", "EE91", "proxy");
    const def = createUrgiisSource({ tenants: [norbs] });

    // 45 readable Ford Focus cars + 2 unreadable Ford models (total unreadable badges 10/55 = 18.2% <= 30%)
    // plus 11 arrivals-URL Ford cars with an unmatched VPIC model ("Mustang Mach-E") matching BOTH unreadable Ford slices.
    const focusVins = Array.from({ length: 45 }, (_, i) => makeVin(3000 + i));
    const arrVins = Array.from({ length: 11 }, (_, i) => makeVin(3100 + i));

    const priorVehicles: CensusVehicle[] = [
      ...focusVins.map((vin, i) =>
        makePriorVehicle(
          "norbs",
          vin,
          2019,
          "Ford",
          "Focus",
          `FF${i}`,
          `https://norbs-dup.test/parts/FORD/FOCUS/FF${i}/2019`,
        ),
      ),
      ...arrVins.map((vin, i) =>
        makePriorVehicle(
          "norbs",
          vin,
          2021,
          "Ford",
          "Escape",
          `AE${i}`,
          "https://norbs-dup.test/latest-arrivals/",
        ),
      ),
    ];

    const htmlMap = new Map<string, string>([
      ["https://norbs-dup.test/", ownerHtml("EE91", norbs.ownerClaims)],
      [
        "https://norbs-dup.test/parts/makes/",
        makesHtml("EE91", [{ path: "/parts/FORD", label: "FORD", count: 55 }]),
      ],
      ["https://norbs-dup.test/latest-arrivals/", classicCardsHtml("EE91", [], "arrivals")],
      [
        "https://norbs-dup.test/parts/FORD",
        menuHtml("EE91", [
          { path: "/parts/FORD/FOCUS/", label: "FOCUS", count: 45 },
          { path: "/parts/FORD/ESCAPE/", label: "ESCAPE", count: 5 },
          { path: "/parts/FORD/EXPLORER/", label: "EXPLORER", count: 5 },
        ]),
      ],
      [
        "https://norbs-dup.test/parts/FORD/FOCUS/",
        classicCardsHtml(
          "EE91",
          focusVins.map((vin, i) => ({
            vin,
            year: 2019,
            title: "FORD FOCUS",
            stock: `FF${i}`,
            dest: `https://norbs-dup.test/parts/FORD/FOCUS/FF${i}/2019`,
          })),
        ),
      ],
      ["https://norbs-dup.test/parts/FORD/ESCAPE/", classicCardsHtml("EE91", [], "model")],
      ["https://norbs-dup.test/parts/FORD/EXPLORER/", classicCardsHtml("EE91", [], "model")],
    ]);

    const res = await runFullSource(
      def,
      (url) => {
        const html = htmlMap.get(url);

        if (html !== undefined) return new Response(html, { status: 200 });

        return new Response("unavailable", { status: 503 });
      },
      {
        priorState: {
          priorCountsByYard: new Map([["norbs", priorVehicles.length]]),
          priorVehiclesByYard: new Map([["norbs", priorVehicles]]),
        },
      },
    );

    expect(ChunkRunOutcome.$is("Complete")(res.out)).toBe(true);

    if (ChunkRunOutcome.$is("Complete")(res.out)) {
      const acc = res.out.outcomes[0];
      expect(acc !== undefined && VerifiedYardOutcomes.$is("AcceptedYard")(acc)).toBe(true);

      if (acc !== undefined && VerifiedYardOutcomes.$is("AcceptedYard")(acc)) {
        // All 11 arrivals-URL cars preserved once (not double-counted, not dropped, pendingRechecks reached 0)
        expect(acc.keptVehicles.map((k) => k.vin).sort()).toEqual([...arrVins].sort());
      }
    }

    // Defensive finalize() guard holds tenant if state was left unfinalized with pendingRechecks > 0.
    const started = def.start();

    const unfinalized = def.finalize?.({
      state: {
        tenants: {
          ...started.initialState.tenants,
          norbs: {
            ...(started.initialState.tenants.norbs ?? {
              startedAtDay: null,
              makes: [],
              pendingMenus: 0,
              pendingModels: 0,
              pendingRetries: 0,
              pendingDetails: 0,
              pendingRechecks: 0,
              rechecksPlanned: false,
              recheckFailureStreak: 0,
              recheckBreakerTripped: false,
              finalized: false,
              makeBadgeTotal: 0,
              modelBadgeTotal: 0,
              coveredBadgeTotal: 0,
              observedCardTotal: 0,
              brokenRouteBadges: 0,
              unreadableBadges: 0,
              failureStreak: 0,
              arrivals: [],
              consumedArrivals: [],
              publishedModels: [],
              modelIndex: {},
              retryModels: [],
              unreadableModels: [],
              pendingDetailCards: {},
              pendingRecheckCards: {},
              unreadableSlicesPending: [],
              acceptedByYard: {},
            }),
            pendingRechecks: 1,
            finalized: false,
          },
        },
      },
    });

    expect(unfinalized?.length).toBe(1);
    expect(unfinalized?.[0]?.yardCode).toBe("norbs");
  });

  test("Round 2 P1 #2: arrivals-URL car is never probed under a wrong model URL, and mismatched detail pages stay inconclusive", async () => {
    const norbs = makeTenant("norbs", "https://norbs-p12.test", "EE91", "proxy");
    const def = createUrgiisSource({ tenants: [norbs] });

    // (a) Dodge Ram with arrivals URL during unreadable /DODGE/DAKOTA/ -> never probed under /DODGE/DAKOTA/ and kept!
    // (b) 12 Dakota detail cars whose detail pages return wrong stock, wrong year, wrong VIN, or missing yearin -> all 12 kept!
    const chargerVins = Array.from({ length: 50 }, (_, i) => makeVin(3200 + i));
    const ramArrVin = makeVin(3300);
    const mismatchVins = Array.from({ length: 12 }, (_, i) => makeVin(3310 + i));

    const priorVehicles: CensusVehicle[] = [
      ...chargerVins.map((vin, i) =>
        makePriorVehicle(
          "norbs",
          vin,
          2019,
          "Dodge",
          "Charger",
          `DC${i}`,
          `https://norbs-p12.test/parts/DODGE/CHARGER/DC${i}/2019`,
        ),
      ),
      makePriorVehicle(
        "norbs",
        ramArrVin,
        2014,
        "Dodge",
        "Ram",
        "RAM1",
        "https://norbs-p12.test/latest-arrivals/",
      ),
      ...mismatchVins.map((vin, i) =>
        makePriorVehicle(
          "norbs",
          vin,
          2016,
          "Dodge",
          "Dakota",
          `DK${i}`,
          `https://norbs-p12.test/parts/DODGE/DAKOTA/DK${i}/2016`,
        ),
      ),
    ];

    const htmlMap = new Map<string, string>([
      ["https://norbs-p12.test/", ownerHtml("EE91", norbs.ownerClaims)],
      [
        "https://norbs-p12.test/parts/makes/",
        makesHtml("EE91", [{ path: "/parts/DODGE", label: "DODGE", count: 65 }]),
      ],
      ["https://norbs-p12.test/latest-arrivals/", classicCardsHtml("EE91", [], "arrivals")],
      [
        "https://norbs-p12.test/parts/DODGE",
        menuHtml("EE91", [
          { path: "/parts/DODGE/CHARGER/", label: "CHARGER", count: 50 },
          { path: "/parts/DODGE/DAKOTA/", label: "DAKOTA", count: 15 },
        ]),
      ],
      [
        "https://norbs-p12.test/parts/DODGE/CHARGER/",
        classicCardsHtml(
          "EE91",
          chargerVins.map((vin, i) => ({
            vin,
            year: 2019,
            title: "DODGE CHARGER",
            stock: `DC${i}`,
            dest: `https://norbs-p12.test/parts/DODGE/CHARGER/DC${i}/2019`,
          })),
        ),
      ],
      ["https://norbs-p12.test/parts/DODGE/DAKOTA/", classicCardsHtml("EE91", [], "model")],
    ]);

    for (let i = 0; i < mismatchVins.length; i += 1) {
      const vin = mismatchVins[i] ?? makeVin(3399);
      const url = `https://norbs-p12.test/parts/DODGE/DAKOTA/DK${i}/2016`;

      if (i % 4 === 0) {
        // Wrong stock
        htmlMap.set(
          url,
          `<!doctype html><html><head><script>var urgid = 'EE91';</script></head><body><div id="iiscont"><input name="stockno" value="OTHER99"><input name="yearin" value="2016"><ul><li class="iispartpagevin">VIN: ${vin}</li></ul></div></body></html>`,
        );
      } else if (i % 4 === 1) {
        // Wrong year
        htmlMap.set(
          url,
          `<!doctype html><html><head><script>var urgid = 'EE91';</script></head><body><div id="iiscont"><input name="stockno" value="DK${i}"><input name="yearin" value="2022"><ul><li class="iispartpagevin">VIN: ${vin}</li></ul></div></body></html>`,
        );
      } else if (i % 4 === 2) {
        // Wrong VIN
        htmlMap.set(
          url,
          `<!doctype html><html><head><script>var urgid = 'EE91';</script></head><body><div id="iiscont"><input name="stockno" value="DK${i}"><input name="yearin" value="2016"><ul><li class="iispartpagevin">VIN: ${makeVin(3450 + i)}</li></ul></div></body></html>`,
        );
      } else {
        // Missing yearin input
        htmlMap.set(
          url,
          `<!doctype html><html><head><script>var urgid = 'EE91';</script></head><body><div id="iiscont"><input name="stockno" value="DK${i}"><ul><li class="iispartpagevin">VIN: ${vin}</li></ul></div></body></html>`,
        );
      }
    }

    const res = await runFullSource(
      def,
      (url) => {
        // If code ever probed Dodge Ram under /DODGE/DAKOTA/RAM1/2014, a 404 would wrongly drop it.
        if (url.includes("/DAKOTA/RAM1/")) return new Response("Not Found", { status: 404 });

        return new Response(htmlMap.get(url) ?? "", { status: 200 });
      },
      {
        priorState: {
          priorCountsByYard: new Map([["norbs", priorVehicles.length]]),
          priorVehiclesByYard: new Map([["norbs", priorVehicles]]),
        },
      },
    );

    expect(ChunkRunOutcome.$is("Complete")(res.out)).toBe(true);
    // Dodge Ram was NEVER probed under /DODGE/DAKOTA/RAM1/2014.
    expect(res.callsByTransport.proxy.some((u) => u.includes("/DAKOTA/RAM1/"))).toBe(false);

    if (ChunkRunOutcome.$is("Complete")(res.out)) {
      const acc = res.out.outcomes[0];
      expect(acc !== undefined && VerifiedYardOutcomes.$is("AcceptedYard")(acc)).toBe(true);

      if (acc !== undefined && VerifiedYardOutcomes.$is("AcceptedYard")(acc)) {
        expect(acc.keptVehicles.map((k) => k.vin).sort()).toEqual(
          [ramArrVin, ...mismatchVins].sort(),
        );
      }
    }
  });

  test("Round 2 P1 #3: 100 rate-limited rechecks (429 Retry-After: 900) trip circuit breaker after 3 failures without delaying or failing healthy sibling tenants", async () => {
    const norbs = makeTenant("norbs", "https://norbs-429.test", "EE91", "proxy");
    const healthy = makeTenant("healthy", "https://healthy-429.test", "HL01", "http");
    const def = createUrgiisSource({ tenants: [norbs, healthy] });

    // 400 readable Focus cars + 100 unreadable Escape cars (20% <= 30%) so all 100 are within policy.
    const focusVins = Array.from({ length: 400 }, (_, i) => makeVin(4000 + i));
    const escapeVins = Array.from({ length: 100 }, (_, i) => makeVin(4500 + i));
    const healthyVin = makeVin(4700);

    const priorNorbs: CensusVehicle[] = [
      ...focusVins.map((vin, i) =>
        makePriorVehicle(
          "norbs",
          vin,
          2019,
          "Ford",
          "Focus",
          `NF${i}`,
          `https://norbs-429.test/parts/FORD/FOCUS/NF${i}/2019`,
        ),
      ),
      ...escapeVins.map((vin, i) =>
        makePriorVehicle(
          "norbs",
          vin,
          2018,
          "Ford",
          "Escape",
          `NE${i}`,
          `https://norbs-429.test/parts/FORD/ESCAPE/NE${i}/2018`,
        ),
      ),
    ];

    const htmlMap = new Map<string, string>([
      ["https://norbs-429.test/", ownerHtml("EE91", norbs.ownerClaims)],
      [
        "https://norbs-429.test/parts/makes/",
        makesHtml("EE91", [{ path: "/parts/FORD", label: "FORD", count: 505 }]),
      ],
      ["https://norbs-429.test/latest-arrivals/", classicCardsHtml("EE91", [], "arrivals")],
      [
        "https://norbs-429.test/parts/FORD",
        menuHtml("EE91", [
          { path: "/parts/FORD/FOCUS/", label: "FOCUS", count: 400 },
          { path: "/parts/FORD/ESCAPE/", label: "ESCAPE", count: 105 },
        ]),
      ],
      [
        "https://norbs-429.test/parts/FORD/FOCUS/",
        classicCardsHtml(
          "EE91",
          focusVins.map((vin, i) => ({
            vin,
            year: 2019,
            title: "FORD FOCUS",
            stock: `NF${i}`,
            dest: `https://norbs-429.test/parts/FORD/FOCUS/NF${i}/2019`,
          })),
        ),
      ],
      ["https://norbs-429.test/parts/FORD/ESCAPE/", classicCardsHtml("EE91", [], "model")],
      ["https://healthy-429.test/", ownerHtml("HL01", healthy.ownerClaims)],
      [
        "https://healthy-429.test/parts/makes/",
        makesHtml("HL01", [{ path: "/parts/HONDA", label: "HONDA", count: 1 }]),
      ],
      ["https://healthy-429.test/latest-arrivals/", classicCardsHtml("HL01", [], "arrivals")],
      [
        "https://healthy-429.test/parts/HONDA",
        menuHtml("HL01", [{ path: "/parts/HONDA/CIVIC/", label: "CIVIC", count: 1 }]),
      ],
      [
        "https://healthy-429.test/parts/HONDA/CIVIC/",
        classicCardsHtml("HL01", [
          {
            vin: healthyVin,
            year: 2020,
            title: "HONDA CIVIC",
            stock: "HC1",
            dest: "https://healthy-429.test/parts/HONDA/CIVIC/HC1/2020",
          },
        ]),
      ],
    ]);

    let recheck429Count = 0;

    const res = await runFullSource(
      def,
      (url) => {
        const html = htmlMap.get(url);

        if (html !== undefined) return new Response(html, { status: 200 });

        if (url.startsWith("https://norbs-429.test/parts/FORD/ESCAPE/")) {
          recheck429Count += 1;

          return new Response("Rate limited", {
            status: 429,
            headers: { "retry-after": "900" },
          });
        }

        return new Response("", { status: 200 });
      },
      {
        priorState: {
          priorCountsByYard: new Map([["norbs", priorNorbs.length]]),
          priorVehiclesByYard: new Map([["norbs", priorNorbs]]),
        },
      },
    );

    expect(ChunkRunOutcome.$is("Complete")(res.out)).toBe(true);
    // Circuit breaker tripped after exactly 3 consecutive 429s and canceled the remaining 97 rechecks with 0 deferrals!
    expect(recheck429Count).toBe(3);
    expect(res.defers).toBe(0);

    if (ChunkRunOutcome.$is("Complete")(res.out)) {
      const norbsAcc = res.out.outcomes.find(
        (o) => VerifiedYardOutcomes.$is("AcceptedYard")(o) && o.yard.code === "norbs",
      );

      const healthyAcc = res.out.outcomes.find(
        (o) => VerifiedYardOutcomes.$is("AcceptedYard")(o) && o.yard.code === "healthy",
      );

      expect(norbsAcc !== undefined && VerifiedYardOutcomes.$is("AcceptedYard")(norbsAcc)).toBe(
        true,
      );
      expect(healthyAcc !== undefined && VerifiedYardOutcomes.$is("AcceptedYard")(healthyAcc)).toBe(
        true,
      );

      if (norbsAcc !== undefined && VerifiedYardOutcomes.$is("AcceptedYard")(norbsAcc)) {
        expect(norbsAcc.keptVehicles.length).toBe(100);
      }

      expect(res.vehicles.some((v) => v.vehicle.vin === healthyVin)).toBe(true);
    }
  });

  test("Round 2 P2 #1: cross-model deterministic daily hash ranking prevents a 120-car unreadable model from starving a 10-car model", async () => {
    const norbs = makeTenant("norbs", "https://norbs-starve.test", "EE91", "proxy");
    const def = createUrgiisSource({ tenants: [norbs] });

    const focusVins = Array.from({ length: 450 }, (_, i) => makeVin(5000 + i));
    const model1Vins = Array.from({ length: 120 }, (_, i) => makeVin(5500 + i));
    const model2SoldVins = Array.from({ length: 10 }, (_, i) => makeVin(5700 + i));

    const priorVehicles: CensusVehicle[] = [
      ...focusVins.map((vin, i) =>
        makePriorVehicle(
          "norbs",
          vin,
          2019,
          "Ford",
          "Focus",
          `SF${i}`,
          `https://norbs-starve.test/parts/FORD/FOCUS/SF${i}/2019`,
        ),
      ),
      ...model1Vins.map((vin, i) =>
        makePriorVehicle(
          "norbs",
          vin,
          2018,
          "Ford",
          "Escape",
          `SE${i}`,
          `https://norbs-starve.test/parts/FORD/ESCAPE/SE${i}/2018`,
        ),
      ),
      ...model2SoldVins.map((vin, i) =>
        makePriorVehicle(
          "norbs",
          vin,
          2017,
          "Ford",
          "Fusion",
          `SU${i}`,
          `https://norbs-starve.test/parts/FORD/FUSION/SU${i}/2017`,
        ),
      ),
    ];

    const htmlMap = new Map<string, string>([
      ["https://norbs-starve.test/", ownerHtml("EE91", norbs.ownerClaims)],
      [
        "https://norbs-starve.test/parts/makes/",
        makesHtml("EE91", [{ path: "/parts/FORD", label: "FORD", count: 586 }]),
      ],
      ["https://norbs-starve.test/latest-arrivals/", classicCardsHtml("EE91", [], "arrivals")],
      [
        "https://norbs-starve.test/parts/FORD",
        menuHtml("EE91", [
          { path: "/parts/FORD/FOCUS/", label: "FOCUS", count: 450 },
          { path: "/parts/FORD/ESCAPE/", label: "ESCAPE", count: 125 },
          { path: "/parts/FORD/FUSION/", label: "FUSION", count: 11 },
        ]),
      ],
      [
        "https://norbs-starve.test/parts/FORD/FOCUS/",
        classicCardsHtml(
          "EE91",
          focusVins.map((vin, i) => ({
            vin,
            year: 2019,
            title: "FORD FOCUS",
            stock: `SF${i}`,
            dest: `https://norbs-starve.test/parts/FORD/FOCUS/SF${i}/2019`,
          })),
        ),
      ],
      ["https://norbs-starve.test/parts/FORD/ESCAPE/", classicCardsHtml("EE91", [], "model")],
      ["https://norbs-starve.test/parts/FORD/FUSION/", classicCardsHtml("EE91", [], "model")],
    ]);

    for (let i = 0; i < model1Vins.length; i += 1) {
      const vin = model1Vins[i] ?? makeVin(5999);
      htmlMap.set(
        `https://norbs-starve.test/parts/FORD/ESCAPE/SE${i}/2018`,
        `<!doctype html><html><head><script>var urgid = 'EE91';</script></head><body><div id="iiscont"><input name="stockno" value="SE${i}"><input name="yearin" value="2018"><ul><li class="iispartpagevin">VIN: ${vin}</li></ul></div></body></html>`,
      );
    }

    const probedFusionUrls: string[] = [];

    const res = await runFullSource(
      def,
      (url) => {
        if (url.startsWith("https://norbs-starve.test/parts/FORD/FUSION/SU")) {
          probedFusionUrls.push(url);

          return new Response("Not Found", { status: 404 });
        }

        return new Response(htmlMap.get(url) ?? "", { status: 200 });
      },
      {
        priorState: {
          priorCountsByYard: new Map([["norbs", priorVehicles.length]]),
          priorVehiclesByYard: new Map([["norbs", priorVehicles]]),
        },
      },
    );

    expect(ChunkRunOutcome.$is("Complete")(res.out)).toBe(true);
    // Model 2 (Fusion) was probed even though Model 1 (Escape) had 120 > 100 candidates!
    expect(probedFusionUrls.length).toBeGreaterThan(0);

    if (ChunkRunOutcome.$is("Complete")(res.out)) {
      const acc = res.out.outcomes[0];
      expect(acc !== undefined && VerifiedYardOutcomes.$is("AcceptedYard")(acc)).toBe(true);

      if (acc !== undefined && VerifiedYardOutcomes.$is("AcceptedYard")(acc)) {
        const keptSet = new Set(acc.keptVehicles.map((k) => k.vin));

        // Every probed sold Fusion car departed cleanly instead of being kept.
        for (const url of probedFusionUrls) {
          const idx = Number(/\/SU(\d+)\//u.exec(url)?.[1] ?? -1);
          const vin = model2SoldVins[idx];

          if (vin !== undefined) expect(keptSet.has(vin)).toBe(false);
        }
      }
    }
  });

  test("Round 3 P1 #1: 100 slow rechecks crossing the 180s chunk wall budget pause cleanly across chunks without holding the yard", async () => {
    const norbs = makeTenant("norbs", "https://norbs-wall.test", "EE91", "proxy");
    const def = createUrgiisSource({ tenants: [norbs] });

    const focusVins = Array.from({ length: 400 }, (_, i) => makeVin(6000 + i));
    const liveRecheckVins = Array.from({ length: 50 }, (_, i) => makeVin(6500 + i));
    const soldRecheckVins = Array.from({ length: 50 }, (_, i) => makeVin(6600 + i));

    const priorVehicles: CensusVehicle[] = [
      ...focusVins.map((vin, i) =>
        makePriorVehicle(
          "norbs",
          vin,
          2019,
          "Ford",
          "Focus",
          `WF${i}`,
          `https://norbs-wall.test/parts/FORD/FOCUS/WF${i}/2019`,
        ),
      ),
      ...liveRecheckVins.map((vin, i) =>
        makePriorVehicle(
          "norbs",
          vin,
          2018,
          "Ford",
          "Escape",
          `WL${i}`,
          `https://norbs-wall.test/parts/FORD/ESCAPE/WL${i}/2018`,
        ),
      ),
      ...soldRecheckVins.map((vin, i) =>
        makePriorVehicle(
          "norbs",
          vin,
          2018,
          "Ford",
          "Escape",
          `WS${i}`,
          `https://norbs-wall.test/parts/FORD/ESCAPE/WS${i}/2018`,
        ),
      ),
    ];

    const htmlMap = new Map<string, string>([
      ["https://norbs-wall.test/", ownerHtml("EE91", norbs.ownerClaims)],
      [
        "https://norbs-wall.test/parts/makes/",
        makesHtml("EE91", [{ path: "/parts/FORD", label: "FORD", count: 505 }]),
      ],
      ["https://norbs-wall.test/latest-arrivals/", classicCardsHtml("EE91", [], "arrivals")],
      [
        "https://norbs-wall.test/parts/FORD",
        menuHtml("EE91", [
          { path: "/parts/FORD/FOCUS/", label: "FOCUS", count: 400 },
          { path: "/parts/FORD/ESCAPE/", label: "ESCAPE", count: 105 },
        ]),
      ],
      [
        "https://norbs-wall.test/parts/FORD/FOCUS/",
        classicCardsHtml(
          "EE91",
          focusVins.map((vin, i) => ({
            vin,
            year: 2019,
            title: "FORD FOCUS",
            stock: `WF${i}`,
            dest: `https://norbs-wall.test/parts/FORD/FOCUS/WF${i}/2019`,
          })),
        ),
      ],
      ["https://norbs-wall.test/parts/FORD/ESCAPE/", classicCardsHtml("EE91", [], "model")],
    ]);

    for (let i = 0; i < liveRecheckVins.length; i += 1) {
      const vin = liveRecheckVins[i] ?? makeVin(6999);
      htmlMap.set(
        `https://norbs-wall.test/parts/FORD/ESCAPE/WL${i}/2018`,
        `<!doctype html><html><head><script>var urgid = 'EE91';</script></head><body><div id="iiscont"><input name="stockno" value="WL${i}"><input name="yearin" value="2018"><ul><li class="iispartpagevin">VIN: ${vin}</li></ul></div></body></html>`,
      );
    }

    const res = await runFullSource(
      def,
      (url) => {
        if (url.startsWith("https://norbs-wall.test/parts/FORD/ESCAPE/WS")) {
          return new Response("Not Found", { status: 404 });
        }

        return new Response(htmlMap.get(url) ?? "", { status: 200 });
      },
      {
        perRequestMs: 6_000,
        maxChunks: 20,
        priorState: {
          priorCountsByYard: new Map([["norbs", priorVehicles.length]]),
          priorVehiclesByYard: new Map([["norbs", priorVehicles]]),
        },
      },
    );

    expect(ChunkRunOutcome.$is("Complete")(res.out)).toBe(true);
    // 100 rechecks at 6s/page = 600s > 180s wall budget -> paused across multiple chunks cleanly!
    expect(res.chunks).toBeGreaterThanOrEqual(4);

    if (ChunkRunOutcome.$is("Complete")(res.out)) {
      const acc = res.out.outcomes[0];
      expect(acc !== undefined && VerifiedYardOutcomes.$is("AcceptedYard")(acc)).toBe(true);

      if (acc !== undefined && VerifiedYardOutcomes.$is("AcceptedYard")(acc)) {
        const pubVins = new Set(res.vehicles.map((v) => v.vehicle.vin));
        expect(pubVins.size).toBe(450);

        for (const v of liveRecheckVins) expect(pubVins.has(v)).toBe(true);

        for (const v of soldRecheckVins) expect(pubVins.has(v)).toBe(false);
        expect(acc.keptVehicles).toHaveLength(0);
      }
    }
  });

  test("Round 3 P1 #2: readModelKeys excludes single arrivals/recheck cars (mixed recheck outcome + second Ram in today's arrivals)", async () => {
    // (a) Mixed recheck outcome: 11 arrivals-URL cars across 2 unreadable Ford models where 1 returns listed and 10 return inconclusive.
    const norbsA = makeTenant("norbs", "https://norbs-mix.test", "EE91", "proxy");
    const defA = createUrgiisSource({ tenants: [norbsA] });

    const focusVins = Array.from({ length: 45 }, (_, i) => makeVin(7000 + i));
    const arrVins = Array.from({ length: 11 }, (_, i) => makeVin(7100 + i));
    const listedVin = arrVins[0] ?? makeVin(7100);

    const priorA: CensusVehicle[] = [
      ...focusVins.map((vin, i) =>
        makePriorVehicle(
          "norbs",
          vin,
          2019,
          "Ford",
          "Focus",
          `MF${i}`,
          `https://norbs-mix.test/parts/FORD/FOCUS/MF${i}/2019`,
        ),
      ),
      ...arrVins.map((vin, i) =>
        makePriorVehicle(
          "norbs",
          vin,
          2021,
          "Ford",
          "Escape",
          `ME${i}`,
          "https://norbs-mix.test/latest-arrivals/",
        ),
      ),
    ];

    const pagesA = new Map<string, string>([
      ["https://norbs-mix.test/", ownerHtml("EE91", norbsA.ownerClaims)],
      [
        "https://norbs-mix.test/parts/makes/",
        makesHtml("EE91", [{ path: "/parts/FORD", label: "FORD", count: 55 }]),
      ],
      ["https://norbs-mix.test/latest-arrivals/", classicCardsHtml("EE91", [], "arrivals")],
      [
        "https://norbs-mix.test/parts/FORD",
        menuHtml("EE91", [
          { path: "/parts/FORD/FOCUS/", label: "FOCUS", count: 45 },
          { path: "/parts/FORD/ESCAPE/", label: "ESCAPE", count: 5 },
          { path: "/parts/FORD/EXPLORER/", label: "EXPLORER", count: 5 },
        ]),
      ],
      [
        "https://norbs-mix.test/parts/FORD/FOCUS/",
        classicCardsHtml(
          "EE91",
          focusVins.map((vin, i) => ({
            vin,
            year: 2019,
            title: "FORD FOCUS",
            stock: `MF${i}`,
            dest: `https://norbs-mix.test/parts/FORD/FOCUS/MF${i}/2019`,
          })),
        ),
      ],
      ["https://norbs-mix.test/parts/FORD/ESCAPE/", classicCardsHtml("EE91", [], "model")],
      ["https://norbs-mix.test/parts/FORD/EXPLORER/", classicCardsHtml("EE91", [], "model")],
      [
        "https://norbs-mix.test/parts/FORD/ESCAPE/ME0/2021",
        `<!doctype html><html><head><script>var urgid = 'EE91';</script></head><body><div id="iiscont"><input name="stockno" value="ME0"><input name="yearin" value="2021"><ul><li class="iispartpagevin">VIN: ${listedVin}</li></ul></div></body></html>`,
      ],
    ]);

    const resA = await runFullSource(
      defA,
      (url) => {
        const html = pagesA.get(url);

        if (html !== undefined) return new Response(html, { status: 200 });

        // Remaining 10 rechecks return inconclusive (missing yearin) so breaker never trips and all 10 stay kept.
        return new Response(
          `<!doctype html><html><head><script>var urgid = 'EE91';</script></head><body><div id="iiscont"><input name="stockno" value="OTHER"></div></body></html>`,
          { status: 200 },
        );
      },
      {
        priorState: {
          priorCountsByYard: new Map([["norbs", priorA.length]]),
          priorVehiclesByYard: new Map([["norbs", priorA]]),
        },
      },
    );

    expect(ChunkRunOutcome.$is("Complete")(resA.out)).toBe(true);

    if (ChunkRunOutcome.$is("Complete")(resA.out)) {
      const acc = resA.out.outcomes[0];
      expect(acc !== undefined && VerifiedYardOutcomes.$is("AcceptedYard")(acc)).toBe(true);

      if (acc !== undefined && VerifiedYardOutcomes.$is("AcceptedYard")(acc)) {
        expect(resA.vehicles.some((v) => v.vehicle.vin === listedVin)).toBe(true);
        expect(acc.keptVehicles.map((k) => k.vin).sort()).toEqual([...arrVins.slice(1)].sort());
      }
    }

    // (b) Second Ram in today's arrivals during unreadable /DODGE/DAKOTA/ MUST NOT drop the original prior Ram!
    const norbsB = makeTenant("norbs", "https://norbs-ram.test", "EE91", "proxy");
    const defB = createUrgiisSource({ tenants: [norbsB] });
    const chargerVins = Array.from({ length: 20 }, (_, i) => makeVin(7200 + i));
    const priorRamVin = makeVin(7250);
    const newArrivalRamVin = makeVin(7251);

    const priorB: CensusVehicle[] = [
      ...chargerVins.map((vin, i) =>
        makePriorVehicle(
          "norbs",
          vin,
          2019,
          "Dodge",
          "Charger",
          `RC${i}`,
          `https://norbs-ram.test/parts/DODGE/CHARGER/RC${i}/2019`,
        ),
      ),
      makePriorVehicle(
        "norbs",
        priorRamVin,
        2014,
        "Dodge",
        "Ram",
        "OLD1",
        "https://norbs-ram.test/latest-arrivals/",
      ),
    ];

    const pagesB = new Map<string, string>([
      ["https://norbs-ram.test/", ownerHtml("EE91", norbsB.ownerClaims)],
      [
        "https://norbs-ram.test/parts/makes/",
        makesHtml("EE91", [{ path: "/parts/DODGE", label: "DODGE", count: 25 }]),
      ],
      [
        "https://norbs-ram.test/latest-arrivals/",
        classicCardsHtml(
          "EE91",
          [
            {
              vin: newArrivalRamVin,
              year: 2015,
              title: "DODGE RAM",
              stock: "NEW1",
              dest: "https://norbs-ram.test/parts/DODGE/RAM/NEW1/2015",
            },
          ],
          "arrivals",
        ),
      ],
      [
        "https://norbs-ram.test/parts/DODGE",
        menuHtml("EE91", [
          { path: "/parts/DODGE/CHARGER/", label: "CHARGER", count: 20 },
          { path: "/parts/DODGE/DAKOTA/", label: "DAKOTA", count: 5 },
        ]),
      ],
      [
        "https://norbs-ram.test/parts/DODGE/CHARGER/",
        classicCardsHtml(
          "EE91",
          chargerVins.map((vin, i) => ({
            vin,
            year: 2019,
            title: "DODGE CHARGER",
            stock: `RC${i}`,
            dest: `https://norbs-ram.test/parts/DODGE/CHARGER/RC${i}/2019`,
          })),
        ),
      ],
      ["https://norbs-ram.test/parts/DODGE/DAKOTA/", classicCardsHtml("EE91", [], "model")],
    ]);

    const resB = await runFullSource(
      defB,
      (url) => new Response(pagesB.get(url) ?? "", { status: 200 }),
      {
        priorState: {
          priorCountsByYard: new Map([["norbs", priorB.length]]),
          priorVehiclesByYard: new Map([["norbs", priorB]]),
        },
      },
    );

    expect(ChunkRunOutcome.$is("Complete")(resB.out)).toBe(true);

    if (ChunkRunOutcome.$is("Complete")(resB.out)) {
      const acc = resB.out.outcomes[0];
      expect(acc !== undefined && VerifiedYardOutcomes.$is("AcceptedYard")(acc)).toBe(true);

      if (acc !== undefined && VerifiedYardOutcomes.$is("AcceptedYard")(acc)) {
        expect(resB.vehicles.some((v) => v.vehicle.vin === newArrivalRamVin)).toBe(true);
        expect(acc.keptVehicles.map((k) => k.vin)).toEqual([priorRamVin]);
      }
    }
  });

  test("Round 3 P2 #1 + P2 #2: cached HIT 404 twice on recheck and guessed arrivals-URL 404 keep the car without holding the yard", async () => {
    const norbs = makeTenant("norbs", "https://norbs-p2.test", "EE91", "proxy");
    const def = createUrgiisSource({ tenants: [norbs] });

    const focusVins = Array.from({ length: 20 }, (_, i) => makeVin(7400 + i));
    const cached404Vin = makeVin(7450);
    const guessedArrVin = makeVin(7451);

    const priorVehicles: CensusVehicle[] = [
      ...focusVins.map((vin, i) =>
        makePriorVehicle(
          "norbs",
          vin,
          2019,
          "Ford",
          "Focus",
          `PF${i}`,
          `https://norbs-p2.test/parts/FORD/FOCUS/PF${i}/2019`,
        ),
      ),
      makePriorVehicle(
        "norbs",
        cached404Vin,
        2018,
        "Ford",
        "Escape",
        "C404",
        "https://norbs-p2.test/parts/FORD/ESCAPE/C404/2018",
      ),
      makePriorVehicle(
        "norbs",
        guessedArrVin,
        2018,
        "Ford",
        "Escape",
        "GARR",
        "https://norbs-p2.test/latest-arrivals/",
      ),
    ];

    const htmlMap = new Map<string, string>([
      ["https://norbs-p2.test/", ownerHtml("EE91", norbs.ownerClaims)],
      [
        "https://norbs-p2.test/parts/makes/",
        makesHtml("EE91", [{ path: "/parts/FORD", label: "FORD", count: 25 }]),
      ],
      ["https://norbs-p2.test/latest-arrivals/", classicCardsHtml("EE91", [], "arrivals")],
      [
        "https://norbs-p2.test/parts/FORD",
        menuHtml("EE91", [
          { path: "/parts/FORD/FOCUS/", label: "FOCUS", count: 20 },
          { path: "/parts/FORD/ESCAPE/", label: "ESCAPE", count: 5 },
        ]),
      ],
      [
        "https://norbs-p2.test/parts/FORD/FOCUS/",
        classicCardsHtml(
          "EE91",
          focusVins.map((vin, i) => ({
            vin,
            year: 2019,
            title: "FORD FOCUS",
            stock: `PF${i}`,
            dest: `https://norbs-p2.test/parts/FORD/FOCUS/PF${i}/2019`,
          })),
        ),
      ],
      ["https://norbs-p2.test/parts/FORD/ESCAPE/", classicCardsHtml("EE91", [], "model")],
    ]);

    const res = await runFullSource(
      def,
      (url) => {
        if (url === "https://norbs-p2.test/parts/FORD/ESCAPE/C404/2018") {
          // Cached HIT 404 on both initial request and uncached retry -> inconclusive, yard still accepted!
          return new Response("Not Found", {
            status: 404,
            headers: { "cf-cache-status": "HIT", age: "60" },
          });
        }

        if (url === "https://norbs-p2.test/parts/FORD/ESCAPE/GARR/2018") {
          // Guessed arrivals-URL detail returning uncached 404 -> inconclusive (never dropped on a guessed URL!)
          return new Response("Not Found", { status: 404 });
        }

        return new Response(htmlMap.get(url) ?? "", { status: 200 });
      },
      {
        priorState: {
          priorCountsByYard: new Map([["norbs", priorVehicles.length]]),
          priorVehiclesByYard: new Map([["norbs", priorVehicles]]),
        },
      },
    );

    expect(ChunkRunOutcome.$is("Complete")(res.out)).toBe(true);

    if (ChunkRunOutcome.$is("Complete")(res.out)) {
      const acc = res.out.outcomes[0];
      expect(acc !== undefined && VerifiedYardOutcomes.$is("AcceptedYard")(acc)).toBe(true);

      if (acc !== undefined && VerifiedYardOutcomes.$is("AcceptedYard")(acc)) {
        expect(acc.keptVehicles.map((k) => k.vin).sort()).toEqual(
          [cached404Vin, guessedArrVin].sort(),
        );
      }
    }
  });
});
