import { readPickersCensus } from "./pickers-census.ts";
import { parsePickersInventory, pickersPairs } from "./pickers-parser.ts";
import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { Schema } from "effect";
import { vinplusPairQuery } from "../vinplus/protocol.ts";
import { jolietQuery } from "./joliet-parser.ts";
import {
  jolietTestAnalytics,
  jolietTestConfig,
  jolietTestContact,
  jolietTestInventory,
  jolietTestOwner,
  jolietTestRecord,
  jolietTestSearch,
} from "./joliet-test-fixtures.ts";
import {
  JOLIET_ANALYTICS_URL,
  JOLIET_CONFIG_URL,
  JOLIET_CONTACT_URL,
  JOLIET_INVENTORY_URL,
  JOLIET_ORIGIN,
  JOLIET_SEARCH_URL,
} from "./joliet-yard.ts";
import { PICKERS_OPERATOR_ID, PICKERS_SEARCH_URL, PICKERS_SITES } from "./pickers-yards.ts";
import { UWRENCH_SCOPE } from "./uwrench-parser.ts";
import {
  uwrenchTestConfig,
  uwrenchTestInventory,
  uwrenchTestOwner,
  uwrenchTestRecord,
} from "./uwrench-test-fixtures.ts";
import {
  UWRENCH_ANALYTICS_URL,
  UWRENCH_CONFIG_URL,
  UWRENCH_INVENTORY_URL,
  UWRENCH_ORIGIN,
  UWRENCH_SEARCH_URL,
} from "./uwrench-yard.ts";
import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { Effect } from "effect";
import {
  pipesTestConfig,
  pipesTestDirections,
  pipesTestInventory,
  pipesTestOwner,
  pipesTestSearch,
} from "./pipes-test-fixtures.ts";
import {
  InvalidPublicVinplusCensus,
  PublicVinplusRelease,
  replayPublicVinplusArchive,
} from "./archive.ts";
import { get, post, type Control, type ReadCheckpoint } from "./controls.ts";
import { pipesQuery } from "./pipes-parser.ts";
import {
  PIPES_CONFIG_URL,
  PIPES_DIRECTIONS_URL,
  PIPES_INVENTORY_URL,
  PIPES_ORIGIN,
  PIPES_SEARCH_URL,
} from "./pipes-yard.ts";

const hash = (value: string | Uint8Array) => createHash("sha256").update(value).digest("hex");
const day = "2026-12-01";
const runId = "10000000-0000-4000-8000-000000000001";
const startedAt = Date.parse(day + "T08:15:00Z");

const pipesContext = [
  [get(PIPES_ORIGIN + "/"), pipesTestOwner],
  [post(PIPES_INVENTORY_URL, "VehicleMake=&VehicleModel="), pipesTestInventory([])],
  [get(PIPES_DIRECTIONS_URL), pipesTestDirections],
  [get(PIPES_CONFIG_URL), pipesTestConfig],
] as const;

const inventory = [
  post(PIPES_INVENTORY_URL, "VehicleMake=FORD&VehicleModel="),
  pipesTestInventory(),
] as const;

const search = [
  post(PIPES_SEARCH_URL, JSON.stringify(pipesQuery({ make: "FORD", model: "FOCUS" }))),
  pipesTestSearch(),
] as const;

type RecordedControl = readonly [Control, string];

type FixtureStep = {
  controls: readonly RecordedControl[];
  pages: number;
  members: readonly (readonly [string, string])[];
};

