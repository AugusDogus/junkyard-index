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
  } = {},
) {
  const callsByTransport: Record<TransportKind, string[]> = {
    http: [],
    proxy: [],
    browser: [],
  };

  const makeAdapter = (kind: TransportKind): TransportAdapter => {
    const base = createHttpTransportAdapter(async (input) => {
      const url = input instanceof URL ? input.href : input;
      callsByTransport[kind].push(url);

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
  let clockMs = options.baseTimeMs ?? Date.parse(`${DAY}T06:00:00.000Z`);
  let cursor: EngineCursorEnvelope | null = null;
  let chunks = 0;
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

    return { out, vehicles, callsByTransport, chunks, cursorExceededSoftLimit, warnings };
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

    const priorState: PriorRunSnapshot = {
      priorCountsByYard: new Map([["norbs", 9]]),
      priorVehiclesByYard: new Map([["norbs", [priorF150]]]),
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
});
