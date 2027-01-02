import { createHash } from "node:crypto";
import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { VerifiedYardOutcomes } from "../engine/brand.ts";
import { createInMemoryPhotoMirror } from "../engine/photo-mirror.ts";
import { documentedOverride, type CensusVehicle, type IngestionDay } from "../engine/public.ts";
import { ChunkRunOutcome } from "../engine/runner.ts";
import { replayRecordedRun, type RecordedPageEntry, type RecordedRun } from "../testing/replay.ts";
import { CHESTERFIELD_SOURCE, chesterfieldPhotoIdentity } from "./chesterfield.ts";

const DAY: IngestionDay = "2026-12-29";
const ORIGIN = "https://chesterfieldauto.com";
const SEARCH_URL = `${ORIGIN}/search-our-inventory-by-location`;

const JPEG_A = new Uint8Array([
  0xff,
  0xd8,
  0xff,
  0xe0,
  0x00,
  0x10,
  0x4a,
  0x46,
  0x49,
  0x46,
  0x01,
  ...new Uint8Array(115),
  0xff,
  0xd9,
]);

const JPEG_B = new Uint8Array([
  0xff,
  0xd8,
  0xff,
  0xe0,
  0x00,
  0x10,
  0x4a,
  0x46,
  0x49,
  0x46,
  0x02,
  ...new Uint8Array(115),
  0xff,
  0xd9,
]);

const HASH_A = createHash("sha256").update(JPEG_A).digest("hex");
const HASH_B = createHash("sha256").update(JPEG_B).digest("hex");

function makeSignedPhotoUrl(blobId: string, filename = "car.jpg"): string {
  const b64u = (payload: {
    readonly _rails: {
      readonly message: string;
      readonly pur: "blob_id" | "variation";
      readonly exp: string | null;
    };
  }) => Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");

  const blob = `${b64u({ _rails: { message: blobId, pur: "blob_id", exp: "2026-12-29T13:00:00.000Z" } })}--${"a".repeat(40)}`;
  const variation = `${b64u({ _rails: { message: "var1", pur: "variation", exp: null } })}--${"b".repeat(40)}`;

  return `https://api.yardsmartapp.com/rails/active_storage/representations/redirect/${blob}/${variation}/${filename}`;
}

const FOOTER_HTML = `
<footer>
  <address>
    <span>Richmond Yard</span> 5111 Old Midlothian Tpke, Richmond, VA 23224
    <a href="https://www.google.com/maps/place/CAP/@37.5,-77.4/data=!3d37.5070309!4d-77.4922793">Map</a>
    <a href="tel:+1-804-233-5481">Call</a>
  </address>
  <address>
    <span>Ft. Lee Yard</span> 4855 Puddledock Rd, Prince George, VA 23875
    <a href="https://www.google.com/maps/place/CAP/@37.2,-77.3/data=!3d37.2468736!4d-77.3669944">Map</a>
    <a href="tel:+1-804-732-9253">Call</a>
  </address>
  <address>
    <span>Southside Yard</span> 12910 Genito Rd, Midlothian, VA 23112
    <a href="https://www.google.com/maps/place/CAP/@37.4,-77.6/data=!3d37.4510689!4d-77.6318571">Map</a>
    <a href="tel:+1-804-744-0716">Call</a>
  </address>
</footer>`;

interface FixtureCar {
  readonly yard: "Richmond" | "Fort Lee" | "Southside";
  readonly make: string;
  readonly model: string;
  readonly year: string;
  readonly color: string;
  readonly body?: string;
  readonly engine?: string;
  readonly position: string;
  readonly arrivalDate: string;
  readonly stock: string;
  readonly vin: string;
  readonly photoUrl?: string | null;
}

function renderForm(opts: {
  readonly makes: readonly (readonly [string, string])[];
  readonly selectedMake: string;
  readonly models: readonly (readonly [string, string])[];
  readonly selectedModel?: string;
  readonly beginVal: string;
  readonly endVal: string;
  readonly token: string;
}): string {
  const makeOpts = opts.makes
    .map(
      ([id, label]) =>
        `<option value="${id}"${id === opts.selectedMake ? " selected" : ""}>${label}</option>`,
    )
    .join("");

  const modelOpts = opts.models
    .map(
      ([id, label]) =>
        `<option value="${id}"${id === opts.selectedModel ? " selected" : ""}>${label}</option>`,
    )
    .join("");

  return `<form id="basic-search-form" method="post">
    <select id="selected-make">${makeOpts}</select>
    <select id="selected-model">${modelOpts}</select>
    <input name="BasicSearch.BeginYear" min="1962" max="2026" value="${opts.beginVal}" />
    <input name="BasicSearch.EndYear" min="1962" max="2026" value="${opts.endVal}" />
    <input name="__RequestVerificationToken" value="${opts.token}" />
  </form>`;
}