function archiveFixture(
  source: typeof PublicVinplusRelease.Type.source,
  steps: readonly FixtureStep[],
) {
  const bodies = new Map<string, Uint8Array>();
  let ordinal = 0;
  let pages = 0;
  let beforeSha256 = hash("fixture start");
  const startSha256 = beforeSha256;
  const checkpoints = [];
  const responses = [];

  for (const step of steps) {
    const afterSha256 = hash("fixture after checkpoint " + ordinal);

    const snapshotSha256 = hash(
      JSON.stringify([step.members.map((row) => JSON.stringify(row)).sort(), []]),
    );

    checkpoints.push({
      beforeSha256,
      afterSha256,
      pagesBefore: pages,
      pagesAfter: pages + step.pages,
      snapshotSha256,
      documents: step.controls.length,
    });
    pages += step.pages;
    beforeSha256 = afterSha256;

    for (const [control, text] of step.controls) {
      const raw = new TextEncoder().encode(text);
      const sha256 = hash(raw);
      const sentAt = startedAt + ordinal++ * 1000;
      bodies.set(sha256, raw);
      responses.push({
        target: control.target,
        method: control.method,
        requestSha256: hash(control.method === "POST" ? control.body : ""),
        status: 200,
        bytes: raw.length,
        sha256,
        sentAt,
        receivedAt: sentAt + 10,
        finishedAt: sentAt + 20,
      });
    }
  }

  const completedAt = startedAt + ordinal * 1000;
  const final = checkpoints.at(-1);
  const accepted = steps.reduce((sum, step) => sum + step.members.length, 0);

  if (!final) throw new Error("Fixture requires a closing checkpoint.");

  return {
    bodies,
    manifest: {
      version: 1,
      source,
      day,
      runId,
      startedAt,
      sourceStartedAt: startedAt,
      completedAt,
      ordinaryClock: { commitStartedAt: completedAt + 1000, publishedAt: completedAt + 2000 },
      winningCheckpoint: {
        startSha256,
        terminalSha256: final.afterSha256,
        snapshotSha256: final.snapshotSha256,
      },
      checkpoints,
      expected: { pages, accepted, processed: accepted, rejected: 0, duplicates: 0 },
      responses,
    },
  };
}

function fixture() {
  return archiveFixture("pipes", [
    {
      controls: [...pipesContext, inventory, search, inventory, search, search, ...pipesContext],
      pages: 13,
      members: [["1FAHP3FN0AW123456", "shreveport"]],
    },
  ]);
}

function replay({ manifest, bodies }: ReturnType<typeof fixture>) {
  const bytes = new TextEncoder().encode(JSON.stringify(manifest));

  const release: typeof PublicVinplusRelease.Type = {
    source: manifest.source,
    day,
    runId,
    closureSha256: hash(bytes),
  };

  return Effect.runPromise(
    replayPublicVinplusArchive(release, bytes, (digest) => {
      const body = bodies.get(digest);

      return body
        ? Effect.succeed(body)
        : Effect.fail(new InvalidPublicVinplusCensus({ message: "Fixture body is missing." }));
    }),
  );
}

test("Pipes replays its exact native selectors, VinPlus location and closing controls", async () => {
  const result = await replay(fixture());

  expect([result.documents, result.pages, result.vehicles.length]).toEqual([13, 13, 1]);
  expect(result.vehicles[0]).toMatchObject({
    vin: "1FAHP3FN0AW123456",
    locationCode: "shreveport",
    source: "pipes",
    year: 2010,
    make: "Ford",
    model: "FOCUS",
    stockNumber: "STK041000",
    availableDate: "2026-11-03",
    imageUrl: "https://www.pipesupullit.net/PipesPhotos/STK041000.jpg",
  });
});

test("Pipes refuses a substituted native request and a broken winning chain", async () => {
  const changed = fixture();
  const search = changed.manifest.responses[5];

  if (!search) throw new Error("Missing synthetic Pipes search.");
  search.requestSha256 = hash("wrong location");

  await expect(replay(changed)).rejects.toThrow(/wire control/);
  const broken = fixture();
  broken.manifest.winningCheckpoint.terminalSha256 = hash("different cursor");

  await expect(replay(broken)).rejects.toThrow(/accepted checkpoint/);
});

test("Joliet binds repeated contexts, its own analytics, and each chunk's membership", async () => {
  const other = {
    ...jolietTestRecord,
    stock: "STK075103",
    vin: "1FAHP2J89EG117595",
    model: "TRANSIT",
  };

  const records = [jolietTestRecord, other];

  const context = [
    [get(JOLIET_ORIGIN + "/"), jolietTestOwner],
    [get(JOLIET_CONTACT_URL), jolietTestContact],
    [get(JOLIET_INVENTORY_URL), jolietTestInventory(records)],
    [get(JOLIET_CONFIG_URL), jolietTestConfig],
    [get(JOLIET_ANALYTICS_URL), jolietTestAnalytics(records)],
  ] as const;

  const steps = records.map((record, index): FixtureStep => {
    const pair = { make: record.make, model: record.model };

    const query: RecordedControl = [
      post(JOLIET_SEARCH_URL, JSON.stringify(jolietQuery(pair))),
      jolietTestSearch([record], pair),
    ];

    return {
      controls: index === 0 ? [...context, query] : [...context, query, ...context],
      pages: 1,
      members: [[record.vin, "joliet"]],
    };
  });

  const fixture = archiveFixture("joliet", steps);
  const result = await replay(fixture);

  expect([result.vehicles.length, result.pages, result.documents]).toEqual([2, 2, 17]);
  const [first] = fixture.manifest.checkpoints;

  if (!first) throw new Error("Missing fixture checkpoint.");
  first.snapshotSha256 = hash("different chunk membership");

  await expect(replay(fixture)).rejects.toThrow(/replayed membership/);
});

test("Tri-State verifies a second whole query and the closing native/API count scope", async () => {
  const pair = { make: "JEEP", model: "WRANGLER" };

  const raw = JSON.stringify({
    success: true,
    match_count: 1,
    matches: [uwrenchTestRecord],
    search_criteria: { yard_id: UWRENCH_SCOPE.yardId, year_min: null, year_max: null, ...pair },
  });

  const context = [
    [get(UWRENCH_ORIGIN + "/"), uwrenchTestOwner],
    [get(UWRENCH_INVENTORY_URL), uwrenchTestInventory()],
    [get(UWRENCH_CONFIG_URL), uwrenchTestConfig],
    [get(UWRENCH_ANALYTICS_URL), jolietTestAnalytics([uwrenchTestRecord])],
  ] as const;

  const query = [
    post(UWRENCH_SEARCH_URL, JSON.stringify(vinplusPairQuery(UWRENCH_SCOPE, pair, null))),
    raw,
  ] as const;

  const fixture = archiveFixture("uwrench", [
    { controls: [...context, query], pages: 1, members: [] },
    {
      controls: [...context, query, ...context],
      pages: 1,
      members: [["1J4FA49S94P785631", "uwrench"]],
    },
  ]);

  const result = await replay(fixture);

  expect([result.vehicles.length, result.pages, result.documents]).toEqual([1, 2, 14]);
  expect(result.vehicles[0]).toMatchObject({ model: "WRANGLER", availableDate: "2018-06-26" });
});

test("Pickers assigns every terminal stock and closing query to its own physical site", async () => {
  const steps = Object.values(PICKERS_SITES).flatMap((site, index): FixtureStep[] => {
    const footer = `<footer>${site.yard.address} ${site.yard.city}, ${site.yard.state} ${site.yard.postalCode} ${site.yard.phone} <a href="${site.appUrl}">Alerts</a><a href="/Home/PartPrices">Prices</a></footer>`;
    const owner = `<html><body>Self-Service Auto Parts ${site.activeStatement}${footer}</body></html>`;

    const app =
      "<html><script>var CLOUD_RUN_URL = 'https://inventory-search-api-581547763015.us-central1.run.app'; fetch(CLOUD_RUN_URL + '/api/yard-info/' + yardSlug.replace(/-/g, '_'))</script></html>";

    const stock = "STK01000" + index;
    const vin = "1FAHP3FN0AW1234" + (60 + index);
    const row = `<tr>${["2010", "FORD", "FOCUS", "WHITE", "WHITE", "12", "11/10/2026"].map((field) => "<td>" + field + "</td>").join("")}<td><a href="/${site.photoDirectory}/${stock}.jpg">Image</a></td></tr>`;
    const head = "<tr>" + site.headers.map((field) => "<th>" + field + "</th>").join("") + "</tr>";
    const header = site.code === "pickers-longview" ? "<thead>" + head + "</thead>" : head;
    const menu = `<form id="searchinventory" action="/Home/Inventory" method="post"><select name="VehicleMake"><option value="">Select Make</option><option value="FORD">FORD</option></select><select name="VehicleModel"><option value="">Select Model</option></select><input type="submit" value="SEARCH"></form>`;

    const raw = (rows: string) =>
      "<html><body>" + menu + "<table>" + header + rows + "</table>" + footer + "</body></html>";

    const config = JSON.stringify({
      success: true,
      yard_info: {
        yard_id: PICKERS_OPERATOR_ID,
        resolved_location_id: site.locationId,
        multi_location_enabled: true,
        per_location_mode_enabled: true,
        features: {
          alert_only_mode: false,
          hide_vehicle_search: false,
          demo_freshness_enabled: false,
          demo_synthesize_alert_matches: false,
        },
        locations: [
          {
            location_id: site.locationId,
            location_name: site.vendorName,
            city: site.yard.city,
            state: "TX",
          },
        ],
      },
    });

    const scope = {
      yardId: PICKERS_OPERATOR_ID,
      yardName: site.vendorName,
      sourceSystem: "crush" as const,
      stock: /^STK\d{6}$/,
    };

    const pair = { make: "FORD", model: "FOCUS" };
    const queryBody = JSON.stringify(vinplusPairQuery(scope, pair, site.locationId));

    const response = JSON.stringify({
      success: true,
      match_count: 1,
      matches: [
        {
          stock,
          vin,
          year: 2010,
          yardLocation: site.vendorName,
          sourceSystem: "crush",
        },
      ],
      search_criteria: { yard_id: PICKERS_OPERATOR_ID, year_min: null, year_max: null, ...pair },
    });

    const table = site.origin + "/Home/Inventory";
    const ownerControl = [get(site.origin + "/"), owner] as const;
    const appControl = [get(site.appUrl), app] as const;

    const guards = [
      [get(table), raw("")],
      [get(site.configUrl), config],
    ] as const;

    const make = [post(table, "VehicleMake=FORD&VehicleModel="), raw(row)] as const;
    const search = [post(PICKERS_SEARCH_URL, queryBody), response] as const;

    return [
      { controls: [ownerControl, appControl, ...guards, make], pages: 1, members: [] },
      { controls: [...guards, search], pages: 1, members: [] },
      { controls: [...guards, make], pages: 1, members: [] },
      {
        controls: [...guards, search, search, ownerControl, appControl],
        pages: 2,
        members: [[vin, site.code]],
      },
    ];
  });

  const result = await replay(archiveFixture("pickers", steps));

  expect([result.vehicles.length, result.pages, result.documents]).toEqual([3, 15, 51]);
  expect(result.yards.map(({ code }) => code)).toEqual(
    Object.values(PICKERS_SITES).map(({ code }) => code),
  );
});