function renderTable(cars: readonly FixtureCar[]) {
  const rows = cars
    .map((c) => {
      const target = `#${c.make}${c.vin}`;

      return `<tr>
        <td><button data-target="${target}">Pic</button></td>
        <td>${c.yard}</td>
        <td>${c.make}</td>
        <td>${c.model}</td>
        <td>${c.year}</td>
        <td>${c.color}</td>
        <td>${c.body ?? "Sedan"}</td>
        <td>${c.engine ?? "2.4L"}</td>
        <td>${c.position}</td>
        <td>${c.arrivalDate}</td>
      </tr>`;
    })
    .join("");

  const modals = cars
    .map((c) => {
      const id = `${c.make}${c.vin}`;

      const img =
        c.photoUrl !== undefined && c.photoUrl !== null
          ? `<img class="yard-veh-img" src="${c.photoUrl}" />`
          : "";

      return `<div class="modal" id="${id}"><div><h5 class="modal-title">Images for Stock# ${c.stock}</h5>${img}</div></div>`;
    })
    .join("");

  const table = `<table>
    <thead><tr><th>Pics</th><th>Store</th><th>Make</th><th>Model</th><th>Year</th><th>Color</th><th>Body</th><th>Engine</th><th>Yard Row</th><th>Set</th></tr></thead>
    <tbody>${rows}</tbody>
  </table>`;

  return { table, modals };
}

function renderSearchHtml(opts: {
  readonly makes: readonly (readonly [string, string])[];
  readonly selectedMake: string;
  readonly models: readonly (readonly [string, string])[];
  readonly selectedModel?: string;
  readonly beginVal: string;
  readonly endVal: string;
  readonly token: string;
  readonly cars: readonly FixtureCar[];
  readonly includeFooter?: boolean;
  readonly emptyNotice?: boolean;
  readonly extraHtml?: string;
}): string {
  const { table, modals } = renderTable(opts.cars);

  const notice =
    opts.emptyNotice === true
      ? "<h2>Sorry, there aren't any matches in our current yard vehicle inventory.</h2>"
      : "";

  return `<html><body>
    ${renderForm(opts)}
    ${notice}
    ${table}
    ${modals}
    ${opts.extraHtml ?? ""}
    ${opts.includeFooter === false ? "" : FOOTER_HTML}
  </body></html>`;
}

function renderNewestHtml(
  richmond: readonly FixtureCar[],
  fortLee: readonly FixtureCar[],
  southside: readonly FixtureCar[],
): string {
  const t1 = renderTable(richmond);
  const t2 = renderTable(fortLee);
  const t3 = renderTable(southside);

  return `<html><body>${t1.table}${t2.table}${t3.table}${t1.modals}${t2.modals}${t3.modals}</body></html>`;
}

function testSourceWithLowFloors(maxPagesPerChunk = 120) {
  const base = CHESTERFIELD_SOURCE;
  const staticYards = base.yards.kind === "static" ? base.yards.yards : [];

  return {
    ...base,
    yards: {
      kind: "static" as const,
      yards: staticYards.map((y) => ({ ...y, initialMinimumCount: 1 })),
    },
    site: {
      ...base.site,
      limits: {
        ...base.site.limits,
        spacingMs: documentedOverride(0, "Zero spacing for fast deterministic unit tests."),
        maxPagesPerChunk: documentedOverride(
          maxPagesPerChunk,
          "Controlled chunk size for deterministic chunk-resume unit test.",
        ),
      },
    },
  };
}

const PHOTO_OK_A = makeSignedPhotoUrl("blob-ok-a", "a.jpg");
const PHOTO_OK_B = makeSignedPhotoUrl("blob-ok-b", "b.jpg");
const PHOTO_404 = makeSignedPhotoUrl("blob-expired-404", "expired.jpg");
const PHOTO_OVERSIZED = makeSignedPhotoUrl("blob-oversized", "huge.jpg");

describe("CHESTERFIELD_SOURCE", () => {
  test("validates YardSmart signed ActiveStorage URLs and rejects invalid ones", () => {
    expect(chesterfieldPhotoIdentity(PHOTO_OK_A)).toBe("blob-ok-a");
    expect(chesterfieldPhotoIdentity("https://example.com/photo.jpg")).toBeNull();
    expect(chesterfieldPhotoIdentity(`${PHOTO_OK_A}?extra=1`)).toBeNull();
    expect(CHESTERFIELD_SOURCE.site.limits?.notReadMaxRatio?.value).toBe(0.1);
  });

  test("mirrors photos, handles expired 404 & oversized photoless fallback, keeps latest cross-yard VIN, and enforces exact headers", async () => {
    const makes = [
      ["298", "CHEVROLET"],
      ["299", "DODGE"],
    ] as const;

    const chevyModels = [
      ["5001", "STYLEMASTER"],
      ["5002", "MALIBU"],
    ] as const;

    const dodgeModels = [["6001", "GRAND CARAVAN"]] as const;

    // 1947 donor outside form bounds (1962-2026) proves BeginYear=1886 works!
    const carRichmond1947: FixtureCar = {
      yard: "Richmond",
      make: "CHEVROLET",
      model: "STYLEMASTER",
      year: "1947",
      color: "Black",
      position: "12",
      arrivalDate: "12/10/2026",
      stock: "000000088001",
      vin: "14EKA12345",
      photoUrl: PHOTO_OK_A,
    };

    const carFortLeeExpired: FixtureCar = {
      yard: "Fort Lee",
      make: "CHEVROLET",
      model: "STYLEMASTER",
      year: "2012",
      color: "Silver",
      position: "5",
      arrivalDate: "12/15/2026",
      stock: "000000088002",
      vin: "1G1ZB5ST3CF123456",
      photoUrl: PHOTO_404,
    };

    const carSouthsideOversized: FixtureCar = {
      yard: "Southside",
      make: "CHEVROLET",
      model: "STYLEMASTER",
      year: "2015",
      color: "Red",
      position: "8",
      arrivalDate: "12/20/2026",
      stock: "000000088003",
      vin: "1G11C5SL5FF123457",
      photoUrl: PHOTO_OVERSIZED,
    };

    const carSouthsideExtra1: FixtureCar = {
      yard: "Southside",
      make: "CHEVROLET",
      model: "STYLEMASTER",
      year: "2016",
      color: "Blue",
      position: "9",
      arrivalDate: "12/21/2026",
      stock: "000000088004",
      vin: "1G11C5SL7GF123458",
      photoUrl: null,
    };

    const carSouthsideExtra2: FixtureCar = {
      yard: "Southside",
      make: "CHEVROLET",
      model: "STYLEMASTER",
      year: "2017",
      color: "Gray",
      position: "10",
      arrivalDate: "12/22/2026",
      stock: "000000088005",
      vin: "1G11C5SL9HF123459",
      photoUrl: null,
    };

    // Shared VIN across Fort Lee (earlier arrival) and Richmond (later arrival):
    // Fort Lee appears FIRST in table, but Richmond MUST win because 12/9/2026 > 11/27/2026!
    const sharedFortLee: FixtureCar = {
      yard: "Fort Lee",
      make: "DODGE",
      model: "GRAND CARAVAN",
      year: "2012",
      color: "White",
      position: "20",
      arrivalDate: "11/27/2026",
      stock: "000000087608",
      vin: "2C4RDGCG6CR280515",
      photoUrl: PHOTO_OK_A,
    };

    const sharedRichmond: FixtureCar = {
      yard: "Richmond",
      make: "DODGE",
      model: "GRAND CARAVAN",
      year: "2012",
      color: "White",
      position: "22",
      arrivalDate: "12/9/2026",
      stock: "000000086908",
      vin: "2C4RDGCG6CR280515",
      photoUrl: PHOTO_OK_B,
    };

    // Hold row must be rejected.
    const holdRow: FixtureCar = {
      yard: "Southside",
      make: "DODGE",
      model: "GRAND CARAVAN",
      year: "2014",
      color: "Blue",
      position: "HOLD",
      arrivalDate: "12/22/2026",
      stock: "000000088099",
      vin: "2C4RDGCG7ER280519",
      photoUrl: null,
    };

    // Off-directory pinned unsearchable make AMC on /newest-cars must be exempt, not fail.
    const amcNewest: FixtureCar = {
      yard: "Richmond",
      make: "AMC",
      model: "RAMBLER",
      year: "1963",
      color: "Blue",
      position: "1",
      arrivalDate: "12/1/2026",
      stock: "000000086897",
      vin: "B521234",
      photoUrl: null,
    };

    const seenUserAgents = new Set<string>();
    const postBodies: string[] = [];

    const makeEntry = (
      method: "GET" | "POST",
      url: string,
      bodyText: string,
      requestBody: string | null = null,
    ): RecordedPageEntry => ({
      envelope: {
        version: 1,
        source: "chesterfield",
        day: DAY,
        runId: "cf-unit",
        request: { method, url, requestBody },
        response: {
          status: 200,
          finalUrl: url,
          headers: { "content-type": "text/html; charset=utf-8" },
        },
      },
      bodyText,
    });

    const pages: RecordedPageEntry[] = [
      makeEntry(
        "GET",
        `${SEARCH_URL}?SelectedMake.Id=298`,
        renderSearchHtml({
          makes,
          selectedMake: "298",
          models: chevyModels,
          beginVal: "1962",
          endVal: "2026",
          token: "tok-1",
          cars: [],
          emptyNotice: true,
        }),
      ),
      makeEntry(
        "GET",
        `${ORIGIN}/newest-cars`,
        renderNewestHtml(
          [carRichmond1947, amcNewest],
          [carFortLeeExpired],
          [carSouthsideOversized],
        ),
      ),
      makeEntry(
        "GET",
        `${SEARCH_URL}?SelectedMake.Id=299`,
        renderSearchHtml({
          makes,
          selectedMake: "299",
          models: dodgeModels,
          beginVal: "1962",
          endVal: "2026",
          token: "tok-2",
          cars: [],
          emptyNotice: true,
        }),
      ),
      makeEntry(
        "POST",
        `${SEARCH_URL}?SelectedMake.Id=298`,
        renderSearchHtml({
          makes,
          selectedMake: "298",
          models: chevyModels,
          selectedModel: "5001",
          beginVal: "1886",
          endVal: "2027",
          token: "tok-3",
          cars: [
            carRichmond1947,
            carFortLeeExpired,
            carSouthsideOversized,
            carSouthsideExtra1,
            carSouthsideExtra2,
          ],
        }),
        "SelectedMake=298&BasicSearch.ModelId=5001&BasicSearch.BeginYear=1886&BasicSearch.EndYear=2027&__RequestVerificationToken=tok-2",
      ),
      makeEntry(
        "POST",
        `${SEARCH_URL}?SelectedMake.Id=298`,
        renderSearchHtml({
          makes,
          selectedMake: "298",
          models: chevyModels,
          selectedModel: "5002",
          beginVal: "1886",
          endVal: "2027",
          token: "tok-4",
          cars: [],
          emptyNotice: true,
        }),
        "SelectedMake=298&BasicSearch.ModelId=5002&BasicSearch.BeginYear=1886&BasicSearch.EndYear=2027&__RequestVerificationToken=tok-3",
      ),
      makeEntry(
        "POST",
        `${SEARCH_URL}?SelectedMake.Id=299`,
        renderSearchHtml({
          makes,
          selectedMake: "299",
          models: dodgeModels,
          selectedModel: "6001",
          beginVal: "1886",
          endVal: "2027",
          token: "tok-5",
          cars: [sharedFortLee, sharedRichmond, holdRow],
        }),
        "SelectedMake=299&BasicSearch.ModelId=6001&BasicSearch.BeginYear=1886&BasicSearch.EndYear=2027&__RequestVerificationToken=tok-4",
      ),
    ];

    const photoFetchCalls: string[] = [];

    const mirror = createInMemoryPhotoMirror({
      fetchImpl: async (input, init) => {
        const url = input instanceof URL ? input.href : input;
        const headers = new Headers(init?.headers);
        seenUserAgents.add(headers.get("user-agent") ?? "");
        photoFetchCalls.push(url);

        if (url === PHOTO_OK_A) {
          return new Response(null, {
            status: 302,
            headers: { location: "https://cap-uploads-production.s3.amazonaws.com/a" },
          });
        }

        if (url === "https://cap-uploads-production.s3.amazonaws.com/a") {
          return new Response(JPEG_A, { status: 200, headers: { "content-type": "image/jpeg" } });
        }

        if (url === PHOTO_OK_B) {
          return new Response(null, {
            status: 302,
            headers: { location: "https://cap-uploads-production.s3.amazonaws.com/b" },
          });
        }

        if (url === "https://cap-uploads-production.s3.amazonaws.com/b") {
          return new Response(JPEG_B, { status: 200, headers: { "content-type": "image/jpeg" } });
        }

        if (url === PHOTO_404) {
          return new Response("Not Found", { status: 404 });
        }

        if (url === PHOTO_OVERSIZED) {
          return new Response(null, {
            status: 200,
            headers: { "content-type": "image/jpeg", "content-length": "6500000" },
          });
        }

        return new Response("Unexpected", { status: 500 });
      },
    });

    const recording: RecordedRun = { source: "chesterfield", day: DAY, runId: "cf-unit", pages };
    const lowFloorSource = testSourceWithLowFloors();

    const fixtureSource = {
      ...lowFloorSource,
      site: {
        ...lowFloorSource.site,
        limits: {
          ...lowFloorSource.site.limits,
          notReadMaxRatio: documentedOverride(
            0.3,
            "Allow 1/4 rejected hold-row ratio in tiny synthetic unit fixture.",
          ),
        },
      },
    };

    const result = await Effect.runPromise(
      replayRecordedRun({
        definition: fixtureSource,
        recording,
        photoMirror: mirror,
        wrapFetch: (base) => async (input, init) => {
          const headers = new Headers(init?.headers);
          seenUserAgents.add(headers.get("user-agent") ?? "");

          if ((init?.method ?? "GET").toUpperCase() === "POST" && init?.body !== undefined) {
            postBodies.push(String(init.body));
          }

          return base(input, init);
        },
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(result.finalOutcome)).toBe(true);
    expect([...seenUserAgents]).toEqual(["JunkyardIndex/1.0"]);
    expect(
      postBodies.every((b) => b.includes("BasicSearch.BeginYear=1886&BasicSearch.EndYear=2027")),
    ).toBe(true);

    if (!ChunkRunOutcome.$is("Complete")(result.finalOutcome)) return;

    expect(result.finalOutcome.outcomes).toHaveLength(3);

    for (const o of result.finalOutcome.outcomes) {
      expect(VerifiedYardOutcomes.$is("AcceptedYard")(o)).toBe(true);
    }

    const byVin = new Map<string, CensusVehicle>(
      result.vehicles.map((e) => [e.vehicle.vin, e.vehicle]),
    );

    expect(byVin.size).toBe(6);
    expect(byVin.get("14EKA12345")?.year).toBe(1947);
    expect(byVin.get("14EKA12345")?.imageUrl).toBe(
      `https://junkyardindex.com/api/inventory-photos/m/2026-12/${HASH_A}`,
    );

    // Expired photo 404 keeps the car photoless instead of dropping it.
    expect(byVin.get("1G1ZB5ST3CF123456")?.locationCode).toBe("Fort Lee");
    expect(byVin.get("1G1ZB5ST3CF123456")?.imageUrl).toBeNull();

    // Oversized photo keeps the car photoless without retrying forever.
    expect(byVin.get("1G11C5SL5FF123457")?.locationCode).toBe("Southside");
    expect(byVin.get("1G11C5SL5FF123457")?.imageUrl).toBeNull();
    expect(photoFetchCalls.filter((u) => u === PHOTO_OVERSIZED)).toHaveLength(1);

    // Latest listing of shared VIN 2C4RDGCG6CR280515 wins (Richmond 12/9 > Fort Lee 11/27).
    expect(byVin.get("2C4RDGCG6CR280515")?.locationCode).toBe("Richmond");
    expect(byVin.get("2C4RDGCG6CR280515")?.stockNumber).toBe("000000086908");
    expect(byVin.get("2C4RDGCG6CR280515")?.imageUrl).toBe(
      `https://junkyardindex.com/api/inventory-photos/m/2026-12/${HASH_B}`,
    );

    // Hold row rejected.
    expect(byVin.has("2C4RDGCG7ER280519")).toBe(false);
    expect(result.rejectedDetails.some((r) => r.vin === "2C4RDGCG7ER280519")).toBe(true);

    // Never leaks an api.yardsmartapp.com URL even when photoMirror is omitted.
    const noMirrorRes = await Effect.runPromise(
      replayRecordedRun({ definition: fixtureSource, recording }),
    );

    expect(ChunkRunOutcome.$is("Complete")(noMirrorRes.finalOutcome)).toBe(true);
    expect(
      noMirrorRes.vehicles.some((v) => v.vehicle.imageUrl?.includes("yardsmartapp.com") === true),
    ).toBe(false);
  });

  test("resumes cleanly across cookieless chunks including maxPagesPerChunk: 1 and 429/503 deferral on retry POST", async () => {
    const makes = [["298", "CHEVROLET"]] as const;

    const models = [
      ["5001", "IMPALA"],
      ["5002", "MALIBU"],
    ] as const;

    const car1: FixtureCar = {
      yard: "Richmond",
      make: "CHEVROLET",
      model: "IMPALA",
      year: "2010",
      color: "Black",
      position: "1",
      arrivalDate: "12/10/2026",
      stock: "000000088101",
      vin: "2G1WB5EK5A1123456",
    };

    const car2: FixtureCar = {
      yard: "Fort Lee",
      make: "CHEVROLET",
      model: "MALIBU",
      year: "2011",
      color: "Blue",
      position: "2",
      arrivalDate: "12/11/2026",
      stock: "000000088102",
      vin: "1G1ZB5EU2BF123457",
    };

    const car3: FixtureCar = {
      yard: "Southside",
      make: "CHEVROLET",
      model: "MALIBU",
      year: "2012",
      color: "Red",
      position: "3",
      arrivalDate: "12/12/2026",
      stock: "000000088103",
      vin: "1G1ZB5E01CF123458",
    };

    const runScenario = async (maxPagesPerChunk: number, injectBurstOnRetry: boolean) => {
      let sessionSeq = 0;
      const validTokenByCookie = new Map<string, string>();
      let firstModelPostSeen = 0;
      let retry503Injected = false;
      let retry429Injected = false;

      const result = await Effect.runPromise(
        replayRecordedRun({
          definition: testSourceWithLowFloors(maxPagesPerChunk),
          recording: {
            source: "chesterfield",
            day: DAY,
            runId: `cf-chunk-${maxPagesPerChunk}-${String(injectBurstOnRetry)}`,
            pages: [],
          },
          maxTransientAdvances: 10,
          wrapFetch: () => async (input, init) => {
            const url = input instanceof URL ? input.href : input;
            const method = (init?.method ?? "GET").toUpperCase();
            const headers = new Headers(init?.headers);
            const cookie = headers.get("cookie") ?? "";

            if (method === "GET" && url === `${ORIGIN}/newest-cars`) {
              return new Response(renderNewestHtml([car1], [car2], [car3]), {
                status: 200,
                headers: { "content-type": "text/html; charset=utf-8" },
              });
            }

            if (method === "GET" && url === `${SEARCH_URL}?SelectedMake.Id=298`) {
              sessionSeq += 1;
              const sid = `s${sessionSeq}`;
              const tok = `tok-${sid}`;
              validTokenByCookie.set(sid, tok);

              return new Response(
                renderSearchHtml({
                  makes,
                  selectedMake: "298",
                  models,
                  beginVal: "1962",
                  endVal: "2026",
                  token: tok,
                  cars: [],
                  emptyNotice: true,
                }),
                {
                  status: 200,
                  headers: {
                    "content-type": "text/html; charset=utf-8",
                    "set-cookie": `af=${sid}; Path=/`,
                  },
                },
              );
            }

            if (method === "POST") {
              const body = new URLSearchParams(String(init?.body ?? ""));
              const modelId = body.get("BasicSearch.ModelId") ?? "";
              const submittedTok = body.get("__RequestVerificationToken") ?? "";
              const sid = /af=([^;\s]+)/u.exec(cookie)?.[1] ?? "";
              const expectedTok = validTokenByCookie.get(sid);

              // Strict ASP.NET antiforgery check: cookie must exist AND match submitted token.
              if (sid.length === 0 || expectedTok !== submittedTok) {
                return new Response("Antiforgery mismatch", { status: 400 });
              }

              if (injectBurstOnRetry && modelId === "5001") {
                firstModelPostSeen += 1;

                // Simulate mid-chunk cookie invalidation (400), then 503 + 429 burst on retry POST
                // forcing deferral into brand-new cookieless chunks.
                if (firstModelPostSeen === 1) {
                  return new Response("Expired mid-chunk", { status: 400 });
                }

                if (!retry503Injected) {
                  retry503Injected = true;

                  return new Response("Service Unavailable", { status: 503 });
                }

                if (!retry429Injected) {
                  retry429Injected = true;

                  return new Response("Too Many Requests", {
                    status: 429,
                    headers: { "retry-after": "120" },
                  });
                }
              }

              const nextTok = `tok-${sid}-next-${modelId}`;
              validTokenByCookie.set(sid, nextTok);
              const cars = modelId === "5001" ? [car1] : [car2, car3];

              return new Response(
                renderSearchHtml({
                  makes,
                  selectedMake: "298",
                  models,
                  selectedModel: modelId,
                  beginVal: "1886",
                  endVal: "2027",
                  token: nextTok,
                  cars,
                }),
                { status: 200, headers: { "content-type": "text/html; charset=utf-8" } },
              );
            }

            return new Response("Not Found", { status: 404 });
          },
        }),
      );

      return result;
    };

    // Case 1: maxPagesPerChunk: 1 forces every single page into a brand-new cookieless chunk.
    const onePageRes = await runScenario(1, false);
    expect(ChunkRunOutcome.$is("Complete")(onePageRes.finalOutcome)).toBe(true);
    expect(onePageRes.chunksExecuted).toBeGreaterThanOrEqual(4);
    expect(onePageRes.cursorExceededSoftLimit).toBe(false);
    expect(onePageRes.vehicles).toHaveLength(3);

    // Case 2: mid-chunk 400 followed by 503 + 429 deferral into cookieless chunks recovers cleanly.
    const burstRes = await runScenario(3, true);
    expect(ChunkRunOutcome.$is("Complete")(burstRes.finalOutcome)).toBe(true);
    expect(burstRes.deferCount).toBeGreaterThanOrEqual(1);
    expect(burstRes.cursorExceededSoftLimit).toBe(false);
    expect(burstRes.vehicles).toHaveLength(3);
  });

  test("reuses legacy /api/inventory-photos/<sha256> URLs with 0 downloads and survives 100% photo-host outage", async () => {
    const makes = [["298", "CHEVROLET"]] as const;
    const models = [["5001", "IMPALA"]] as const;

    const car1: FixtureCar = {
      yard: "Richmond",
      make: "CHEVROLET",
      model: "IMPALA",
      year: "2010",
      color: "Black",
      position: "1",
      arrivalDate: "12/10/2026",
      stock: "000000088201",
      vin: "2G1WB5EK5A1123456",
      photoUrl: PHOTO_OK_A,
    };

    const car2: FixtureCar = {
      yard: "Fort Lee",
      make: "CHEVROLET",
      model: "IMPALA",
      year: "2011",
      color: "Blue",
      position: "2",
      arrivalDate: "12/11/2026",
      stock: "000000088202",
      vin: "1G1ZB5EU2BF123457",
      photoUrl: PHOTO_OK_B,
    };

    const car3: FixtureCar = {
      yard: "Southside",
      make: "CHEVROLET",
      model: "IMPALA",
      year: "2012",
      color: "Red",
      position: "3",
      arrivalDate: "12/12/2026",
      stock: "000000088203",
      vin: "1G1ZB5E01CF123458",
      photoUrl: PHOTO_OK_A,
    };

    const legacyUrlA = `https://junkyardindex.com/api/inventory-photos/${HASH_A}`;
    const legacyUrlB = `https://junkyardindex.com/api/inventory-photos/${HASH_B}`;

    const makePrior = (yardCode: string, vin: string, imageUrl: string): CensusVehicle => ({
      source: "chesterfield",
      vin,
      year: 2010,
      make: "Chevrolet",
      model: "IMPALA",
      color: "Black",
      stockNumber: "000000088201",
      imageUrl,
      availableDate: "2026-12-10T00:00:00.000Z",
      locationCode: yardCode,
      locationName: `Chesterfield Auto Parts ${yardCode}`,
      locationCity: yardCode,
      state: "Virginia",
      stateAbbr: "VA",
      lat: 37.5,
      lng: -77.4,
      section: null,
      row: "1",
      space: null,
      detailsUrl: SEARCH_URL,
      partsUrl: null,
      pricesUrl: null,
      engine: null,
      trim: null,
      transmission: null,
    });

    const pages: RecordedPageEntry[] = [
      {
        envelope: {
          version: 1,
          source: "chesterfield",
          day: DAY,
          runId: "cf-legacy-reuse",
          request: { method: "GET", url: `${SEARCH_URL}?SelectedMake.Id=298`, requestBody: null },
          response: {
            status: 200,
            finalUrl: `${SEARCH_URL}?SelectedMake.Id=298`,
            headers: { "content-type": "text/html" },
          },
        },
        bodyText: renderSearchHtml({
          makes,
          selectedMake: "298",
          models,
          beginVal: "1962",
          endVal: "2026",
          token: "tok-1",
          cars: [],
          emptyNotice: true,
        }),
      },
      {
        envelope: {
          version: 1,
          source: "chesterfield",
          day: DAY,
          runId: "cf-legacy-reuse",
          request: { method: "GET", url: `${ORIGIN}/newest-cars`, requestBody: null },
          response: {
            status: 200,
            finalUrl: `${ORIGIN}/newest-cars`,
            headers: { "content-type": "text/html" },
          },
        },
        bodyText: renderNewestHtml([car1], [car2], [car3]),
      },
      {
        envelope: {
          version: 1,
          source: "chesterfield",
          day: DAY,
          runId: "cf-legacy-reuse",
          request: {
            method: "POST",
            url: `${SEARCH_URL}?SelectedMake.Id=298`,
            requestBody:
              "SelectedMake=298&BasicSearch.ModelId=5001&BasicSearch.BeginYear=1886&BasicSearch.EndYear=2027&__RequestVerificationToken=tok-1",
          },
          response: {
            status: 200,
            finalUrl: `${SEARCH_URL}?SelectedMake.Id=298`,
            headers: { "content-type": "text/html" },
          },
        },
        bodyText: renderSearchHtml({
          makes,
          selectedMake: "298",
          models,
          selectedModel: "5001",
          beginVal: "1886",
          endVal: "2027",
          token: "tok-2",
          cars: [car1, car2, car3],
        }),
      },
    ];

    const outageMirror = createInMemoryPhotoMirror({
      fetchImpl: async () => new Response("Photo Host 500 Outage", { status: 500 }),
    });

    const result = await Effect.runPromise(
      replayRecordedRun({
        definition: testSourceWithLowFloors(),
        recording: { source: "chesterfield", day: DAY, runId: "cf-legacy-reuse", pages },
        photoMirror: outageMirror,
        priorState: {
          priorCountsByYard: new Map([
            ["Richmond", 1],
            ["Fort Lee", 1],
            ["Southside", 1],
          ]),
          priorVehiclesByYard: new Map([
            ["Richmond", [makePrior("Richmond", car1.vin, legacyUrlA)]],
            ["Fort Lee", [makePrior("Fort Lee", car2.vin, legacyUrlB)]],
            ["Southside", [makePrior("Southside", car3.vin, legacyUrlA)]],
          ]),
        },
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(result.finalOutcome)).toBe(true);
    expect(outageMirror.downloadCount()).toBe(0);

    const byVin = new Map(result.vehicles.map((e) => [e.vehicle.vin, e.vehicle]));

    expect(byVin.get(car1.vin)?.imageUrl).toBe(legacyUrlA);
    expect(byVin.get(car2.vin)?.imageUrl).toBe(legacyUrlB);
    expect(byVin.get(car3.vin)?.imageUrl).toBe(legacyUrlA);
  });

  test("fails closed when newest-car control is missing or pagination appears", async () => {
    const makes = [["298", "CHEVROLET"]] as const;
    const models = [["5001", "IMPALA"]] as const;

    const car1: FixtureCar = {
      yard: "Richmond",
      make: "CHEVROLET",
      model: "IMPALA",
      year: "2010",
      color: "Black",
      position: "1",
      arrivalDate: "12/10/2026",
      stock: "000000088101",
      vin: "2G1WB5EK5A1123456",
    };

    const car2: FixtureCar = {
      yard: "Fort Lee",
      make: "CHEVROLET",
      model: "IMPALA",
      year: "2011",
      color: "Blue",
      position: "2",
      arrivalDate: "12/11/2026",
      stock: "000000088102",
      vin: "1G1ZB5EU2BF123457",
    };

    const missingControlCar: FixtureCar = {
      yard: "Southside",
      make: "CHEVROLET",
      model: "IMPALA",
      year: "2012",
      color: "Red",
      position: "3",
      arrivalDate: "12/12/2026",
      stock: "000000088103",
      vin: "1G1ZB5E01CF123458",
    };

    const makePages = (extraHtml = ""): RecordedPageEntry[] => [
      {
        envelope: {
          version: 1,
          source: "chesterfield",
          day: DAY,
          runId: "cf-fail",
          request: { method: "GET", url: `${SEARCH_URL}?SelectedMake.Id=298`, requestBody: null },
          response: {
            status: 200,
            finalUrl: `${SEARCH_URL}?SelectedMake.Id=298`,
            headers: { "content-type": "text/html" },
          },
        },
        bodyText: renderSearchHtml({
          makes,
          selectedMake: "298",
          models,
          beginVal: "1962",
          endVal: "2026",
          token: "tok-1",
          cars: [],
          emptyNotice: true,
        }),
      },
      {
        envelope: {
          version: 1,
          source: "chesterfield",
          day: DAY,
          runId: "cf-fail",
          request: { method: "GET", url: `${ORIGIN}/newest-cars`, requestBody: null },
          response: {
            status: 200,
            finalUrl: `${ORIGIN}/newest-cars`,
            headers: { "content-type": "text/html" },
          },
        },
        bodyText: renderNewestHtml([car1], [car2], [missingControlCar]),
      },
      {
        envelope: {
          version: 1,
          source: "chesterfield",
          day: DAY,
          runId: "cf-fail",
          request: {
            method: "POST",
            url: `${SEARCH_URL}?SelectedMake.Id=298`,
            requestBody:
              "SelectedMake=298&BasicSearch.ModelId=5001&BasicSearch.BeginYear=1886&BasicSearch.EndYear=2027&__RequestVerificationToken=tok-1",
          },
          response: {
            status: 200,
            finalUrl: `${SEARCH_URL}?SelectedMake.Id=298`,
            headers: { "content-type": "text/html" },
          },
        },
        bodyText: renderSearchHtml({
          makes,
          selectedMake: "298",
          models,
          selectedModel: "5001",
          beginVal: "1886",
          endVal: "2027",
          token: "tok-2",
          cars: [car1, car2], // missingControlCar omitted
          extraHtml,
        }),
      },
    ];

    const missingControlRes = await Effect.runPromise(
      replayRecordedRun({
        definition: testSourceWithLowFloors(),
        recording: { source: "chesterfield", day: DAY, runId: "cf-fail", pages: makePages() },
      }),
    );

    expect(ChunkRunOutcome.$is("Failed")(missingControlRes.finalOutcome)).toBe(true);

    const paginationRes = await Effect.runPromise(
      replayRecordedRun({
        definition: testSourceWithLowFloors(),
        recording: {
          source: "chesterfield",
          day: DAY,
          runId: "cf-fail-page",
          pages: makePages('<div class="pagination"><a rel="next" href="?p=2">Next</a></div>'),
        },
      }),
    );

    expect(ChunkRunOutcome.$is("Failed")(paginationRes.finalOutcome)).toBe(true);
  });
});