const captureSchema = Schema.Struct({
  url: Schema.String,
  method: Schema.Literals(["GET", "POST"]),
  requestBody: Schema.NullOr(Schema.String),
  raw: Schema.String,
  status: Schema.Number,
  phase: Schema.optionalKey(Schema.String),
});

function savedPickers(city: "texarkana" | "longview" | "reno") {
  const filename = city === "texarkana" ? "saved-census" : city + "-census";

  return gunzipSync(
    readFileSync(
      new URL(
        "../../../../../src/server/ingestion/pickers-test-fixtures/" + filename + ".json.gz",
        import.meta.url,
      ),
    ),
    { maxOutputLength: 16 * 1024 * 1024 },
  ).toString("utf8");
}

function pickersTexarkanaCapture() {
  const fixture = Schema.decodeUnknownSync(
    Schema.fromJsonString(
      Schema.Struct({
        owner: Schema.String,
        app: Schema.String,
        inventory: Schema.String,
        config: Schema.String,
        native: Schema.Array(
          Schema.Struct({ make: Schema.String, opening: Schema.String, closing: Schema.String }),
        ),
        queries: Schema.Array(
          Schema.Struct({
            pair: Schema.Struct({ make: Schema.String, model: Schema.String }),
            body: Schema.String,
          }),
        ),
        firstBookend: Schema.String,
        lastBookend: Schema.String,
      }),
    ),
  )(savedPickers("texarkana"));

  const site = PICKERS_SITES["pickers-texarkana"];
  const target = site.origin + "/Home/Inventory";

  const scope = {
    yardId: PICKERS_OPERATOR_ID,
    yardName: site.vendorName,
    sourceSystem: "crush" as const,
    stock: /^STK\d{6}$/,
  };

  const controls: RecordedControl[] = [
    [get(site.origin + "/"), fixture.owner],
    [get(site.appUrl), fixture.app],
    [get(target), fixture.inventory],
    [get(site.configUrl), fixture.config],
  ];

  const records: (typeof captureSchema.Type)[] = controls.map(([control, raw]) => ({
    url: control.target,
    method: control.method,
    requestBody: null,
    raw,
    status: 200,
  }));

  for (const row of fixture.native) {
    const requestBody = new URLSearchParams({ VehicleMake: row.make, VehicleModel: "" }).toString();
    records.push(
      { url: target, method: "POST", requestBody, raw: row.opening, status: 200 },
      {
        url: target,
        method: "POST",
        requestBody,
        raw: row.closing,
        status: 200,
        phase: "native-closing",
      },
    );
  }

  for (const { pair, body } of fixture.queries) {
    records.push({
      url: PICKERS_SEARCH_URL,
      method: "POST",
      requestBody: JSON.stringify(vinplusPairQuery(scope, pair, site.locationId)),
      raw: body,
      status: 200,
    });
  }

  for (const [query, raw] of [
    [fixture.queries[0], fixture.firstBookend],
    [fixture.queries.at(-1), fixture.lastBookend],
  ] as const) {
    if (!query) throw Error("Missing retained Pickers bookend.");

    records.push({
      url: PICKERS_SEARCH_URL,
      method: "POST",
      requestBody: JSON.stringify(vinplusPairQuery(scope, query.pair, site.locationId)),
      raw,
      status: 200,
      phase: "bookends",
    });
  }

  return records;
}

test("Pickers closes the retained native responses at all three physical yards", async () => {
  const steps: ReadCheckpoint[] = [];
  const yardCounts = new Map<string, number>();

  const incumbent = {
    "pickers-texarkana": [
      "2a916fc976939924a1436957c855a09cbfb291d4f8a6da091338bf53b7d61fa8",
      "c47da674e1d94336b65bc676f38e7c618ca16af10278555bd0ea6402bf1355b6",
    ],
    "pickers-longview": [
      "15d6f6e7dd34a183f36612f8d3cf5e49b2be3451ee41e33ca0a7e4a8dd850773",
      "c59c91a07407c5875522a35b1b31f7f1b2695700cb60abae18d416e80857b556",
    ],
    "pickers-reno": [
      "3e62b83ddd0eb79293ad807f58cefa994f3af5b3e3c29c0eedf5c7c1f7918d9c",
      "81a1bca335065910e648bcd9bd456ff47979c188f80ea4d28e3f8b6505399889",
    ],
  } as const;

  for (const [city, site] of [
    ["texarkana", PICKERS_SITES["pickers-texarkana"]],
    ["longview", PICKERS_SITES["pickers-longview"]],
    ["reno", PICKERS_SITES["pickers-reno"]],
  ] as const) {
    const records =
      city === "texarkana"
        ? pickersTexarkanaCapture()
        : Schema.decodeUnknownSync(
            Schema.fromJsonString(
              Schema.Struct({
                captures: Schema.Array(captureSchema),
              }),
            ),
          )(savedPickers(city)).captures;

    const table = site.origin + "/Home/Inventory";
    const menu = records.find((row) => row.url === table && row.method === "GET");

    if (!menu) throw Error("Pickers retained native menu is missing.");
    const opening = parsePickersInventory(menu.raw, site);

    const rows = opening.makes.flatMap((make) => {
      const requestBody = new URLSearchParams({ VehicleMake: make, VehicleModel: "" }).toString();

      const page = records.find(
        (entry) =>
          entry.url === table && entry.requestBody === requestBody && entry.phase === undefined,
      );

      if (!page) throw Error("Pickers retained native make is missing " + make);

      return parsePickersInventory(page.raw, site).rows;
    });

    const lengths = [opening.makes.length, pickersPairs(rows).length, opening.makes.length, 2];
    const phases = [undefined, undefined, "native-closing", "bookends"] as const;

    for (const [index, length] of lengths.entries()) {
      const phase = phases[index];

      for (let offset = 0; offset < length; offset += 32) {
        const pages = Math.min(32, length - offset);
        steps.push({
          pages,
          read: (control) =>
            Effect.gen(function* () {
              const mode = control.method === "POST" ? phase : undefined;
              const body = control.method === "POST" ? control.body : null;

              const saved = records.find(
                (entry) =>
                  entry.url === control.target &&
                  entry.method === control.method &&
                  entry.requestBody === body &&
                  entry.phase === mode,
              );

              if (!saved || saved.status !== 200)
                return yield* new InvalidPublicVinplusCensus({
                  message:
                    "Missing retained Pickers control " + control.target + " " + (phase ?? ""),
                });

              return saved.raw;
            }),
          verify: ({ vehicles, observedVins }) =>
            Effect.sync(() => {
              if (!vehicles.length) return;
              yardCounts.set(site.code, vehicles.length);

              const membership = vehicles
                .map(({ vin, locationCode }) => JSON.stringify([vin, locationCode]))
                .sort();

              expect(hash(JSON.stringify([membership, [...new Set(observedVins)].sort()]))).toBe(
                incumbent[site.code][0],
              );
            }),
        });
      }
    }
  }

  const replayed = await Effect.runPromise(readPickersCensus(steps));

  expect(Object.fromEntries(yardCounts)).toEqual({
    "pickers-texarkana": 540,
    "pickers-longview": 843,
    "pickers-reno": 545,
  });
  expect(replayed.vehicles).toHaveLength(1928);

  for (const site of Object.values(PICKERS_SITES)) {
    const content = replayed.vehicles.filter(({ locationCode }) => locationCode === site.code);

    const ordered = content.map((row) =>
      Object.entries(row).sort(([a], [b]) => a.localeCompare(b)),
    );

    expect(hash(JSON.stringify(ordered))).toBe(incumbent[site.code][1]);
  }
});
