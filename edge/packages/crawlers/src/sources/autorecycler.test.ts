import { describe, expect, test } from "bun:test";
import { createDecipheriv, pbkdf2Sync } from "node:crypto";
import { Effect, Schema } from "effect";
import { VerifiedYardOutcomes } from "../engine/brand.ts";
import { EngineProgress, type EngineCursorEnvelope } from "../engine/progress.ts";
import {
  AUTORECYCLER_BUBBLE_APP_NAME,
  encryptBubbleObfuscatedBody,
  type CensusVehicle,
  type TransportKind,
} from "../engine/public.ts";
import { ChunkRunOutcome, runEngineChunk } from "../engine/runner.ts";
import { createHttpTransportAdapter, type TransportAdapter } from "../engine/transport.ts";
import {
  ARIO_API_ORIGIN,
  ARIO_HOURLY_REQUEST_BUDGET,
  ARIO_MAX_CONSECUTIVE_RATE_LIMITS,
  ARIO_PUBLISHABLE_KEY,
  ARIO_RATE_LIMIT_FALLBACK_MS,
  ARIO_ROLLING_WINDOW_MS,
  baughmansPhotoCandidate,
  parseAutorecyclerNameText,
} from "../platforms/autorecycler-protocol.ts";
import {
  ARIO_CUSTOMER_YARDS,
  ARIO_ORIGIN,
  AUTORECYCLER_BUBBLE_ORIGIN,
  AUTORECYCLER_LOOKUP_PREFIX,
  BAUGHMANS_SLUG,
  DIRECT_PROVIDER_ORGANIZATIONS,
  arioLocationCode,
  selectAutorecyclerFeed,
} from "../platforms/autorecycler-yards.ts";
import { createInMemoryPartStore, replayRecordedRun, type RecordedRun } from "../testing/replay.ts";
import { AUTORECYCLER_SOURCE } from "./autorecycler.ts";

const VALID_VINS = [
  "1HGCM82633A004352",
  "1FAFP404X1F192837",
  "2T1BURHE0JC031415",
  "3VW2B7AJ5HM201122",
  "5YJSA1E26HF184930",
  "1G1ZB5ST0LF100001",
  "1G1ZB5ST2LF100002",
  "1G1ZB5ST4LF100003",
  "1G1ZB5ST6LF100004",
  "1G1ZB5ST8LF100005",
  "1G1ZB5STXLF100006",
  "1G1ZB5ST1LF100007",
] as const;

const BubbleEnvelopeSchema = Schema.Struct({
  x: Schema.String,
  y: Schema.String,
  z: Schema.String,
});

const BubbleDecryptedBodySchema = Schema.Struct({
  appname: Schema.String,
  app_version: Schema.String,
  ids: Schema.optionalKey(Schema.Array(Schema.String)),
  searches: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        type: Schema.String,
        constraints: Schema.Array(
          Schema.Struct({
            key: Schema.String,
            value: Schema.Json,
            constraint_type: Schema.String,
          }),
        ),
      }),
    ),
  ),
});

const ArioSearchReqSchema = Schema.Struct({
  yard_list: Schema.Array(Schema.String),
  item_rank_offset: Schema.Int,
});

const decodeBubbleEnvelope = Schema.decodeUnknownSync(Schema.fromJsonString(BubbleEnvelopeSchema));

const decodeBubblePayload = Schema.decodeUnknownSync(
  Schema.fromJsonString(BubbleDecryptedBodySchema),
);

const decodeArioSearchReq = Schema.decodeUnknownSync(Schema.fromJsonString(ArioSearchReqSchema));

function makeCheckDigitVin(seed: number): string {
  const weights = [8, 7, 6, 5, 4, 3, 2, 10, 0, 9, 8, 7, 6, 5, 4, 3, 2] as const;
  const letters = "ABCDEFGHJKLMNPRSTUVWXYZ";
  const values = "12345678123457923456789";
  const prefix8 = "1G1ZB5ST";
  const suffix8 = `LF${String(100000 + seed).slice(-6)}`;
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

function decryptAesCbcPkcs7(
  keyMaterial: string,
  ivMaterial: string,
  ciphertextB64: string,
  appname: string,
): string {
  const derivedKey = pbkdf2Sync(keyMaterial, appname, 7, 32, "md5");
  const derivedIv = pbkdf2Sync(ivMaterial, appname, 7, 16, "md5");
  const decipher = createDecipheriv("aes-256-cbc", derivedKey, derivedIv);

  return Buffer.concat([
    decipher.update(Buffer.from(ciphertextB64, "base64")),
    decipher.final(),
  ]).toString("utf8");
}

function decryptBubbleBody(rawBody: string) {
  const env = decodeBubbleEnvelope(rawBody);

  const tsVer = decryptAesCbcPkcs7(
    AUTORECYCLER_BUBBLE_APP_NAME,
    "po9",
    env.y,
    AUTORECYCLER_BUBBLE_APP_NAME,
  );

  const curTs = tsVer.split("_")[0] ?? "";

  const iv = decryptAesCbcPkcs7(
    AUTORECYCLER_BUBBLE_APP_NAME,
    "fl1",
    env.x,
    AUTORECYCLER_BUBBLE_APP_NAME,
  );

  return decodeBubblePayload(
    decryptAesCbcPkcs7(
      AUTORECYCLER_BUBBLE_APP_NAME + curTs,
      iv,
      env.z,
      AUTORECYCLER_BUBBLE_APP_NAME,
    ),
  );
}

const AS_OF = Date.parse("2026-12-29T06:00:00.000Z");
const DAY = "2026-12-29" as const;

const JDM_ID = "1727808874603x499378618447920300";
const JDM_LOOKUP = `${AUTORECYCLER_LOOKUP_PREFIX}${JDM_ID}`;
const DIRECT_CHILD_ID = "1761169599999x111111111111111111";
const DIRECT_CHILD_LOOKUP = `${AUTORECYCLER_LOOKUP_PREFIX}${DIRECT_CHILD_ID}`;
const PULLAPART_PARENT = "1761169592468x394558876247902400";
const FALLBACK_WEB_ORG_ID = "1790000000001x100000000000000001";
const FALLBACK_WEB_LOOKUP = `${AUTORECYCLER_LOOKUP_PREFIX}${FALLBACK_WEB_ORG_ID}`;
const FALLBACK_INIT_ORG_ID = "1790000000002x100000000000000002";
const FALLBACK_INIT_LOOKUP = `${AUTORECYCLER_LOOKUP_PREFIX}${FALLBACK_INIT_ORG_ID}`;

function requireCustomerYard(slug: string) {
  const found = ARIO_CUSTOMER_YARDS.find((y) => y.slug === slug);

  if (found === undefined) throw new Error(`Missing test customer yard ${slug}`);

  return found;
}

function buildArioDirectoryRows() {
  return ARIO_CUSTOMER_YARDS.map((y, idx) => {
    const baseData = {
      latitude: y.locationOverride?.lat ?? 34.0 + idx * 0.01,
      longitude: y.locationOverride?.lng ?? -84.0 - idx * 0.01,
    };

    const data =
      y.nativeFeed !== undefined
        ? { ...baseData, source: y.nativeFeed.source, crush_client_id: y.nativeFeed.clientId }
        : baseData;

    return {
      id: y.id,
      slug: y.slug,
      display_name: `Yard ${y.slug}`,
      organization_id: y.organizationId,
      address: y.locationOverride?.address ?? `${100 + idx} Salvage Rd`,
      city: y.city,
      state: y.state,
      website_url: `${ARIO_ORIGIN}/yard/${y.slug}`,
      phone: null,
      data,
    };
  });
}

interface ArioFakeItemInput {
  readonly id: string;
  readonly slug: string;
  readonly itemRank: number;
  readonly total: number;
  readonly vin: string;
  readonly year?: number;
  readonly make?: string;
  readonly model?: string;
  readonly color?: string | null;
  readonly stock?: string | null;
  readonly row?: string | null;
  readonly imageUrl?: string | null;
  readonly datePlaced?: string | null;
  readonly arioDateRemoved?: string | null;
}

function makeArioItem(input: ArioFakeItemInput) {
  const cfg = requireCustomerYard(input.slug);

  return {
    id: input.id,
    yard: input.slug,
    yard_id: cfg.id,
    item_rank: input.itemRank,
    total_yard_inventory: input.total,
    vin: input.vin,
    year: input.year ?? 2018,
    make: input.make ?? "Honda",
    model: input.model ?? "Civic",
    ario_make: input.make ?? "Honda",
    ario_model: input.model ?? "Civic",
    color: input.color ?? "Blue",
    stock: input.stock ?? "STK100001",
    row: input.row ?? "12",
    image_url: input.imageUrl ?? null,
    date_placed: input.datePlaced ?? "2026-12-27",
    ario_date_placed: input.datePlaced ?? "2026-12-27",
    ario_date_removed: input.arioDateRemoved ?? null,
  };
}

function jsonResponse(data: Schema.Json, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function arioDirectoryResponse(): Response {
  return new Response(JSON.stringify(buildArioDirectoryRows()), {
    status: 200,
    headers: {
      "content-type": "application/json",
      "content-range": "0-262/*",
    },
  });
}

function emptyRecording(): RecordedRun {
  return { source: "autorecycler", day: DAY, runId: "test-run", pages: [] };
}

describe("AUTORECYCLER_SOURCE", () => {
  test("encryptBubbleObfuscatedBody round-trips cleanly with AES-256-CBC + PBKDF2-MD5", () => {
    const payload = { appname: AUTORECYCLER_BUBBLE_APP_NAME, app_version: "live", ids: ["1x2"] };

    const encrypted = encryptBubbleObfuscatedBody(payload, AUTORECYCLER_BUBBLE_APP_NAME, {
      timestampMs: 1798517157000,
      randomIv: 0.424242,
    });

    const decoded = decryptBubbleBody(JSON.stringify(encrypted));
    expect(decoded).toEqual(payload);
  });

  test("selectAutorecyclerFeed applies 60-day freshness window and Ario wins ties", () => {
    const freshArio = AS_OF - 5 * 86_400_000;
    const olderLegacy = AS_OF - 10 * 86_400_000;
    const newerLegacy = AS_OF - 2 * 86_400_000;
    const staleDate = AS_OF - 61 * 86_400_000;
    const futureDate = AS_OF + 86_400_000;

    expect(selectAutorecyclerFeed(freshArio, freshArio, AS_OF)).toBe("ario");
    expect(selectAutorecyclerFeed(freshArio, olderLegacy, AS_OF)).toBe("ario");
    expect(selectAutorecyclerFeed(freshArio, newerLegacy, AS_OF)).toBe("legacy");
    expect(selectAutorecyclerFeed(staleDate, staleDate, AS_OF)).toBe("stale");
    expect(selectAutorecyclerFeed(futureDate, staleDate, AS_OF)).toBe("stale");
    expect(selectAutorecyclerFeed(freshArio, futureDate, AS_OF)).toBe("ario");
  });

  test("parseAutorecyclerNameText parses multi-word makes and Baughmans photo candidate enforces capital .JPG", () => {
    expect(parseAutorecyclerNameText("2015 Land Rover Range Rover", 2015)).toEqual({
      year: 2015,
      make: "Land Rover",
      model: "Range Rover",
    });
    expect(parseAutorecyclerNameText("2008 Mercedes-Benz C300", null)).toEqual({
      year: 2008,
      make: "Mercedes-Benz",
      model: "C300",
    });
    expect(baughmansPhotoCandidate("STK042829")).toBe(
      "https://baughmansupullit.com/inventory-photos/STK042829.JPG",
    );
    expect(baughmansPhotoCandidate("../bad")).toBeNull();
  });

  test("merges Ario + Bubble feeds, excludes direct-provider mirrors, resolves Baughmans photos, and handles org geo fallbacks", async () => {
    const arioItemsBySlug = new Map<string, ReturnType<typeof makeArioItem>[]>();

    arioItemsBySlug.set("a-a-auto-recycling", [
      makeArioItem({
        id: "aa-1",
        slug: "a-a-auto-recycling",
        itemRank: 1,
        total: 2,
        vin: VALID_VINS[0],
        imageUrl: "null, //cdn.example.com/a1.jpg",
        datePlaced: "2026-12-28",
      }),
      makeArioItem({
        id: "aa-2",
        slug: "a-a-auto-recycling",
        itemRank: 2,
        total: 2,
        vin: VALID_VINS[1],
        arioDateRemoved: "2026-12-28",
      }),
    ]);

    arioItemsBySlug.set(BAUGHMANS_SLUG, [
      makeArioItem({
        id: "b-old",
        slug: BAUGHMANS_SLUG,
        itemRank: 1,
        total: 4,
        vin: makeCheckDigitVin(1),
        stock: "STK040001",
        imageUrl: null,
        datePlaced: "2026-12-10",
      }),
      makeArioItem({
        id: "b-recent-hit",
        slug: BAUGHMANS_SLUG,
        itemRank: 2,
        total: 4,
        vin: makeCheckDigitVin(2),
        stock: "STK040002",
        imageUrl: null,
        datePlaced: "2026-12-28",
      }),
      makeArioItem({
        id: "b-recent-miss",
        slug: BAUGHMANS_SLUG,
        itemRank: 3,
        total: 4,
        vin: makeCheckDigitVin(3),
        stock: "STK040003",
        imageUrl: null,
        datePlaced: "2026-12-28",
      }),
      makeArioItem({
        id: "b-feed",
        slug: BAUGHMANS_SLUG,
        itemRank: 4,
        total: 4,
        vin: makeCheckDigitVin(4),
        stock: "STK040004",
        imageUrl: "https://cdn.baughmans.test/existing.jpg",
        datePlaced: "2026-12-28",
      }),
    ]);

    arioItemsBySlug.set("santa-maria-recycling-center", [
      makeArioItem({
        id: "sm-1",
        slug: "santa-maria-recycling-center",
        itemRank: 1,
        total: 1,
        vin: VALID_VINS[2],
        datePlaced: "2026-08-01",
      }),
    ]);

    const headCheckedUrls: string[] = [];

    const bubbleFreshHits = [
      {
        _id: "1798500000004x100",
        _source: {
          vin_text: VALID_VINS[3],
          name_text: "2016 Ford Focus",
          organization_custom_organization: JDM_LOOKUP,
          inventory_id_text: "1798500000004x100",
          added_date_date: AS_OF - 2 * 86_400_000,
        },
      },
      {
        _id: "1798500000003x100",
        _source: {
          vin_text: VALID_VINS[4],
          name_text: "2017 Toyota Camry",
          organization_custom_organization: DIRECT_CHILD_LOOKUP,
          inventory_id_text: "1798500000003x100",
          added_date_date: AS_OF - 86_400_000,
        },
      },
      {
        _id: "1798500000002x100",
        _source: {
          vin_text: VALID_VINS[5],
          name_text: "2014 Honda Accord",
          organization_custom_organization: FALLBACK_WEB_LOOKUP,
          inventory_id_text: "1798500000002x100",
          added_date_date: AS_OF - 86_400_000,
        },
      },
      {
        _id: "1798500000001x100",
        _source: {
          vin_text: VALID_VINS[6],
          name_text: "2013 Nissan Altima",
          organization_custom_organization: FALLBACK_INIT_LOOKUP,
          inventory_id_text: "1798500000001x100",
          added_date_date: AS_OF - 86_400_000,
        },
      },
    ];

    const bubbleGlobalHits = [
      {
        _id: "1798500000005x100",
        _source: {
          vin_text: "",
          name_text: "2010 Honda Fit",
          organization_custom_organization: JDM_LOOKUP,
          inventory_id_text: "1798500000005x100",
          added_date_date: AS_OF - 2 * 86_400_000,
        },
      },
      {
        _id: "1798500000004x100",
        _source: {
          vin_text: VALID_VINS[3],
          name_text: "2016 Ford Focus",
          organization_custom_organization: JDM_LOOKUP,
          inventory_id_text: "1798500000004x100",
          exterior_color_text: "wht",
          engine_size_text: "2.0 L",
          stock_number_text: "JDM-1",
          row_text: "A4",
          preview_image_image: "//s3.amazonaws.com/jdm/car1.jpg",
          added_date_date: AS_OF - 2 * 86_400_000,
        },
      },
      {
        _id: "1798500000003x100",
        _source: {
          vin_text: VALID_VINS[4],
          name_text: "2017 Toyota Camry",
          organization_custom_organization: DIRECT_CHILD_LOOKUP,
          inventory_id_text: "1798500000003x100",
          added_date_date: AS_OF - 86_400_000,
        },
      },
      {
        _id: "1798500000002x100",
        _source: {
          vin_text: VALID_VINS[5],
          name_text: "2014 Honda Accord",
          organization_custom_organization: FALLBACK_WEB_LOOKUP,
          inventory_id_text: "1798500000002x100",
          added_date_date: AS_OF - 86_400_000,
        },
      },
      {
        _id: "1798500000001x100",
        _source: {
          vin_text: VALID_VINS[6],
          name_text: "2013 Nissan Altima",
          organization_custom_organization: FALLBACK_INIT_LOOKUP,
          inventory_id_text: "1798500000001x100",
          added_date_date: AS_OF - 86_400_000,
        },
      },
    ];

    const result = await Effect.runPromise(
      replayRecordedRun({
        definition: AUTORECYCLER_SOURCE,
        recording: emptyRecording(),
        baseTimeMs: AS_OF,
        wrapFetch: () => async (input, init) => {
          const url = input instanceof URL ? input.href : String(input);
          const method = (init?.method ?? "GET").toUpperCase();

          if (
            method === "HEAD" &&
            url.startsWith("https://baughmansupullit.com/inventory-photos/")
          ) {
            headCheckedUrls.push(url);

            if (url.endsWith("/STK040002.JPG")) {
              return new Response("", { status: 200, headers: { "content-type": "image/jpeg" } });
            }

            return new Response("", { status: 404 });
          }

          if (url === ARIO_ORIGIN || url === `${ARIO_ORIGIN}/`) {
            return new Response('<html><script src="/assets/index-TEST123.js"></script></html>', {
              status: 200,
              headers: { "content-type": "text/html" },
            });
          }

          if (url === `${ARIO_ORIGIN}/assets/index-TEST123.js`) {
            return new Response(`const k = "${ARIO_PUBLISHABLE_KEY}";`, {
              status: 200,
              headers: { "content-type": "application/javascript" },
            });
          }

          if (url.startsWith(`${ARIO_API_ORIGIN}/rest/v1/yards`)) {
            return arioDirectoryResponse();
          }

          if (url === `${ARIO_API_ORIGIN}/functions/v1/search-inventory`) {
            const req = decodeArioSearchReq(String(init?.body ?? "{}"));
            const items: ReturnType<typeof makeArioItem>[] = [];

            const meta = req.yard_list.map((slug) => {
              const all = arioItemsBySlug.get(slug) ?? [];
              const slice = all.slice(req.item_rank_offset, req.item_rank_offset + 100);
              items.push(...slice);

              return {
                yard: slug,
                returned: slice.length,
                total_matching: all.length,
                truncated: false,
                next_offset: req.item_rank_offset + 100,
              };
            });

            return jsonResponse({ items, total: items.length, yards_meta: meta });
          }

          if (url === `${AUTORECYCLER_BUBBLE_ORIGIN}/elasticsearch/msearch`) {
            const payload = decryptBubbleBody(String(init?.body ?? "{}"));
            const search = payload.searches?.[0];
            const constraints = search?.constraints ?? [];

            if (search?.type === "custom.website") {
              const firstVal = constraints[0]?.value;
              const isWebFallback = Array.isArray(firstVal) && firstVal[0] === FALLBACK_WEB_LOOKUP;

              if (isWebFallback) {
                return jsonResponse({
                  responses: [
                    {
                      hits: {
                        hits: [
                          {
                            _source: {
                              _type: "custom.website",
                              organization_custom_organization: FALLBACK_WEB_LOOKUP,
                              name_text: "Website Fallback Yard",
                              address_geographic_address: {
                                lat: 35.1,
                                lng: -80.8,
                                address: "100 Web Way, Charlotte, NC",
                                components: {
                                  city: "Charlotte",
                                  state: "North Carolina",
                                  "state code": "NC",
                                },
                              },
                            },
                          },
                        ],
                      },
                    },
                  ],
                });
              }

              return jsonResponse({ responses: [{ hits: { hits: [] } }] });
            }

            const hasAdded = constraints.some((c) => c.key === "added_date_date");
            const before = constraints.find((c) => c.key === "_id")?.value;
            const sourceHits = hasAdded ? bubbleFreshHits : bubbleGlobalHits;
            const hits = before === undefined ? sourceHits : [];

            return jsonResponse({ responses: [{ hits: { hits } }] });
          }

          if (url === `${AUTORECYCLER_BUBBLE_ORIGIN}/elasticsearch/mget`) {
            const payload = decryptBubbleBody(String(init?.body ?? "{}"));
            const ids = payload.ids ?? [];

            if (ids.includes("1727809291611x509283267330441500")) {
              return jsonResponse({
                docs: [
                  {
                    _id: "1727809291611x509283267330441500",
                    _type: "custom.website",
                    found: true,
                    _source: { Slug: "jdm-automotive-recycling" },
                  },
                ],
              });
            }

            return jsonResponse({
              docs: ids.map((id) => {
                if (id === JDM_ID) {
                  return {
                    _id: id,
                    _type: "custom.organization",
                    found: true,
                    _source: {
                      _id: id,
                      _type: "custom.organization",
                      name_text: "JDM AUTOMOTIVE & RECYCLING",
                      website_custom_website: `${AUTORECYCLER_LOOKUP_PREFIX}1727809291611x509283267330441500`,
                      address1_geographic_address: {
                        lat: 34.8013318,
                        lng: -77.2165843,
                        address: "1731 Belgrade-Swansboro Rd, Maysville, NC 28555, USA",
                        components: {
                          city: "Maysville",
                          state: "North Carolina",
                          "state code": "NC",
                        },
                      },
                    },
                  };
                }

                if (id === DIRECT_CHILD_ID) {
                  return {
                    _id: id,
                    _type: "custom.organization",
                    found: true,
                    _source: {
                      _id: id,
                      _type: "custom.organization",
                      parent_organization_custom_organization: `${AUTORECYCLER_LOOKUP_PREFIX}${PULLAPART_PARENT}`,
                    },
                  };
                }

                return {
                  _id: id,
                  _type: "custom.organization",
                  found: true,
                  _source: { _id: id, _type: "custom.organization", name_text: "Fallback Org" },
                };
              }),
            });
          }

          if (url.startsWith(`${AUTORECYCLER_BUBBLE_ORIGIN}/api/1.1/init/data`)) {
            return jsonResponse([
              {
                type: "custom.organization",
                data: {
                  _id: FALLBACK_INIT_ORG_ID,
                  _type: "custom.organization",
                  name_text: "InitData Fallback Yard",
                  address1_geographic_address: {
                    lat: 36.1,
                    lng: -86.7,
                    address: "200 Init Rd, Nashville, TN",
                    components: { city: "Nashville", state: "Tennessee", "state code": "TN" },
                  },
                },
              },
            ]);
          }

          throw new Error(`Unexpected test fetch ${method} ${url}`);
        },
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(result.finalOutcome)).toBe(true);
    expect(result.cursorExceededSoftLimit).toBe(false);

    if (!ChunkRunOutcome.$is("Complete")(result.finalOutcome)) return;

    const acceptedYards = result.finalOutcome.outcomes.filter((o) =>
      VerifiedYardOutcomes.$is("AcceptedYard")(o),
    );

    expect(acceptedYards.map((y) => y.yard.code).sort()).toEqual(
      [
        arioLocationCode(requireCustomerYard("a-a-auto-recycling")),
        arioLocationCode(requireCustomerYard(BAUGHMANS_SLUG)),
        JDM_LOOKUP,
        FALLBACK_WEB_LOOKUP,
        FALLBACK_INIT_LOOKUP,
      ].sort(),
    );

    const vehicles = result.vehicles.map((e) => e.vehicle);
    expect(vehicles).toHaveLength(8);

    expect(headCheckedUrls.sort()).toEqual([
      "https://baughmansupullit.com/inventory-photos/STK040002.JPG",
      "https://baughmansupullit.com/inventory-photos/STK040003.JPG",
    ]);

    const byStock = new Map(vehicles.map((v) => [v.stockNumber, v]));

    expect(byStock.get("STK040001")?.imageUrl).toBe(
      "https://baughmansupullit.com/inventory-photos/STK040001.JPG",
    );
    expect(byStock.get("STK040002")?.imageUrl).toBe(
      "https://baughmansupullit.com/inventory-photos/STK040002.JPG",
    );
    expect(byStock.get("STK040003")?.imageUrl).toBeNull();
    expect(byStock.get("STK040004")?.imageUrl).toBe("https://cdn.baughmans.test/existing.jpg");

    const jdmCar = byStock.get("JDM-1");
    expect(jdmCar?.color).toBe("White");
    expect(jdmCar?.engine).toBe("2.0L");
    expect(jdmCar?.imageUrl).toBe("https://s3.amazonaws.com/jdm/car1.jpg");
    expect(jdmCar?.detailsUrl).toBe("https://ario.autorecycler.io/yard/jdm-automotive-recycling");

    const aaCar = vehicles.find((v) => v.vin === VALID_VINS[0]);
    expect(aaCar?.imageUrl).toBe("https://cdn.example.com/a1.jpg");
    expect(aaCar?.detailsUrl).toBe(
      "https://ario.autorecycler.io/yard/a-a-auto-recycling?inventory=aa-1",
    );

    expect(vehicles.some((v) => v.vin === VALID_VINS[4])).toBe(false);
  });

  test("falls back to ARIO_PUBLISHABLE_KEY when Vercel challenges ario.autorecycler.io", async () => {
    const result = await Effect.runPromise(
      replayRecordedRun({
        definition: AUTORECYCLER_SOURCE,
        recording: emptyRecording(),
        baseTimeMs: AS_OF,
        wrapFetch: () => async (input, init) => {
          const url = input instanceof URL ? input.href : String(input);

          if (url === ARIO_ORIGIN || url === `${ARIO_ORIGIN}/`) {
            return new Response("Vercel challenge", {
              status: 429,
              headers: { "x-vercel-mitigated": "challenge", "retry-after": "5" },
            });
          }

          if (url.startsWith(`${ARIO_API_ORIGIN}/rest/v1/yards`)) {
            const headers = new Headers(init?.headers);
            expect(headers.get("apikey")).toBe(ARIO_PUBLISHABLE_KEY);

            return arioDirectoryResponse();
          }

          if (url === `${ARIO_API_ORIGIN}/functions/v1/search-inventory`) {
            const req = decodeArioSearchReq(String(init?.body ?? "{}"));

            const item = makeArioItem({
              id: "aa-1",
              slug: "a-a-auto-recycling",
              itemRank: 1,
              total: 1,
              vin: VALID_VINS[0],
            });

            return jsonResponse({
              items: [item],
              total: 1,
              yards_meta: req.yard_list.map((slug) => ({
                yard: slug,
                returned: slug === "a-a-auto-recycling" ? 1 : 0,
                total_matching: slug === "a-a-auto-recycling" ? 1 : 0,
                truncated: false,
                next_offset: 100,
              })),
            });
          }

          if (url === `${AUTORECYCLER_BUBBLE_ORIGIN}/elasticsearch/msearch`) {
            return jsonResponse({ responses: [{ hits: { hits: [] } }] });
          }

          throw new Error(`Unexpected fetch ${url}`);
        },
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(result.finalOutcome)).toBe(true);
    expect(result.vehicles).toHaveLength(1);
    expect(result.vehicles[0]?.vehicle.vin).toBe(VALID_VINS[0]);
  });

  test("defers cleanly when Ario hits the 48 req/rolling-hour cap and resumes after window clears", async () => {
    const bigSlug = "a-a-auto-recycling";
    const totalItems = 4_550;

    const result = await Effect.runPromise(
      replayRecordedRun({
        definition: AUTORECYCLER_SOURCE,
        recording: emptyRecording(),
        baseTimeMs: AS_OF,
        maxChunks: 20,
        wrapFetch: () => async (input, init) => {
          const url = input instanceof URL ? input.href : String(input);

          if (url === ARIO_ORIGIN || url === `${ARIO_ORIGIN}/`) {
            return new Response('<html><script src="/assets/index-CAP.js"></script></html>', {
              status: 200,
              headers: { "content-type": "text/html" },
            });
          }

          if (url === `${ARIO_ORIGIN}/assets/index-CAP.js`) {
            return new Response(`"${ARIO_PUBLISHABLE_KEY}"`, {
              status: 200,
              headers: { "content-type": "application/javascript" },
            });
          }

          if (url.startsWith(`${ARIO_API_ORIGIN}/rest/v1/yards`)) {
            return arioDirectoryResponse();
          }

          if (url === `${ARIO_API_ORIGIN}/functions/v1/search-inventory`) {
            const req = decodeArioSearchReq(String(init?.body ?? "{}"));
            const count = Math.min(100, Math.max(0, totalItems - req.item_rank_offset));

            const items = Array.from({ length: count }, (_, i) =>
              makeArioItem({
                id: `big-${req.item_rank_offset + i + 1}`,
                slug: bigSlug,
                itemRank: req.item_rank_offset + i + 1,
                total: totalItems,
                vin: makeCheckDigitVin(req.item_rank_offset + i + 1),
              }),
            );

            return jsonResponse({
              items,
              total: totalItems,
              yards_meta: req.yard_list.map((slug) => ({
                yard: slug,
                returned: slug === bigSlug ? items.length : 0,
                total_matching: slug === bigSlug ? totalItems : 0,
                truncated: false,
                next_offset: req.item_rank_offset + 100,
              })),
            });
          }

          if (url === `${AUTORECYCLER_BUBBLE_ORIGIN}/elasticsearch/msearch`) {
            return jsonResponse({ responses: [{ hits: { hits: [] } }] });
          }

          throw new Error(`Unexpected fetch ${url}`);
        },
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(result.finalOutcome)).toBe(true);
    expect(result.deferCount).toBe(1);
    expect(result.vehicles).toHaveLength(totalItems);
    expect(result.cursorExceededSoftLimit).toBe(false);
    expect(ARIO_HOURLY_REQUEST_BUDGET).toBe(48);
  });

  test("isolates 1 mid-crawl changed Ario yard as KeptYard while other yards publish, and fails closed when >10% (4) yards change", async () => {
    const runWithChangedSlugs = async (changedSlugs: readonly string[]) =>
      Effect.runPromise(
        replayRecordedRun({
          definition: AUTORECYCLER_SOURCE,
          recording: emptyRecording(),
          baseTimeMs: AS_OF,
          wrapFetch: () => async (input, init) => {
            const url = input instanceof URL ? input.href : String(input);

            if (url === ARIO_ORIGIN || url === `${ARIO_ORIGIN}/`) {
              return new Response('<html><script src="/assets/index-Q.js"></script></html>', {
                status: 200,
                headers: { "content-type": "text/html" },
              });
            }

            if (url === `${ARIO_ORIGIN}/assets/index-Q.js`) {
              return new Response(`"${ARIO_PUBLISHABLE_KEY}"`, {
                status: 200,
                headers: { "content-type": "application/javascript" },
              });
            }

            if (url.startsWith(`${ARIO_API_ORIGIN}/rest/v1/yards`)) {
              return arioDirectoryResponse();
            }

            if (url === `${ARIO_API_ORIGIN}/functions/v1/search-inventory`) {
              const req = decodeArioSearchReq(String(init?.body ?? "{}"));
              const items: ReturnType<typeof makeArioItem>[] = [];
              const activeSet = new Set(["a-a-auto-recycling", ...changedSlugs]);

              const meta = req.yard_list.map((slug, sIdx) => {
                if (!activeSet.has(slug)) {
                  return {
                    yard: slug,
                    returned: 0,
                    total_matching: 0,
                    truncated: false,
                    next_offset: 100,
                  };
                }

                const total =
                  changedSlugs.includes(slug) && req.item_rank_offset === 100 ? 105 : 101;

                const count = req.item_rank_offset === 0 ? 100 : 1;

                for (let i = 0; i < count; i += 1) {
                  items.push(
                    makeArioItem({
                      id: `${slug}-${req.item_rank_offset + i + 1}`,
                      slug,
                      itemRank: req.item_rank_offset + i + 1,
                      total,
                      vin: makeCheckDigitVin((sIdx + 1) * 1000 + req.item_rank_offset + i + 1),
                    }),
                  );
                }

                return {
                  yard: slug,
                  returned: count,
                  total_matching: total,
                  truncated: false,
                  next_offset: req.item_rank_offset + 100,
                };
              });

              return jsonResponse({ items, total: items.length, yards_meta: meta });
            }

            if (url === `${AUTORECYCLER_BUBBLE_ORIGIN}/elasticsearch/msearch`) {
              return jsonResponse({ responses: [{ hits: { hits: [] } }] });
            }

            throw new Error(`Unexpected fetch ${url}`);
          },
        }),
      );

    const oneChanged = await runWithChangedSlugs(["auto-parts-u-pull-nc"]);
    expect(ChunkRunOutcome.$is("Complete")(oneChanged.finalOutcome)).toBe(true);

    if (ChunkRunOutcome.$is("Complete")(oneChanged.finalOutcome)) {
      const kept = oneChanged.finalOutcome.outcomes.filter((o) =>
        VerifiedYardOutcomes.$is("KeptYard")(o),
      );

      const accepted = oneChanged.finalOutcome.outcomes.filter((o) =>
        VerifiedYardOutcomes.$is("AcceptedYard")(o),
      );

      expect(kept).toHaveLength(1);
      expect(kept[0]?.code).toBe(arioLocationCode(requireCustomerYard("auto-parts-u-pull-nc")));
      expect(accepted).toHaveLength(1);
      expect(accepted[0]?.yard.code).toBe(
        arioLocationCode(requireCustomerYard("a-a-auto-recycling")),
      );
    }

    const fourChanged = await runWithChangedSlugs([
      "auto-parts-u-pull-nc",
      "auto-parts-u-pull-shelby-nc",
      "ez-pull-n-pay-atlanta",
      "ez-pull-n-pay-birmingham",
    ]);

    expect(ChunkRunOutcome.$is("Failed")(fourChanged.finalOutcome)).toBe(true);
  });

  test("fails closed on non-decreasing Bubble _id pagination and excludes retired direct providers", async () => {
    expect(DIRECT_PROVIDER_ORGANIZATIONS.has(PULLAPART_PARENT)).toBe(true);

    const res = await Effect.runPromise(
      replayRecordedRun({
        definition: AUTORECYCLER_SOURCE,
        recording: emptyRecording(),
        baseTimeMs: AS_OF,
        wrapFetch: () => async (input) => {
          const url = input instanceof URL ? input.href : String(input);

          if (url === `${AUTORECYCLER_BUBBLE_ORIGIN}/elasticsearch/msearch`) {
            return jsonResponse({
              responses: [
                {
                  hits: {
                    hits: [
                      { _id: "1798500000001x100", _source: {} },
                      { _id: "1798500000002x100", _source: {} },
                    ],
                  },
                },
              ],
            });
          }

          throw new Error(`Unexpected fetch ${url}`);
        },
      }),
    );

    expect(ChunkRunOutcome.$is("Failed")(res.finalOutcome)).toBe(true);
  });

  test("emits confirmed-empty AcceptedYard when a previously active Ario yard goes stale without leaking departed prior cars", async () => {
    const staleCfg = requireCustomerYard("santa-maria-recycling-center");
    const staleCode = arioLocationCode(staleCfg);
    const freshCfg = requireCustomerYard("a-a-auto-recycling");
    const freshCode = arioLocationCode(freshCfg);

    const priorVehicle: CensusVehicle = {
      source: "autorecycler",
      vin: VALID_VINS[8],
      year: 2015,
      make: "Ford",
      model: "Escape",
      color: null,
      stockNumber: null,
      imageUrl: null,
      availableDate: "2026-08-01T00:00:00.000Z",
      locationCode: staleCode,
      locationName: "Yard santa-maria-recycling-center",
      locationCity: "Santa Maria",
      state: "California",
      stateAbbr: "CA",
      lat: 34.95,
      lng: -120.43,
      section: null,
      row: null,
      space: null,
      detailsUrl: null,
      partsUrl: null,
      pricesUrl: null,
      engine: null,
      trim: null,
      transmission: null,
    };

    const res = await Effect.runPromise(
      replayRecordedRun({
        definition: AUTORECYCLER_SOURCE,
        recording: emptyRecording(),
        baseTimeMs: AS_OF,
        priorState: {
          priorCountsByYard: new Map([[staleCode, 1]]),
          priorVehiclesByYard: new Map([[staleCode, [priorVehicle]]]),
        },
        wrapFetch: () => async (input, init) => {
          const url = input instanceof URL ? input.href : String(input);

          if (url === ARIO_ORIGIN || url === `${ARIO_ORIGIN}/`) {
            return new Response('<html><script src="/assets/index-ST.js"></script></html>', {
              status: 200,
              headers: { "content-type": "text/html" },
            });
          }

          if (url === `${ARIO_ORIGIN}/assets/index-ST.js`) {
            return new Response(`"${ARIO_PUBLISHABLE_KEY}"`, {
              status: 200,
              headers: { "content-type": "application/javascript" },
            });
          }

          if (url.startsWith(`${ARIO_API_ORIGIN}/rest/v1/yards`)) {
            return arioDirectoryResponse();
          }

          if (url === `${ARIO_API_ORIGIN}/functions/v1/search-inventory`) {
            const req = decodeArioSearchReq(String(init?.body ?? "{}"));

            return jsonResponse({
              items: [
                makeArioItem({
                  id: "aa-1",
                  slug: freshCfg.slug,
                  itemRank: 1,
                  total: 1,
                  vin: VALID_VINS[0],
                  datePlaced: "2026-12-28",
                }),
                makeArioItem({
                  id: "sm-old",
                  slug: staleCfg.slug,
                  itemRank: 1,
                  total: 1,
                  vin: VALID_VINS[8],
                  datePlaced: "2026-08-01",
                }),
              ],
              total: 2,
              yards_meta: req.yard_list.map((slug) => ({
                yard: slug,
                returned: slug === freshCfg.slug || slug === staleCfg.slug ? 1 : 0,
                total_matching: slug === freshCfg.slug || slug === staleCfg.slug ? 1 : 0,
                truncated: false,
                next_offset: 100,
              })),
            });
          }

          if (url === `${AUTORECYCLER_BUBBLE_ORIGIN}/elasticsearch/msearch`) {
            return jsonResponse({ responses: [{ hits: { hits: [] } }] });
          }

          throw new Error(`Unexpected fetch ${url}`);
        },
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(res.finalOutcome)).toBe(true);

    if (ChunkRunOutcome.$is("Complete")(res.finalOutcome)) {
      const byCode = new Map<
        string,
        { readonly kind: "accepted" | "kept"; readonly count: number }
      >();

      for (const o of res.finalOutcome.outcomes) {
        VerifiedYardOutcomes.$match(o, {
          AcceptedYard: (a) =>
            byCode.set(a.yard.code, { kind: "accepted", count: a.observedCount }),
          KeptYard: (k) => byCode.set(k.code, { kind: "kept", count: k.observedCount ?? 0 }),
        });
      }

      expect(byCode.get(freshCode)).toEqual({ kind: "accepted", count: 1 });
      expect(byCode.get(staleCode)).toEqual({ kind: "accepted", count: 0 });
      expect(res.vehicles.map((v) => v.vehicle.vin)).toEqual([VALID_VINS[0]]);
    }
  });

  test("quarantines a single Ario yard below minimumInventory while healthy yards publish", async () => {
    const coloradoCfg = requireCustomerYard("colorado-auto-and-parts-englewood-co");
    const coloradoCode = arioLocationCode(coloradoCfg);
    const aaCfg = requireCustomerYard("a-a-auto-recycling");
    const aaCode = arioLocationCode(aaCfg);

    const res = await Effect.runPromise(
      replayRecordedRun({
        definition: AUTORECYCLER_SOURCE,
        recording: emptyRecording(),
        baseTimeMs: AS_OF,
        wrapFetch: () => async (input, init) => {
          const url = input instanceof URL ? input.href : String(input);

          if (url === ARIO_ORIGIN || url === `${ARIO_ORIGIN}/`) {
            return new Response('<html><script src="/assets/index-MIN.js"></script></html>', {
              status: 200,
              headers: { "content-type": "text/html" },
            });
          }

          if (url === `${ARIO_ORIGIN}/assets/index-MIN.js`) {
            return new Response(`"${ARIO_PUBLISHABLE_KEY}"`, {
              status: 200,
              headers: { "content-type": "application/javascript" },
            });
          }

          if (url.startsWith(`${ARIO_API_ORIGIN}/rest/v1/yards`)) {
            return arioDirectoryResponse();
          }

          if (url === `${ARIO_API_ORIGIN}/functions/v1/search-inventory`) {
            const req = decodeArioSearchReq(String(init?.body ?? "{}"));

            return jsonResponse({
              items: [
                makeArioItem({
                  id: "aa-ok",
                  slug: aaCfg.slug,
                  itemRank: 1,
                  total: 1,
                  vin: VALID_VINS[0],
                  datePlaced: "2026-12-28",
                }),
                makeArioItem({
                  id: "co-1",
                  slug: coloradoCfg.slug,
                  itemRank: 1,
                  total: 1,
                  vin: makeCheckDigitVin(55),
                  datePlaced: "2026-12-28",
                }),
              ],
              total: 2,
              yards_meta: req.yard_list.map((slug) => ({
                yard: slug,
                returned: slug === aaCfg.slug || slug === coloradoCfg.slug ? 1 : 0,
                total_matching: slug === aaCfg.slug || slug === coloradoCfg.slug ? 1 : 0,
                truncated: false,
                next_offset: 100,
              })),
            });
          }

          if (url === `${AUTORECYCLER_BUBBLE_ORIGIN}/elasticsearch/msearch`) {
            return jsonResponse({ responses: [{ hits: { hits: [] } }] });
          }

          throw new Error(`Unexpected fetch ${url}`);
        },
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(res.finalOutcome)).toBe(true);

    if (ChunkRunOutcome.$is("Complete")(res.finalOutcome)) {
      const accepted = res.finalOutcome.outcomes.filter((o) =>
        VerifiedYardOutcomes.$is("AcceptedYard")(o),
      );

      const kept = res.finalOutcome.outcomes.filter((o) => VerifiedYardOutcomes.$is("KeptYard")(o));

      expect(accepted.map((a) => a.yard.code)).toEqual([aaCode]);
      expect(kept.map((k) => k.code)).toEqual([coloradoCode]);
      expect(res.vehicles.map((v) => v.vehicle.vin)).toEqual([VALID_VINS[0]]);
    }
  });

  test("fails closed when an emitting Bubble yard has no parseable added_date_date", async () => {
    const res = await Effect.runPromise(
      replayRecordedRun({
        definition: AUTORECYCLER_SOURCE,
        recording: emptyRecording(),
        baseTimeMs: AS_OF,
        wrapFetch: () => async (input, init) => {
          const url = input instanceof URL ? input.href : String(input);

          if (url === ARIO_ORIGIN || url === `${ARIO_ORIGIN}/`) {
            return new Response('<html><script src="/assets/index-UND.js"></script></html>', {
              status: 200,
              headers: { "content-type": "text/html" },
            });
          }

          if (url === `${ARIO_ORIGIN}/assets/index-UND.js`) {
            return new Response(`"${ARIO_PUBLISHABLE_KEY}"`, {
              status: 200,
              headers: { "content-type": "application/javascript" },
            });
          }

          if (url.startsWith(`${ARIO_API_ORIGIN}/rest/v1/yards`)) {
            return arioDirectoryResponse();
          }

          if (url === `${ARIO_API_ORIGIN}/functions/v1/search-inventory`) {
            const req = decodeArioSearchReq(String(init?.body ?? "{}"));

            return jsonResponse({
              items: [],
              total: 0,
              yards_meta: req.yard_list.map((slug) => ({
                yard: slug,
                returned: 0,
                total_matching: 0,
                truncated: false,
                next_offset: 100,
              })),
            });
          }

          if (url === `${AUTORECYCLER_BUBBLE_ORIGIN}/elasticsearch/mget`) {
            return jsonResponse({
              docs: [
                {
                  _id: JDM_ID,
                  _type: "custom.organization",
                  found: true,
                  _source: {
                    _id: JDM_ID,
                    _type: "custom.organization",
                    name_text: "JDM AUTOMOTIVE & RECYCLING",
                    address1_geographic_address: {
                      lat: 34.8013318,
                      lng: -77.2165843,
                      address: "1731 Belgrade-Swansboro Rd, Maysville, NC 28555, USA",
                      components: {
                        city: "Maysville",
                        state: "North Carolina",
                        "state code": "NC",
                      },
                    },
                  },
                },
              ],
            });
          }

          if (url === `${AUTORECYCLER_BUBBLE_ORIGIN}/elasticsearch/msearch`) {
            const payload = decryptBubbleBody(String(init?.body ?? "{}"));
            const search = payload.searches?.[0];
            const constraints = search?.constraints ?? [];
            const hasAdded = constraints.some((c) => c.key === "added_date_date");
            const before = constraints.find((c) => c.key === "_id")?.value;

            if (before !== undefined) {
              return jsonResponse({ responses: [{ hits: { hits: [] } }] });
            }

            return jsonResponse({
              responses: [
                {
                  hits: {
                    hits: [
                      {
                        _id: "1798500000004x100",
                        _source: {
                          vin_text: VALID_VINS[3],
                          name_text: "2016 Ford Focus",
                          organization_custom_organization: JDM_LOOKUP,
                          inventory_id_text: "1798500000004x100",
                          added_date_date: hasAdded ? AS_OF - 86_400_000 : null,
                        },
                      },
                    ],
                  },
                },
              ],
            });
          }

          throw new Error(`Unexpected fetch ${url}`);
        },
      }),
    );

    expect(ChunkRunOutcome.$is("Failed")(res.finalOutcome)).toBe(true);
  });

  test("lets Bubble win when its newest fresh addition is strictly newer than Ario", async () => {
    const aaCfg = requireCustomerYard("a-a-auto-recycling");
    const aaLegacyId = aaCfg.legacyId ?? "";
    const aaLookup = `${AUTORECYCLER_LOOKUP_PREFIX}${aaLegacyId}`;

    const res = await Effect.runPromise(
      replayRecordedRun({
        definition: AUTORECYCLER_SOURCE,
        recording: emptyRecording(),
        baseTimeMs: AS_OF,
        wrapFetch: () => async (input, init) => {
          const url = input instanceof URL ? input.href : String(input);

          if (url === ARIO_ORIGIN || url === `${ARIO_ORIGIN}/`) {
            return new Response('<html><script src="/assets/index-TIE.js"></script></html>', {
              status: 200,
              headers: { "content-type": "text/html" },
            });
          }

          if (url === `${ARIO_ORIGIN}/assets/index-TIE.js`) {
            return new Response(`"${ARIO_PUBLISHABLE_KEY}"`, {
              status: 200,
              headers: { "content-type": "application/javascript" },
            });
          }

          if (url.startsWith(`${ARIO_API_ORIGIN}/rest/v1/yards`)) {
            return arioDirectoryResponse();
          }

          if (url === `${ARIO_API_ORIGIN}/functions/v1/search-inventory`) {
            const req = decodeArioSearchReq(String(init?.body ?? "{}"));

            return jsonResponse({
              items: [
                makeArioItem({
                  id: "aa-older-ario",
                  slug: aaCfg.slug,
                  itemRank: 1,
                  total: 1,
                  vin: VALID_VINS[0],
                  datePlaced: "2026-12-20",
                }),
              ],
              total: 1,
              yards_meta: req.yard_list.map((slug) => ({
                yard: slug,
                returned: slug === aaCfg.slug ? 1 : 0,
                total_matching: slug === aaCfg.slug ? 1 : 0,
                truncated: false,
                next_offset: 100,
              })),
            });
          }

          if (url === `${AUTORECYCLER_BUBBLE_ORIGIN}/elasticsearch/mget`) {
            return jsonResponse({
              docs: [
                {
                  _id: aaLegacyId,
                  _type: "custom.organization",
                  found: true,
                  _source: {
                    _id: aaLegacyId,
                    _type: "custom.organization",
                    name_text: "A&A AUTO RECYCLING",
                    address1_geographic_address: {
                      lat: 27.49,
                      lng: -82.57,
                      address: "100 Bradenton Rd, Bradenton, FL",
                      components: { city: "Bradenton", state: "Florida", "state code": "FL" },
                    },
                  },
                },
              ],
            });
          }

          if (url === `${AUTORECYCLER_BUBBLE_ORIGIN}/elasticsearch/msearch`) {
            const payload = decryptBubbleBody(String(init?.body ?? "{}"));
            const search = payload.searches?.[0];
            const constraints = search?.constraints ?? [];
            const before = constraints.find((c) => c.key === "_id")?.value;

            if (before !== undefined) {
              return jsonResponse({ responses: [{ hits: { hits: [] } }] });
            }

            return jsonResponse({
              responses: [
                {
                  hits: {
                    hits: [
                      {
                        _id: "1798500000009x100",
                        _source: {
                          vin_text: VALID_VINS[9],
                          name_text: "2019 Toyota Corolla",
                          organization_custom_organization: aaLookup,
                          inventory_id_text: "1798500000009x100",
                          added_date_date: AS_OF - 86_400_000,
                        },
                      },
                    ],
                  },
                },
              ],
            });
          }

          throw new Error(`Unexpected fetch ${url}`);
        },
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(res.finalOutcome)).toBe(true);
    expect(res.vehicles.map((v) => v.vehicle.vin)).toEqual([VALID_VINS[9]]);
    expect(res.vehicles[0]?.vehicle.locationCode).toBe(aaLookup);
  });

  test("holds only the quarantined Ario yard when total_matching changes during unsorted backfill", async () => {
    const healthySlug = "a-a-auto-recycling";
    const changedSlug = "auto-parts-u-pull-nc";
    const healthyCode = arioLocationCode(requireCustomerYard(healthySlug));
    const changedCode = arioLocationCode(requireCustomerYard(changedSlug));

    const res = await Effect.runPromise(
      replayRecordedRun({
        definition: AUTORECYCLER_SOURCE,
        recording: emptyRecording(),
        baseTimeMs: AS_OF,
        wrapFetch: () => async (input, init) => {
          const url = input instanceof URL ? input.href : String(input);

          if (url === ARIO_ORIGIN || url === `${ARIO_ORIGIN}/`) {
            return new Response('<html><script src="/assets/index-BF.js"></script></html>', {
              status: 200,
              headers: { "content-type": "text/html" },
            });
          }

          if (url === `${ARIO_ORIGIN}/assets/index-BF.js`) {
            return new Response(`"${ARIO_PUBLISHABLE_KEY}"`, {
              status: 200,
              headers: { "content-type": "application/javascript" },
            });
          }

          if (url.startsWith(`${ARIO_API_ORIGIN}/rest/v1/yards`)) {
            return arioDirectoryResponse();
          }

          if (url === `${ARIO_API_ORIGIN}/functions/v1/search-inventory`) {
            const req = decodeArioSearchReq(String(init?.body ?? "{}"));
            const items: ReturnType<typeof makeArioItem>[] = [];
            const isBackfill = req.yard_list.length === 1 && req.yard_list[0] === changedSlug;

            const meta = req.yard_list.map((slug) => {
              if (slug === healthySlug) {
                const count = Math.min(100, Math.max(0, 205 - req.item_rank_offset));

                for (let i = 0; i < count; i += 1) {
                  items.push(
                    makeArioItem({
                      id: `ok-${req.item_rank_offset + i + 1}`,
                      slug,
                      itemRank: req.item_rank_offset + i + 1,
                      total: 205,
                      vin: makeCheckDigitVin(10_000 + req.item_rank_offset + i + 1),
                      datePlaced: "2026-12-28",
                    }),
                  );
                }

                return {
                  yard: slug,
                  returned: count,
                  total_matching: 205,
                  truncated: false,
                  next_offset: req.item_rank_offset + 100,
                };
              }

              if (slug === changedSlug) {
                // Unsorted yard: offset 0 looks stale, offset 100 turns fresh and queues backfill:0,
                // then backfill:0 reports a changed total_matching (200 -> 205).
                const total = isBackfill ? 205 : 200;
                const count = req.item_rank_offset < 200 ? 100 : 0;
                const datePlaced = req.item_rank_offset === 0 ? "2026-08-01" : "2026-12-28";

                for (let i = 0; i < count; i += 1) {
                  items.push(
                    makeArioItem({
                      id: `chg-${req.item_rank_offset + i + 1}`,
                      slug,
                      itemRank: req.item_rank_offset + i + 1,
                      total,
                      vin: makeCheckDigitVin(20_000 + req.item_rank_offset + i + 1),
                      datePlaced,
                    }),
                  );
                }

                return {
                  yard: slug,
                  returned: count,
                  total_matching: total,
                  truncated: false,
                  next_offset: req.item_rank_offset + 100,
                };
              }

              return {
                yard: slug,
                returned: 0,
                total_matching: 0,
                truncated: false,
                next_offset: req.item_rank_offset + 100,
              };
            });

            return jsonResponse({ items, total: items.length, yards_meta: meta });
          }

          if (url === `${AUTORECYCLER_BUBBLE_ORIGIN}/elasticsearch/msearch`) {
            return jsonResponse({ responses: [{ hits: { hits: [] } }] });
          }

          throw new Error(`Unexpected fetch ${url}`);
        },
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(res.finalOutcome)).toBe(true);

    if (!ChunkRunOutcome.$is("Complete")(res.finalOutcome)) return;

    const accepted = res.finalOutcome.outcomes.filter((o) =>
      VerifiedYardOutcomes.$is("AcceptedYard")(o),
    );

    const kept = res.finalOutcome.outcomes.filter((o) => VerifiedYardOutcomes.$is("KeptYard")(o));

    expect(accepted.map((a) => a.yard.code)).toEqual([healthyCode]);
    expect(kept.map((k) => k.code)).toEqual([changedCode]);
    expect(res.vehicles.every((v) => v.vehicle.locationCode === healthyCode)).toBe(true);
    expect(res.vehicles).toHaveLength(205);
  });

  test("resolves website geo fallback and website mget without skipping Bubble global crawl", async () => {
    const jdmWebId = "1727809291611x509283267330441500";
    const fallbackWebId = "1790000000001x509283267330441599";
    let globalBubbleQueries = 0;

    const res = await Effect.runPromise(
      replayRecordedRun({
        definition: AUTORECYCLER_SOURCE,
        recording: emptyRecording(),
        baseTimeMs: AS_OF,
        wrapFetch: () => async (input, init) => {
          const url = input instanceof URL ? input.href : String(input);

          if (url === ARIO_ORIGIN || url === `${ARIO_ORIGIN}/`) {
            return new Response('<html><script src="/assets/index-WM.js"></script></html>', {
              status: 200,
              headers: { "content-type": "text/html" },
            });
          }

          if (url === `${ARIO_ORIGIN}/assets/index-WM.js`) {
            return new Response(`"${ARIO_PUBLISHABLE_KEY}"`, {
              status: 200,
              headers: { "content-type": "application/javascript" },
            });
          }

          if (url.startsWith(`${ARIO_API_ORIGIN}/rest/v1/yards`)) {
            return arioDirectoryResponse();
          }

          if (url === `${ARIO_API_ORIGIN}/functions/v1/search-inventory`) {
            const req = decodeArioSearchReq(String(init?.body ?? "{}"));

            return jsonResponse({
              items: [],
              total: 0,
              yards_meta: req.yard_list.map((slug) => ({
                yard: slug,
                returned: 0,
                total_matching: 0,
                truncated: false,
                next_offset: 100,
              })),
            });
          }

          if (url === `${AUTORECYCLER_BUBBLE_ORIGIN}/elasticsearch/mget`) {
            const payload = decryptBubbleBody(String(init?.body ?? "{}"));
            const ids = payload.ids ?? [];

            if (ids.includes(jdmWebId) || ids.includes(fallbackWebId)) {
              return jsonResponse({
                docs: ids.map((id) => ({
                  _id: id,
                  _type: "custom.website",
                  found: true,
                  _source: {
                    Slug: id === jdmWebId ? "jdm-automotive-recycling" : "fallback-web-yard",
                  },
                })),
              });
            }

            return jsonResponse({
              docs: ids.map((id) => {
                if (id === JDM_ID) {
                  return {
                    _id: id,
                    _type: "custom.organization",
                    found: true,
                    _source: {
                      _id: id,
                      _type: "custom.organization",
                      name_text: "JDM AUTOMOTIVE & RECYCLING",
                      website_custom_website: `${AUTORECYCLER_LOOKUP_PREFIX}${jdmWebId}`,
                      address1_geographic_address: {
                        lat: 34.8013318,
                        lng: -77.2165843,
                        address: "1731 Belgrade-Swansboro Rd, Maysville, NC 28555, USA",
                        components: {
                          city: "Maysville",
                          state: "North Carolina",
                          "state code": "NC",
                        },
                      },
                    },
                  };
                }

                return {
                  _id: id,
                  _type: "custom.organization",
                  found: true,
                  _source: {
                    _id: id,
                    _type: "custom.organization",
                    name_text: "Fallback Web Yard",
                    website_custom_website: `${AUTORECYCLER_LOOKUP_PREFIX}${fallbackWebId}`,
                  },
                };
              }),
            });
          }

          if (url === `${AUTORECYCLER_BUBBLE_ORIGIN}/elasticsearch/msearch`) {
            const payload = decryptBubbleBody(String(init?.body ?? "{}"));
            const search = payload.searches?.[0];
            const constraints = search?.constraints ?? [];

            if (search?.type === "custom.website") {
              return jsonResponse({
                responses: [
                  {
                    hits: {
                      hits: [
                        {
                          _source: {
                            _type: "custom.website",
                            organization_custom_organization: FALLBACK_WEB_LOOKUP,
                            name_text: "Fallback Web Yard",
                            address_geographic_address: {
                              lat: 35.1,
                              lng: -80.8,
                              address: "100 Web Way, Charlotte, NC",
                              components: {
                                city: "Charlotte",
                                state: "North Carolina",
                                "state code": "NC",
                              },
                            },
                          },
                        },
                      ],
                    },
                  },
                ],
              });
            }

            const hasAdded = constraints.some((c) => c.key === "added_date_date");
            const before = constraints.find((c) => c.key === "_id")?.value;

            if (!hasAdded) globalBubbleQueries += 1;

            if (before !== undefined) {
              return jsonResponse({ responses: [{ hits: { hits: [] } }] });
            }

            return jsonResponse({
              responses: [
                {
                  hits: {
                    hits: [
                      {
                        _id: "1798500000004x100",
                        _source: {
                          vin_text: VALID_VINS[3],
                          name_text: "2016 Ford Focus",
                          organization_custom_organization: JDM_LOOKUP,
                          inventory_id_text: "1798500000004x100",
                          added_date_date: AS_OF - 86_400_000,
                        },
                      },
                      {
                        _id: "1798500000002x100",
                        _source: {
                          vin_text: VALID_VINS[5],
                          name_text: "2014 Honda Accord",
                          organization_custom_organization: FALLBACK_WEB_LOOKUP,
                          inventory_id_text: "1798500000002x100",
                          added_date_date: AS_OF - 86_400_000,
                        },
                      },
                    ],
                  },
                },
              ],
            });
          }

          throw new Error(`Unexpected fetch ${url}`);
        },
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(res.finalOutcome)).toBe(true);
    expect(globalBubbleQueries).toBeGreaterThan(0);

    if (!ChunkRunOutcome.$is("Complete")(res.finalOutcome)) return;

    const accepted = res.finalOutcome.outcomes.filter((o) =>
      VerifiedYardOutcomes.$is("AcceptedYard")(o),
    );

    const urlByCode = new Map(accepted.map((a) => [a.yard.code, a.yard.websiteUrl]));

    expect(urlByCode.get(JDM_LOOKUP)).toBe(
      "https://app.autorecycler.io/inventory/jdm-automotive-recycling",
    );
    expect(urlByCode.get(FALLBACK_WEB_LOOKUP)).toBe(
      "https://app.autorecycler.io/inventory/fallback-web-yard",
    );
    expect(res.vehicles.map((v) => v.vehicle.vin).sort()).toEqual(
      [VALID_VINS[3], VALID_VINS[5]].sort(),
    );
  });

  test("does not hold active yards when an idle non-emitting Bubble org has undated rows within the 10% cap", async () => {
    const idleOrgId = "1790000000099x999999999999999999";
    const idleLookup = `${AUTORECYCLER_LOOKUP_PREFIX}${idleOrgId}`;
    const aaCfg = requireCustomerYard("a-a-auto-recycling");
    const aaCode = arioLocationCode(aaCfg);

    const res = await Effect.runPromise(
      replayRecordedRun({
        definition: AUTORECYCLER_SOURCE,
        recording: emptyRecording(),
        baseTimeMs: AS_OF,
        priorState: {
          priorCountsByYard: new Map([
            [idleLookup, 3],
            [JDM_LOOKUP, 1],
            [aaCode, 1],
          ]),
        },
        wrapFetch: () => async (input, init) => {
          const url = input instanceof URL ? input.href : String(input);

          if (url === ARIO_ORIGIN || url === `${ARIO_ORIGIN}/`) {
            return new Response('<html><script src="/assets/index-IDLE.js"></script></html>', {
              status: 200,
              headers: { "content-type": "text/html" },
            });
          }

          if (url === `${ARIO_ORIGIN}/assets/index-IDLE.js`) {
            return new Response(`"${ARIO_PUBLISHABLE_KEY}"`, {
              status: 200,
              headers: { "content-type": "application/javascript" },
            });
          }

          if (url.startsWith(`${ARIO_API_ORIGIN}/rest/v1/yards`)) {
            return arioDirectoryResponse();
          }

          if (url === `${ARIO_API_ORIGIN}/functions/v1/search-inventory`) {
            const req = decodeArioSearchReq(String(init?.body ?? "{}"));

            return jsonResponse({
              items: [
                makeArioItem({
                  id: "aa-active",
                  slug: aaCfg.slug,
                  itemRank: 1,
                  total: 1,
                  vin: VALID_VINS[0],
                  datePlaced: "2026-12-28",
                }),
              ],
              total: 1,
              yards_meta: req.yard_list.map((slug) => ({
                yard: slug,
                returned: slug === aaCfg.slug ? 1 : 0,
                total_matching: slug === aaCfg.slug ? 1 : 0,
                truncated: false,
                next_offset: 100,
              })),
            });
          }

          if (url === `${AUTORECYCLER_BUBBLE_ORIGIN}/elasticsearch/mget`) {
            return jsonResponse({
              docs: [
                {
                  _id: JDM_ID,
                  _type: "custom.organization",
                  found: true,
                  _source: {
                    _id: JDM_ID,
                    _type: "custom.organization",
                    name_text: "JDM AUTOMOTIVE & RECYCLING",
                    address1_geographic_address: {
                      lat: 34.8013318,
                      lng: -77.2165843,
                      address: "1731 Belgrade-Swansboro Rd, Maysville, NC 28555, USA",
                      components: {
                        city: "Maysville",
                        state: "North Carolina",
                        "state code": "NC",
                      },
                    },
                  },
                },
              ],
            });
          }

          if (url === `${AUTORECYCLER_BUBBLE_ORIGIN}/elasticsearch/msearch`) {
            const payload = decryptBubbleBody(String(init?.body ?? "{}"));
            const search = payload.searches?.[0];
            const constraints = search?.constraints ?? [];
            const hasAdded = constraints.some((c) => c.key === "added_date_date");
            const before = constraints.find((c) => c.key === "_id")?.value;

            if (before !== undefined) {
              return jsonResponse({ responses: [{ hits: { hits: [] } }] });
            }

            if (hasAdded) {
              return jsonResponse({
                responses: [
                  {
                    hits: {
                      hits: [
                        {
                          _id: "1798500000015x100",
                          _source: {
                            vin_text: VALID_VINS[3],
                            name_text: "2016 Ford Focus",
                            organization_custom_organization: JDM_LOOKUP,
                            inventory_id_text: "1798500000015x100",
                            added_date_date: AS_OF - 86_400_000,
                          },
                        },
                      ],
                    },
                  },
                ],
              });
            }

            // 10 orgs total: JDM (dated + active), 8 dated stale/non-emitting orgs,
            // and 1 idle org with 3 undated rows (1 <= floor(10 * 0.1) = 1).
            const hits: Schema.Json[] = [
              {
                _id: "1798500000015x100",
                _source: {
                  vin_text: VALID_VINS[3],
                  name_text: "2016 Ford Focus",
                  organization_custom_organization: JDM_LOOKUP,
                  inventory_id_text: "1798500000015x100",
                  added_date_date: AS_OF - 86_400_000,
                },
              },
            ];

            for (let i = 1; i <= 8; i += 1) {
              const idSuffix = String(15 - i).padStart(2, "0");

              hits.push({
                _id: `17985000000${idSuffix}x100`,
                _source: {
                  vin_text: makeCheckDigitVin(30_000 + i),
                  name_text: "2015 Honda Civic",
                  organization_custom_organization: `${AUTORECYCLER_LOOKUP_PREFIX}17900000000${i}0x10000000000000000${i}`,
                  inventory_id_text: `17985000000${idSuffix}x100`,
                  added_date_date: AS_OF - 90 * 86_400_000,
                },
              });
            }

            for (let j = 1; j <= 3; j += 1) {
              const idSuffix = String(4 - j).padStart(2, "0");

              hits.push({
                _id: `17985000000${idSuffix}x100`,
                _source: {
                  vin_text: makeCheckDigitVin(31_000 + j),
                  name_text: "2012 Ford Fusion",
                  organization_custom_organization: idleLookup,
                  inventory_id_text: `17985000000${idSuffix}x100`,
                  added_date_date: null,
                },
              });
            }

            return jsonResponse({ responses: [{ hits: { hits } }] });
          }

          throw new Error(`Unexpected fetch ${url}`);
        },
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(res.finalOutcome)).toBe(true);

    if (!ChunkRunOutcome.$is("Complete")(res.finalOutcome)) return;

    const accepted = res.finalOutcome.outcomes.filter((o) =>
      VerifiedYardOutcomes.$is("AcceptedYard")(o),
    );

    const kept = res.finalOutcome.outcomes.filter((o) => VerifiedYardOutcomes.$is("KeptYard")(o));

    expect(accepted.map((a) => a.yard.code).sort()).toEqual([aaCode, JDM_LOOKUP].sort());
    expect(kept.map((k) => k.code)).toEqual([idleLookup]);
    expect(res.vehicles.map((v) => v.vehicle.vin).sort()).toEqual(
      [VALID_VINS[0], VALID_VINS[3]].sort(),
    );
  });

  test("counts 503 retries and 429s toward the 48/hr Ario cap, waits 1h on headerless 429, and stops at 24 consecutive rate-limit pauses", async () => {
    const bigSlug = "a-a-auto-recycling";
    // 36 search pages + 3 setup = 39 logical requests (< 48), so the rolling cap can ONLY
    // trigger if the 15 injected HTTP 503 retries are counted toward the 48/hr budget.
    const totalItems = 3_550;
    const arioTimestamps: number[] = [];
    const deferDelays: number[] = [];
    let clockMs = AS_OF;
    let searchCalls = 0;
    let returned429Once = false;

    const partStore = createInMemoryPartStore();

    const http = createHttpTransportAdapter(async (input, init) => {
      const url = input instanceof URL ? input.href : String(input);

      if (url.startsWith(ARIO_ORIGIN) || url.startsWith(ARIO_API_ORIGIN)) {
        arioTimestamps.push(clockMs);
      }

      if (url === ARIO_ORIGIN || url === `${ARIO_ORIGIN}/`) {
        return new Response('<html><script src="/assets/index-RL.js"></script></html>', {
          status: 200,
          headers: { "content-type": "text/html" },
        });
      }

      if (url === `${ARIO_ORIGIN}/assets/index-RL.js`) {
        return new Response(`"${ARIO_PUBLISHABLE_KEY}"`, {
          status: 200,
          headers: { "content-type": "application/javascript" },
        });
      }

      if (url.startsWith(`${ARIO_API_ORIGIN}/rest/v1/yards`)) {
        return arioDirectoryResponse();
      }

      if (url === `${ARIO_API_ORIGIN}/functions/v1/search-inventory`) {
        searchCalls += 1;

        // First 15 search pages fail once with HTTP 503 before succeeding (15 extra attempts).
        if (searchCalls <= 30 && searchCalls % 2 === 1) {
          return new Response("upstream unavailable", { status: 503 });
        }

        // After the 48/hr rolling cap has been hit and cleared, inject a headerless HTTP 429
        // to verify 1-hour fallback cooldown and zero in-place retries.
        if (!returned429Once && searchCalls === 50) {
          returned429Once = true;

          return new Response("rate limited", { status: 429 });
        }

        const req = decodeArioSearchReq(String(init?.body ?? "{}"));
        const count = Math.min(100, Math.max(0, totalItems - req.item_rank_offset));

        const items = Array.from({ length: count }, (_, i) =>
          makeArioItem({
            id: `rl-${req.item_rank_offset + i + 1}`,
            slug: bigSlug,
            itemRank: req.item_rank_offset + i + 1,
            total: totalItems,
            vin: makeCheckDigitVin(40_000 + req.item_rank_offset + i + 1),
          }),
        );

        return jsonResponse({
          items,
          total: totalItems,
          yards_meta: req.yard_list.map((slug) => ({
            yard: slug,
            returned: slug === bigSlug ? items.length : 0,
            total_matching: slug === bigSlug ? totalItems : 0,
            truncated: false,
            next_offset: req.item_rank_offset + 100,
          })),
        });
      }

      if (url === `${AUTORECYCLER_BUBBLE_ORIGIN}/elasticsearch/msearch`) {
        return jsonResponse({ responses: [{ hits: { hits: [] } }] });
      }

      throw new Error(`Unexpected fetch ${url}`);
    });

    const transports = {
      adapters: new Map<TransportKind, TransportAdapter>([["http", http]]),
    };

    let cursor: EngineCursorEnvelope | null = null;
    let finalOutcome: ChunkRunOutcome | null = null;

    for (let step = 0; step < 25; step += 1) {
      const outcome: ChunkRunOutcome = await Effect.runPromise(
        runEngineChunk({
          definition: AUTORECYCLER_SOURCE,
          day: DAY,
          runId: "rl-budget-test",
          cursor: cursor === null ? null : structuredClone(cursor),
          partStore,
          transports,
          now: () => clockMs,
          sleep: (ms) => Effect.sync(() => void (clockMs += ms)),
        }),
      );

      if (ChunkRunOutcome.$is("Continue")(outcome)) {
        cursor = outcome.cursor;
        continue;
      }

      if (ChunkRunOutcome.$is("Defer")(outcome)) {
        deferDelays.push(outcome.deferMs);
        clockMs += outcome.deferMs;
        cursor = outcome.cursor;
        continue;
      }

      finalOutcome = outcome;
      break;
    }

    expect(finalOutcome !== null && ChunkRunOutcome.$is("Complete")(finalOutcome)).toBe(true);
    expect(deferDelays.length).toBeGreaterThanOrEqual(2);
    expect(deferDelays).toContain(ARIO_RATE_LIMIT_FALLBACK_MS);

    // Sliding-window invariant: NO 3,601,000ms window may ever contain > 48 Ario requests
    // (including 503 retries and 429 responses).
    let maxInWindow = 0;

    for (let i = 0; i < arioTimestamps.length; i += 1) {
      const start = arioTimestamps[i] ?? 0;
      let count = 0;

      for (let j = i; j < arioTimestamps.length; j += 1) {
        if ((arioTimestamps[j] ?? 0) < start + ARIO_ROLLING_WINDOW_MS) count += 1;
        else break;
      }

      if (count > maxInWindow) maxInWindow = count;
    }

    expect(arioTimestamps.length).toBeGreaterThan(ARIO_HOURLY_REQUEST_BUDGET);
    expect(maxInWindow).toBeLessThanOrEqual(ARIO_HOURLY_REQUEST_BUDGET);

    // Second check: continuous headerless HTTP 429 stops cleanly at 24 consecutive pauses.
    let persistent429Clock = AS_OF;
    let persistent429Calls = 0;
    const persistentDeferDelays: number[] = [];
    const capPartStore = createInMemoryPartStore();

    const capHttp = createHttpTransportAdapter(async (input) => {
      const url = input instanceof URL ? input.href : String(input);

      if (url === ARIO_ORIGIN || url === `${ARIO_ORIGIN}/`) {
        return new Response('<html><script src="/assets/index-CAP24.js"></script></html>', {
          status: 200,
          headers: { "content-type": "text/html" },
        });
      }

      if (url === `${ARIO_ORIGIN}/assets/index-CAP24.js`) {
        return new Response(`"${ARIO_PUBLISHABLE_KEY}"`, {
          status: 200,
          headers: { "content-type": "application/javascript" },
        });
      }

      if (url.startsWith(`${ARIO_API_ORIGIN}/rest/v1/yards`)) {
        return arioDirectoryResponse();
      }

      if (url === `${ARIO_API_ORIGIN}/functions/v1/search-inventory`) {
        persistent429Calls += 1;

        return new Response("too many requests", { status: 429 });
      }

      if (url === `${AUTORECYCLER_BUBBLE_ORIGIN}/elasticsearch/msearch`) {
        return jsonResponse({ responses: [{ hits: { hits: [] } }] });
      }

      throw new Error(`Unexpected fetch ${url}`);
    });

    const capTransports = {
      adapters: new Map<TransportKind, TransportAdapter>([["http", capHttp]]),
    };

    let capCursor: EngineCursorEnvelope | null = null;
    let capOutcome: ChunkRunOutcome | null = null;

    for (let step = 0; step < 30; step += 1) {
      const outcome: ChunkRunOutcome = await Effect.runPromise(
        runEngineChunk({
          definition: AUTORECYCLER_SOURCE,
          day: DAY,
          runId: "rl-cap24-test",
          cursor: capCursor === null ? null : structuredClone(capCursor),
          partStore: capPartStore,
          transports: capTransports,
          now: () => persistent429Clock,
          sleep: (ms) => Effect.sync(() => void (persistent429Clock += ms)),
        }),
      );

      if (ChunkRunOutcome.$is("Continue")(outcome)) {
        capCursor = outcome.cursor;
        continue;
      }

      if (ChunkRunOutcome.$is("Defer")(outcome)) {
        persistentDeferDelays.push(outcome.deferMs);
        persistent429Clock += outcome.deferMs;
        capCursor = outcome.cursor;
        continue;
      }

      capOutcome = outcome;
      break;
    }

    expect(capOutcome !== null && ChunkRunOutcome.$is("Failed")(capOutcome)).toBe(true);
    expect(persistent429Calls).toBe(ARIO_MAX_CONSECUTIVE_RATE_LIMITS);
    expect(persistentDeferDelays).toHaveLength(ARIO_MAX_CONSECUTIVE_RATE_LIMITS - 1);
    expect(persistentDeferDelays.every((d) => d === ARIO_RATE_LIMIT_FALLBACK_MS)).toBe(true);
  });

  test("handles numeric optional Bubble string fields like row_text without crashing the crawl", async () => {
    const res = await Effect.runPromise(
      replayRecordedRun({
        definition: AUTORECYCLER_SOURCE,
        recording: emptyRecording(),
        baseTimeMs: AS_OF,
        wrapFetch: () => async (input, init) => {
          const url = input instanceof URL ? input.href : String(input);

          if (url === ARIO_ORIGIN || url === `${ARIO_ORIGIN}/`) {
            return new Response('<html><script src="/assets/index-NUM.js"></script></html>', {
              status: 200,
              headers: { "content-type": "text/html" },
            });
          }

          if (url === `${ARIO_ORIGIN}/assets/index-NUM.js`) {
            return new Response(`"${ARIO_PUBLISHABLE_KEY}"`, {
              status: 200,
              headers: { "content-type": "application/javascript" },
            });
          }

          if (url.startsWith(`${ARIO_API_ORIGIN}/rest/v1/yards`)) {
            return arioDirectoryResponse();
          }

          if (url === `${ARIO_API_ORIGIN}/functions/v1/search-inventory`) {
            const req = decodeArioSearchReq(String(init?.body ?? "{}"));

            return jsonResponse({
              items: [],
              total: 0,
              yards_meta: req.yard_list.map((slug) => ({
                yard: slug,
                returned: 0,
                total_matching: 0,
                truncated: false,
                next_offset: 100,
              })),
            });
          }

          if (url === `${AUTORECYCLER_BUBBLE_ORIGIN}/elasticsearch/mget`) {
            return jsonResponse({
              docs: [
                {
                  _id: JDM_ID,
                  _type: "custom.organization",
                  found: true,
                  _source: {
                    _id: JDM_ID,
                    _type: "custom.organization",
                    name_text: "JDM AUTOMOTIVE & RECYCLING",
                    address1_geographic_address: {
                      lat: 34.8013318,
                      lng: -77.2165843,
                      address: "1731 Belgrade-Swansboro Rd, Maysville, NC 28555, USA",
                      components: {
                        city: "Maysville",
                        state: "North Carolina",
                        "state code": "NC",
                      },
                    },
                  },
                },
              ],
            });
          }

          if (url === `${AUTORECYCLER_BUBBLE_ORIGIN}/elasticsearch/msearch`) {
            const payload = decryptBubbleBody(String(init?.body ?? "{}"));
            const search = payload.searches?.[0];
            const constraints = search?.constraints ?? [];
            const before = constraints.find((c) => c.key === "_id")?.value;

            if (before !== undefined) {
              return jsonResponse({ responses: [{ hits: { hits: [] } }] });
            }

            return jsonResponse({
              responses: [
                {
                  hits: {
                    hits: [
                      {
                        _id: "1798500000004x100",
                        _source: {
                          vin_text: VALID_VINS[3],
                          name_text: "2016 Ford Focus",
                          organization_custom_organization: JDM_LOOKUP,
                          inventory_id_text: "1798500000004x100",
                          added_date_date: AS_OF - 86_400_000,
                          row_text: 42,
                          stock_number_text: 9876,
                          exterior_color_text: 123,
                        },
                      },
                    ],
                  },
                },
              ],
            });
          }

          throw new Error(`Unexpected fetch ${url}`);
        },
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(res.finalOutcome)).toBe(true);
    expect(res.vehicles).toHaveLength(1);
    expect(res.vehicles[0]?.vehicle.vin).toBe(VALID_VINS[3]);
    expect(res.vehicles[0]?.vehicle.row).toBeNull();
    expect(res.vehicles[0]?.vehicle.stockNumber).toBeNull();
    expect(res.vehicles[0]?.vehicle.color).toBeNull();
  });

  test("preserves distinct VINs that collide under 32-bit FNV-1a and quarantines exact >25% cross-page duplicates", async () => {
    // Both valid check-digit VINs share identical 32-bit FNV-1a hash (4147312400).
    const collidingVinA = "1G1ZB5STXLF151850";
    const collidingVinB = "1G1ZB5ST1LF188589";
    const healthySlug = "a-a-auto-recycling";
    const dupSlug = "auto-parts-u-pull-nc";
    const healthyCode = arioLocationCode(requireCustomerYard(healthySlug));
    const dupCode = arioLocationCode(requireCustomerYard(dupSlug));

    const res = await Effect.runPromise(
      replayRecordedRun({
        definition: AUTORECYCLER_SOURCE,
        recording: emptyRecording(),
        baseTimeMs: AS_OF,
        wrapFetch: () => async (input, init) => {
          const url = input instanceof URL ? input.href : String(input);

          if (url === ARIO_ORIGIN || url === `${ARIO_ORIGIN}/`) {
            return new Response('<html><script src="/assets/index-DUP.js"></script></html>', {
              status: 200,
              headers: { "content-type": "text/html" },
            });
          }

          if (url === `${ARIO_ORIGIN}/assets/index-DUP.js`) {
            return new Response(`"${ARIO_PUBLISHABLE_KEY}"`, {
              status: 200,
              headers: { "content-type": "application/javascript" },
            });
          }

          if (url.startsWith(`${ARIO_API_ORIGIN}/rest/v1/yards`)) {
            return arioDirectoryResponse();
          }

          if (url === `${ARIO_API_ORIGIN}/functions/v1/search-inventory`) {
            const req = decodeArioSearchReq(String(init?.body ?? "{}"));
            const items: ReturnType<typeof makeArioItem>[] = [];

            const meta = req.yard_list.map((slug) => {
              if (slug === healthySlug) {
                if (req.item_rank_offset === 0) {
                  items.push(
                    makeArioItem({
                      id: "col-a",
                      slug,
                      itemRank: 1,
                      total: 2,
                      vin: collidingVinA,
                      datePlaced: "2026-12-28",
                    }),
                    makeArioItem({
                      id: "col-b",
                      slug,
                      itemRank: 2,
                      total: 2,
                      vin: collidingVinB,
                      datePlaced: "2026-12-28",
                    }),
                  );

                  return {
                    yard: slug,
                    returned: 2,
                    total_matching: 2,
                    truncated: false,
                    next_offset: 100,
                  };
                }

                return {
                  yard: slug,
                  returned: 0,
                  total_matching: 2,
                  truncated: false,
                  next_offset: req.item_rank_offset + 100,
                };
              }

              if (slug === dupSlug) {
                // 200 items across 2 pages where page 2 repeats 60 exact VINs from page 1 (30% > 25%).
                const count = req.item_rank_offset < 200 ? 100 : 0;

                for (let i = 0; i < count; i += 1) {
                  const vinSeed =
                    req.item_rank_offset === 0 ? 50_000 + i : i < 60 ? 50_000 + i : 51_000 + i;

                  items.push(
                    makeArioItem({
                      id: `dup-${req.item_rank_offset + i + 1}`,
                      slug,
                      itemRank: req.item_rank_offset + i + 1,
                      total: 200,
                      vin: makeCheckDigitVin(vinSeed),
                      datePlaced: "2026-12-28",
                    }),
                  );
                }

                return {
                  yard: slug,
                  returned: count,
                  total_matching: 200,
                  truncated: false,
                  next_offset: req.item_rank_offset + 100,
                };
              }

              return {
                yard: slug,
                returned: 0,
                total_matching: 0,
                truncated: false,
                next_offset: req.item_rank_offset + 100,
              };
            });

            return jsonResponse({ items, total: items.length, yards_meta: meta });
          }

          if (url === `${AUTORECYCLER_BUBBLE_ORIGIN}/elasticsearch/msearch`) {
            return jsonResponse({ responses: [{ hits: { hits: [] } }] });
          }

          throw new Error(`Unexpected fetch ${url}`);
        },
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(res.finalOutcome)).toBe(true);

    if (!ChunkRunOutcome.$is("Complete")(res.finalOutcome)) return;

    const accepted = res.finalOutcome.outcomes.filter((o) =>
      VerifiedYardOutcomes.$is("AcceptedYard")(o),
    );

    const kept = res.finalOutcome.outcomes.filter((o) => VerifiedYardOutcomes.$is("KeptYard")(o));

    expect(accepted.map((a) => a.yard.code)).toEqual([healthyCode]);
    expect(kept.map((k) => k.code)).toEqual([dupCode]);
    expect(res.vehicles.map((v) => v.vehicle.vin).sort()).toEqual(
      [collidingVinA, collidingVinB].sort(),
    );
  });

  test("handles 1,000-car yard quarantined during backfill when still listed in the already-queued next search page", async () => {
    const healthySlug = "a-a-auto-recycling";
    const changedSlug = "auto-parts-u-pull-nc";
    const healthyCode = arioLocationCode(requireCustomerYard(healthySlug));
    const changedCode = arioLocationCode(requireCustomerYard(changedSlug));
    let search200IncludedChanged = false;
    let search300IncludedChanged = false;

    const res = await Effect.runPromise(
      replayRecordedRun({
        definition: AUTORECYCLER_SOURCE,
        recording: emptyRecording(),
        baseTimeMs: AS_OF,
        wrapFetch: () => async (input, init) => {
          const url = input instanceof URL ? input.href : String(input);

          if (url === ARIO_ORIGIN || url === `${ARIO_ORIGIN}/`) {
            return new Response('<html><script src="/assets/index-BF1K.js"></script></html>', {
              status: 200,
              headers: { "content-type": "text/html" },
            });
          }

          if (url === `${ARIO_ORIGIN}/assets/index-BF1K.js`) {
            return new Response(`"${ARIO_PUBLISHABLE_KEY}"`, {
              status: 200,
              headers: { "content-type": "application/javascript" },
            });
          }

          if (url.startsWith(`${ARIO_API_ORIGIN}/rest/v1/yards`)) {
            return arioDirectoryResponse();
          }

          if (url === `${ARIO_API_ORIGIN}/functions/v1/search-inventory`) {
            const req = decodeArioSearchReq(String(init?.body ?? "{}"));
            const items: ReturnType<typeof makeArioItem>[] = [];
            const isBackfill = req.yard_list.length === 1 && req.yard_list[0] === changedSlug;

            if (
              !isBackfill &&
              req.item_rank_offset === 200 &&
              req.yard_list.includes(changedSlug)
            ) {
              search200IncludedChanged = true;
            }

            if (
              !isBackfill &&
              req.item_rank_offset === 300 &&
              req.yard_list.includes(changedSlug)
            ) {
              search300IncludedChanged = true;
            }

            const meta = req.yard_list.map((slug) => {
              if (slug === healthySlug) {
                const count = Math.min(100, Math.max(0, 305 - req.item_rank_offset));

                for (let i = 0; i < count; i += 1) {
                  items.push(
                    makeArioItem({
                      id: `ok1k-${req.item_rank_offset + i + 1}`,
                      slug,
                      itemRank: req.item_rank_offset + i + 1,
                      total: 305,
                      vin: makeCheckDigitVin(60_000 + req.item_rank_offset + i + 1),
                      datePlaced: "2026-12-28",
                    }),
                  );
                }

                return {
                  yard: slug,
                  returned: count,
                  total_matching: 305,
                  truncated: false,
                  next_offset: req.item_rank_offset + 100,
                };
              }

              if (slug === changedSlug) {
                // 1,000-car unsorted yard: offset 0 is stale, offset 100 turns fresh and queues
                // BOTH backfill:0 and search:200 (which still includes changedSlug in yard_list).
                // Backfill:0 reports total_matching=1005 and quarantines changedSlug BEFORE search:200 runs.
                const total = isBackfill || req.item_rank_offset >= 200 ? 1_005 : 1_000;
                const count = Math.min(100, Math.max(0, total - req.item_rank_offset));
                const datePlaced = req.item_rank_offset === 0 ? "2026-08-01" : "2026-12-28";

                for (let i = 0; i < count; i += 1) {
                  items.push(
                    makeArioItem({
                      id: `chg1k-${req.item_rank_offset + i + 1}`,
                      slug,
                      itemRank: req.item_rank_offset + i + 1,
                      total,
                      vin: makeCheckDigitVin(70_000 + req.item_rank_offset + i + 1),
                      datePlaced,
                    }),
                  );
                }

                return {
                  yard: slug,
                  returned: count,
                  total_matching: total,
                  truncated: false,
                  next_offset: req.item_rank_offset + 100,
                };
              }

              return {
                yard: slug,
                returned: 0,
                total_matching: 0,
                truncated: false,
                next_offset: req.item_rank_offset + 100,
              };
            });

            return jsonResponse({ items, total: items.length, yards_meta: meta });
          }

          if (url === `${AUTORECYCLER_BUBBLE_ORIGIN}/elasticsearch/msearch`) {
            return jsonResponse({ responses: [{ hits: { hits: [] } }] });
          }

          throw new Error(`Unexpected fetch ${url}`);
        },
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(res.finalOutcome)).toBe(true);
    expect(search200IncludedChanged).toBe(true);
    expect(search300IncludedChanged).toBe(false);

    if (!ChunkRunOutcome.$is("Complete")(res.finalOutcome)) return;

    const accepted = res.finalOutcome.outcomes.filter((o) =>
      VerifiedYardOutcomes.$is("AcceptedYard")(o),
    );

    const kept = res.finalOutcome.outcomes.filter((o) => VerifiedYardOutcomes.$is("KeptYard")(o));

    expect(accepted.map((a) => a.yard.code)).toEqual([healthyCode]);
    expect(kept.map((k) => k.code)).toEqual([changedCode]);
    expect(res.vehicles.every((v) => v.vehicle.locationCode === healthyCode)).toBe(true);
    expect(res.vehicles).toHaveLength(305);
  });

  test("resuming cursor after 24-pause rate-limit stop publishes complete Ario and Bubble inventory without partial drops", async () => {
    const arioSlug = "a-a-auto-recycling";
    const arioCode = arioLocationCode(requireCustomerYard(arioSlug));
    const totalItems = 350;
    let clockMs = AS_OF;
    let blockOffset100 = true;
    const partStore = createInMemoryPartStore();

    const http = createHttpTransportAdapter(async (input, init) => {
      const url = input instanceof URL ? input.href : String(input);

      if (url === ARIO_ORIGIN || url === `${ARIO_ORIGIN}/`) {
        return new Response('<html><script src="/assets/index-RES.js"></script></html>', {
          status: 200,
          headers: { "content-type": "text/html" },
        });
      }

      if (url === `${ARIO_ORIGIN}/assets/index-RES.js`) {
        return new Response(`"${ARIO_PUBLISHABLE_KEY}"`, {
          status: 200,
          headers: { "content-type": "application/javascript" },
        });
      }

      if (url.startsWith(`${ARIO_API_ORIGIN}/rest/v1/yards`)) {
        return arioDirectoryResponse();
      }

      if (url === `${ARIO_API_ORIGIN}/functions/v1/search-inventory`) {
        const req = decodeArioSearchReq(String(init?.body ?? "{}"));

        if (blockOffset100 && req.item_rank_offset === 100) {
          return new Response("too many requests", { status: 429 });
        }

        const count = Math.min(100, Math.max(0, totalItems - req.item_rank_offset));

        const items = Array.from({ length: count }, (_, i) =>
          makeArioItem({
            id: `res-${req.item_rank_offset + i + 1}`,
            slug: arioSlug,
            itemRank: req.item_rank_offset + i + 1,
            total: totalItems,
            vin: makeCheckDigitVin(80_000 + req.item_rank_offset + i + 1),
            datePlaced: "2026-12-28",
          }),
        );

        return jsonResponse({
          items,
          total: totalItems,
          yards_meta: req.yard_list.map((slug) => ({
            yard: slug,
            returned: slug === arioSlug ? items.length : 0,
            total_matching: slug === arioSlug ? totalItems : 0,
            truncated: false,
            next_offset: req.item_rank_offset + 100,
          })),
        });
      }

      if (url === `${AUTORECYCLER_BUBBLE_ORIGIN}/elasticsearch/mget`) {
        return jsonResponse({
          docs: [
            {
              _id: JDM_ID,
              _type: "custom.organization",
              found: true,
              _source: {
                _id: JDM_ID,
                _type: "custom.organization",
                name_text: "JDM AUTOMOTIVE & RECYCLING",
                address1_geographic_address: {
                  lat: 34.8013318,
                  lng: -77.2165843,
                  address: "1731 Belgrade-Swansboro Rd, Maysville, NC 28555, USA",
                  components: { city: "Maysville", state: "North Carolina", "state code": "NC" },
                },
              },
            },
          ],
        });
      }

      if (url === `${AUTORECYCLER_BUBBLE_ORIGIN}/elasticsearch/msearch`) {
        const payload = decryptBubbleBody(String(init?.body ?? "{}"));
        const constraints = payload.searches?.[0]?.constraints ?? [];
        const before = constraints.find((c) => c.key === "_id")?.value;

        if (before !== undefined) {
          return jsonResponse({ responses: [{ hits: { hits: [] } }] });
        }

        return jsonResponse({
          responses: [
            {
              hits: {
                hits: [
                  {
                    _id: "1798500000004x100",
                    _source: {
                      vin_text: VALID_VINS[3],
                      name_text: "2016 Ford Focus",
                      organization_custom_organization: JDM_LOOKUP,
                      inventory_id_text: "1798500000004x100",
                      added_date_date: AS_OF - 86_400_000,
                    },
                  },
                ],
              },
            },
          ],
        });
      }

      throw new Error(`Unexpected fetch ${url}`);
    });

    const transports = {
      adapters: new Map<TransportKind, TransportAdapter>([["http", http]]),
    };

    let cursor: EngineCursorEnvelope | null = null;
    let stoppedOutcome: ChunkRunOutcome | null = null;

    for (let step = 0; step < 30; step += 1) {
      const outcome: ChunkRunOutcome = await Effect.runPromise(
        runEngineChunk({
          definition: AUTORECYCLER_SOURCE,
          day: DAY,
          runId: "resume-24-stop",
          cursor: cursor === null ? null : structuredClone(cursor),
          partStore,
          transports,
          now: () => clockMs,
          sleep: (ms) => Effect.sync(() => void (clockMs += ms)),
        }),
      );

      if (ChunkRunOutcome.$is("Continue")(outcome)) {
        cursor = outcome.cursor;
        continue;
      }

      if (ChunkRunOutcome.$is("Defer")(outcome)) {
        clockMs += outcome.deferMs;
        cursor = outcome.cursor;
        continue;
      }

      stoppedOutcome = outcome;
      break;
    }

    expect(stoppedOutcome !== null && ChunkRunOutcome.$is("Failed")(stoppedOutcome)).toBe(true);

    if (stoppedOutcome === null || !ChunkRunOutcome.$is("Failed")(stoppedOutcome)) return;
    expect(stoppedOutcome.cursor).not.toBeNull();

    // Clear 429s and resume from the exact failed cursor within the 24h lifetime window.
    blockOffset100 = false;
    clockMs += 10 * 60_000;
    cursor = stoppedOutcome.cursor;
    let resumedOutcome: ChunkRunOutcome | null = null;

    for (let step = 0; step < 20; step += 1) {
      const outcome: ChunkRunOutcome = await Effect.runPromise(
        runEngineChunk({
          definition: AUTORECYCLER_SOURCE,
          day: DAY,
          runId: "resume-24-stop",
          cursor: cursor === null ? null : structuredClone(cursor),
          partStore,
          transports,
          now: () => clockMs,
          sleep: (ms) => Effect.sync(() => void (clockMs += ms)),
        }),
      );

      if (ChunkRunOutcome.$is("Continue")(outcome)) {
        cursor = outcome.cursor;
        continue;
      }

      if (ChunkRunOutcome.$is("Defer")(outcome)) {
        clockMs += outcome.deferMs;
        cursor = outcome.cursor;
        continue;
      }

      resumedOutcome = outcome;
      break;
    }

    expect(resumedOutcome !== null && ChunkRunOutcome.$is("Complete")(resumedOutcome)).toBe(true);

    if (resumedOutcome === null || !ChunkRunOutcome.$is("Complete")(resumedOutcome)) return;

    const vehicles = (
      await Promise.all(
        resumedOutcome.vehicleParts.map((ref) =>
          Effect.runPromise(EngineProgress.readVehiclePart(partStore, ref)),
        ),
      )
    ).flat();

    const acceptedCodes = resumedOutcome.outcomes
      .filter((o) => VerifiedYardOutcomes.$is("AcceptedYard")(o))
      .map((a) => a.yard.code)
      .sort();

    expect(acceptedCodes).toEqual([arioCode, JDM_LOOKUP].sort());
    expect(vehicles).toHaveLength(totalItems + 1);
  });

  test("preserves rolling originRequestTimes across a 24-hour census lifetime restart", async () => {
    const bigSlug = "a-a-auto-recycling";
    const totalItems = 3_550;
    const arioTimestamps: number[] = [];
    let clockMs = AS_OF;
    let jumpedToNearExpiry = false;
    let jumpedPastLifetime = false;
    let restartedFromExpiry = false;
    let deferCount = 0;
    const partStore = createInMemoryPartStore();

    const http = createHttpTransportAdapter(async (input, init) => {
      const url = input instanceof URL ? input.href : String(input);

      if (url.startsWith(ARIO_ORIGIN) || url.startsWith(ARIO_API_ORIGIN)) {
        arioTimestamps.push(clockMs);
      }

      if (url === ARIO_ORIGIN || url === `${ARIO_ORIGIN}/`) {
        return new Response('<html><script src="/assets/index-LIFE.js"></script></html>', {
          status: 200,
          headers: { "content-type": "text/html" },
        });
      }

      if (url === `${ARIO_ORIGIN}/assets/index-LIFE.js`) {
        return new Response(`"${ARIO_PUBLISHABLE_KEY}"`, {
          status: 200,
          headers: { "content-type": "application/javascript" },
        });
      }

      if (url.startsWith(`${ARIO_API_ORIGIN}/rest/v1/yards`)) {
        return arioDirectoryResponse();
      }

      if (url === `${ARIO_API_ORIGIN}/functions/v1/search-inventory`) {
        const req = decodeArioSearchReq(String(init?.body ?? "{}"));

        // After 25 Ario search pages at 23h50m, jump 15 minutes past the 24h census
        // lifetime while those 28 Ario requests are still inside the active 1-hour window.
        if (!jumpedPastLifetime && req.item_rank_offset === 2_400) {
          jumpedPastLifetime = true;
          clockMs = AS_OF + 24 * 60 * 60_000 + 5 * 60_000;
        }

        const count = Math.min(100, Math.max(0, totalItems - req.item_rank_offset));

        const items = Array.from({ length: count }, (_, i) =>
          makeArioItem({
            id: `life-${req.item_rank_offset + i + 1}`,
            slug: bigSlug,
            itemRank: req.item_rank_offset + i + 1,
            total: totalItems,
            vin: makeCheckDigitVin(90_000 + req.item_rank_offset + i + 1),
          }),
        );

        return jsonResponse({
          items,
          total: totalItems,
          yards_meta: req.yard_list.map((slug) => ({
            yard: slug,
            returned: slug === bigSlug ? items.length : 0,
            total_matching: slug === bigSlug ? totalItems : 0,
            truncated: false,
            next_offset: req.item_rank_offset + 100,
          })),
        });
      }

      if (url === `${AUTORECYCLER_BUBBLE_ORIGIN}/elasticsearch/msearch`) {
        // Jump to 23h50m right after initial Bubble freshness completes, BEFORE any Ario request
        // is dispatched, so transport.ts records all Ario timestamps in the 23h50m..23h53m window.
        if (!jumpedToNearExpiry) {
          jumpedToNearExpiry = true;
          clockMs = AS_OF + 23 * 60 * 60_000 + 50 * 60_000;
        }

        return jsonResponse({ responses: [{ hits: { hits: [] } }] });
      }

      throw new Error(`Unexpected fetch ${url}`);
    });

    const transports = {
      adapters: new Map<TransportKind, TransportAdapter>([["http", http]]),
    };

    let cursor: EngineCursorEnvelope | null = null;
    let finalOutcome: ChunkRunOutcome | null = null;

    for (let step = 0; step < 20; step += 1) {
      const outcome: ChunkRunOutcome = await Effect.runPromise(
        runEngineChunk({
          definition: AUTORECYCLER_SOURCE,
          day: DAY,
          runId: "lifetime-carry-budget",
          cursor: cursor === null ? null : structuredClone(cursor),
          partStore,
          transports,
          now: () => clockMs,
          sleep: (ms) => Effect.sync(() => void (clockMs += ms)),
        }),
      );

      if (outcome.diagnostics.restartedFromExpiry) restartedFromExpiry = true;

      if (ChunkRunOutcome.$is("Continue")(outcome)) {
        cursor = outcome.cursor;
        continue;
      }

      if (ChunkRunOutcome.$is("Defer")(outcome)) {
        deferCount += 1;
        clockMs += outcome.deferMs;
        cursor = outcome.cursor;
        continue;
      }

      finalOutcome = outcome;
      break;
    }

    expect(restartedFromExpiry).toBe(true);
    expect(deferCount).toBeGreaterThanOrEqual(1);
    expect(finalOutcome !== null && ChunkRunOutcome.$is("Complete")(finalOutcome)).toBe(true);

    let maxInWindow = 0;

    for (let i = 0; i < arioTimestamps.length; i += 1) {
      const start = arioTimestamps[i] ?? 0;
      let count = 0;

      for (let j = i; j < arioTimestamps.length; j += 1) {
        if ((arioTimestamps[j] ?? 0) < start + ARIO_ROLLING_WINDOW_MS) count += 1;
        else break;
      }

      if (count > maxInWindow) maxInWindow = count;
    }

    expect(arioTimestamps.length).toBeGreaterThan(ARIO_HOURLY_REQUEST_BUDGET);
    expect(maxInWindow).toBeLessThanOrEqual(ARIO_HOURLY_REQUEST_BUDGET);
  });

  test("holds a prior-car Ario yard returning total_matching 0 while still accepting genuinely stale old-date yards", async () => {
    const emptyPriorCfg = requireCustomerYard("auto-parts-u-pull-nc");
    const emptyPriorCode = arioLocationCode(emptyPriorCfg);
    const staleCfg = requireCustomerYard("santa-maria-recycling-center");
    const staleCode = arioLocationCode(staleCfg);
    const freshCfg = requireCustomerYard("a-a-auto-recycling");
    const freshCode = arioLocationCode(freshCfg);

    const makePriorCar = (code: string, vin: string, date: string): CensusVehicle => ({
      source: "autorecycler",
      vin,
      year: 2016,
      make: "Honda",
      model: "Civic",
      color: null,
      stockNumber: null,
      imageUrl: null,
      availableDate: date,
      locationCode: code,
      locationName: `Yard ${code}`,
      locationCity: "Lincolnton",
      state: "North Carolina",
      stateAbbr: "NC",
      lat: 35.47,
      lng: -81.25,
      section: null,
      row: null,
      space: null,
      detailsUrl: null,
      partsUrl: null,
      pricesUrl: null,
      engine: null,
      trim: null,
      transmission: null,
    });

    const res = await Effect.runPromise(
      replayRecordedRun({
        definition: AUTORECYCLER_SOURCE,
        recording: emptyRecording(),
        baseTimeMs: AS_OF,
        priorState: {
          priorCountsByYard: new Map([
            [emptyPriorCode, 1],
            [staleCode, 1],
          ]),
          priorVehiclesByYard: new Map([
            [
              emptyPriorCode,
              [makePriorCar(emptyPriorCode, VALID_VINS[7], "2026-12-20T00:00:00.000Z")],
            ],
            [staleCode, [makePriorCar(staleCode, VALID_VINS[8], "2026-08-01T00:00:00.000Z")]],
          ]),
        },
        wrapFetch: () => async (input, init) => {
          const url = input instanceof URL ? input.href : String(input);

          if (url === ARIO_ORIGIN || url === `${ARIO_ORIGIN}/`) {
            return new Response('<html><script src="/assets/index-Z0.js"></script></html>', {
              status: 200,
              headers: { "content-type": "text/html" },
            });
          }

          if (url === `${ARIO_ORIGIN}/assets/index-Z0.js`) {
            return new Response(`"${ARIO_PUBLISHABLE_KEY}"`, {
              status: 200,
              headers: { "content-type": "application/javascript" },
            });
          }

          if (url.startsWith(`${ARIO_API_ORIGIN}/rest/v1/yards`)) {
            return arioDirectoryResponse();
          }

          if (url === `${ARIO_API_ORIGIN}/functions/v1/search-inventory`) {
            const req = decodeArioSearchReq(String(init?.body ?? "{}"));

            return jsonResponse({
              items: [
                makeArioItem({
                  id: "aa-fresh",
                  slug: freshCfg.slug,
                  itemRank: 1,
                  total: 1,
                  vin: VALID_VINS[0],
                  datePlaced: "2026-12-28",
                }),
                makeArioItem({
                  id: "sm-old",
                  slug: staleCfg.slug,
                  itemRank: 1,
                  total: 1,
                  vin: VALID_VINS[8],
                  datePlaced: "2026-08-01",
                }),
              ],
              total: 2,
              yards_meta: req.yard_list.map((slug) => ({
                yard: slug,
                returned: slug === freshCfg.slug || slug === staleCfg.slug ? 1 : 0,
                total_matching: slug === freshCfg.slug || slug === staleCfg.slug ? 1 : 0,
                truncated: false,
                next_offset: 100,
              })),
            });
          }

          if (url === `${AUTORECYCLER_BUBBLE_ORIGIN}/elasticsearch/msearch`) {
            return jsonResponse({ responses: [{ hits: { hits: [] } }] });
          }

          throw new Error(`Unexpected fetch ${url}`);
        },
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(res.finalOutcome)).toBe(true);

    if (ChunkRunOutcome.$is("Complete")(res.finalOutcome)) {
      const byCode = new Map<
        string,
        {
          readonly kind: "accepted" | "kept";
          readonly count: number;
          readonly reason?: string;
        }
      >();

      for (const o of res.finalOutcome.outcomes) {
        VerifiedYardOutcomes.$match(o, {
          AcceptedYard: (a) =>
            byCode.set(a.yard.code, { kind: "accepted", count: a.observedCount }),
          KeptYard: (k) =>
            byCode.set(k.code, {
              kind: "kept",
              count: k.observedCount ?? 0,
              reason: k.reason,
            }),
        });
      }

      expect(byCode.get(freshCode)).toEqual({ kind: "accepted", count: 1 });
      expect(byCode.get(staleCode)).toEqual({ kind: "accepted", count: 0 });
      expect(byCode.get(emptyPriorCode)).toEqual({
        kind: "kept",
        count: 0,
        reason: "below-minimum-floor",
      });
      expect(res.vehicles.map((v) => v.vehicle.vin)).toEqual([VALID_VINS[0]]);
    }
  });

  test("holds an active Bubble yard with 0 seen cars instead of accepting empty on the Bubble tail page", async () => {
    const freshCfg = requireCustomerYard("a-a-auto-recycling");
    const freshCode = arioLocationCode(freshCfg);
    const secondBubbleId = "1790000000009x900000000000000009";
    const secondBubbleLookup = `${AUTORECYCLER_LOOKUP_PREFIX}${secondBubbleId}`;

    const res = await Effect.runPromise(
      replayRecordedRun({
        definition: AUTORECYCLER_SOURCE,
        recording: emptyRecording(),
        baseTimeMs: AS_OF,
        wrapFetch: () => async (input, init) => {
          const url = input instanceof URL ? input.href : String(input);

          if (url === `${AUTORECYCLER_BUBBLE_ORIGIN}/elasticsearch/msearch`) {
            const payload = decryptBubbleBody(String(init?.body ?? ""));
            const search = payload.searches?.[0];
            const constraints = search?.constraints ?? [];
            const hasAdded = constraints.some((c) => c.key === "added_date_date");
            const before = constraints.find((c) => c.key === "_id")?.value;

            if (hasAdded) {
              if (before === undefined) {
                return jsonResponse({
                  responses: [
                    {
                      hits: {
                        hits: [
                          {
                            _id: "9000000000002x0002",
                            _source: {
                              added_date_date: AS_OF - 2 * 86_400_000,
                              organization_custom_organization: JDM_LOOKUP,
                              vin_text: VALID_VINS[1],
                              name_text: "2018 Toyota Corolla",
                              inventory_id_text: "jdm-seed",
                            },
                          },
                          {
                            _id: "9000000000001x0001",
                            _source: {
                              added_date_date: AS_OF - 3 * 86_400_000,
                              organization_custom_organization: secondBubbleLookup,
                              vin_text: VALID_VINS[2],
                              name_text: "2019 Honda Accord",
                              inventory_id_text: "second-seed",
                            },
                          },
                        ],
                      },
                    },
                  ],
                });
              }

              return jsonResponse({ responses: [{ hits: { hits: [] } }] });
            }

            // Bubble global crawl: page 0 emits ONLY secondBubbleLookup (0 cars for JDM),
            // page 1 is the empty tail page (hits: []).
            if (before === undefined) {
              return jsonResponse({
                responses: [
                  {
                    hits: {
                      hits: [
                        {
                          _id: "8000000000001x0001",
                          _source: {
                            added_date_date: AS_OF - 3 * 86_400_000,
                            organization_custom_organization: secondBubbleLookup,
                            vin_text: VALID_VINS[2],
                            name_text: "2019 Honda Accord",
                            inventory_id_text: "second-inv-1",
                          },
                        },
                      ],
                    },
                  },
                ],
              });
            }

            return jsonResponse({ responses: [{ hits: { hits: [] } }] });
          }

          if (url === `${AUTORECYCLER_BUBBLE_ORIGIN}/elasticsearch/mget`) {
            const payload = decryptBubbleBody(String(init?.body ?? ""));
            const ids = payload.ids ?? [];

            return jsonResponse({
              docs: ids.map((id) => ({
                _id: id,
                _type: "custom.organization",
                found: true,
                _source: {
                  _id: id,
                  _type: "custom.organization",
                  name_text: id === JDM_ID ? "JDM Automotive" : "Second Bubble Yard",
                  address1_geographic_address: {
                    lat: id === JDM_ID ? 35.1 : 36.1,
                    lng: id === JDM_ID ? -80.8 : -81.8,
                    address: "100 Yard Way",
                    components: {
                      city: id === JDM_ID ? "Charlotte" : "Raleigh",
                      state: "North Carolina",
                      "state code": "NC",
                    },
                  },
                },
              })),
            });
          }

          if (url === ARIO_ORIGIN || url === `${ARIO_ORIGIN}/`) {
            return new Response('<html><script src="/assets/index-BT.js"></script></html>', {
              status: 200,
              headers: { "content-type": "text/html" },
            });
          }

          if (url === `${ARIO_ORIGIN}/assets/index-BT.js`) {
            return new Response(`"${ARIO_PUBLISHABLE_KEY}"`, {
              status: 200,
              headers: { "content-type": "application/javascript" },
            });
          }

          if (url.startsWith(`${ARIO_API_ORIGIN}/rest/v1/yards`)) {
            return arioDirectoryResponse();
          }

          if (url === `${ARIO_API_ORIGIN}/functions/v1/search-inventory`) {
            const req = decodeArioSearchReq(String(init?.body ?? "{}"));

            return jsonResponse({
              items: [
                makeArioItem({
                  id: "aa-1",
                  slug: freshCfg.slug,
                  itemRank: 1,
                  total: 1,
                  vin: VALID_VINS[0],
                  datePlaced: "2026-12-28",
                }),
              ],
              total: 1,
              yards_meta: req.yard_list.map((slug) => ({
                yard: slug,
                returned: slug === freshCfg.slug ? 1 : 0,
                total_matching: slug === freshCfg.slug ? 1 : 0,
                truncated: false,
                next_offset: 100,
              })),
            });
          }

          throw new Error(`Unexpected fetch ${url}`);
        },
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(res.finalOutcome)).toBe(true);

    if (ChunkRunOutcome.$is("Complete")(res.finalOutcome)) {
      const byCode = new Map<
        string,
        {
          readonly kind: "accepted" | "kept";
          readonly count: number;
          readonly reason?: string;
        }
      >();

      for (const o of res.finalOutcome.outcomes) {
        VerifiedYardOutcomes.$match(o, {
          AcceptedYard: (a) =>
            byCode.set(a.yard.code, { kind: "accepted", count: a.observedCount }),
          KeptYard: (k) =>
            byCode.set(k.code, {
              kind: "kept",
              count: k.observedCount ?? 0,
              reason: k.reason,
            }),
        });
      }

      expect(byCode.get(freshCode)).toEqual({ kind: "accepted", count: 1 });
      expect(byCode.get(secondBubbleLookup)).toEqual({ kind: "accepted", count: 1 });
      expect(byCode.get(JDM_LOOKUP)).toEqual({
        kind: "kept",
        count: 0,
        reason: "below-minimum-floor",
      });
      expect(res.vehicles.map((v) => v.vehicle.vin).sort()).toEqual(
        [VALID_VINS[0], VALID_VINS[2]].sort(),
      );
    }
  });

  test("retries cached page uncached when read returns plural yardGuardFailures", async () => {
    const freshCfg = requireCustomerYard("a-a-auto-recycling");
    const freshCode = arioLocationCode(freshCfg);
    let bubbleGlobalCalls = 0;

    const res = await Effect.runPromise(
      replayRecordedRun({
        definition: AUTORECYCLER_SOURCE,
        recording: emptyRecording(),
        baseTimeMs: AS_OF,
        wrapFetch: () => async (input, init) => {
          const url = input instanceof URL ? input.href : String(input);

          if (url === `${AUTORECYCLER_BUBBLE_ORIGIN}/elasticsearch/msearch`) {
            const payload = decryptBubbleBody(String(init?.body ?? ""));
            const search = payload.searches?.[0];
            const constraints = search?.constraints ?? [];
            const hasAdded = constraints.some((c) => c.key === "added_date_date");
            const before = constraints.find((c) => c.key === "_id")?.value;

            if (hasAdded) {
              if (before === undefined) {
                return jsonResponse({
                  responses: [
                    {
                      hits: {
                        hits: [
                          {
                            _id: "9000000000001x0001",
                            _source: {
                              added_date_date: AS_OF - 2 * 86_400_000,
                              organization_custom_organization: JDM_LOOKUP,
                              vin_text: VALID_VINS[1],
                              name_text: "2018 Toyota Corolla",
                              inventory_id_text: "jdm-seed",
                            },
                          },
                        ],
                      },
                    },
                  ],
                });
              }

              return jsonResponse({ responses: [{ hits: { hits: [] } }] });
            }

            // First global call simulates a stale cached empty response; uncached retry returns the car.
            if (before === undefined) {
              bubbleGlobalCalls += 1;

              if (bubbleGlobalCalls === 1) {
                return new Response(JSON.stringify({ responses: [{ hits: { hits: [] } }] }), {
                  status: 200,
                  headers: {
                    "content-type": "application/json",
                    "cf-cache-status": "HIT",
                    age: "60",
                  },
                });
              }

              return jsonResponse({
                responses: [
                  {
                    hits: {
                      hits: [
                        {
                          _id: "8000000000001x0001",
                          _source: {
                            added_date_date: AS_OF - 2 * 86_400_000,
                            organization_custom_organization: JDM_LOOKUP,
                            vin_text: VALID_VINS[1],
                            name_text: "2018 Toyota Corolla",
                            inventory_id_text: "jdm-inv-1",
                          },
                        },
                      ],
                    },
                  },
                ],
              });
            }

            return jsonResponse({ responses: [{ hits: { hits: [] } }] });
          }

          if (url === `${AUTORECYCLER_BUBBLE_ORIGIN}/elasticsearch/mget`) {
            const payload = decryptBubbleBody(String(init?.body ?? ""));
            const ids = payload.ids ?? [];

            return jsonResponse({
              docs: ids.map((id) => ({
                _id: id,
                _type: "custom.organization",
                found: true,
                _source: {
                  _id: id,
                  _type: "custom.organization",
                  name_text: "JDM Automotive",
                  address1_geographic_address: {
                    lat: 35.1,
                    lng: -80.8,
                    address: "100 Yard Way",
                    components: {
                      city: "Charlotte",
                      state: "North Carolina",
                      "state code": "NC",
                    },
                  },
                },
              })),
            });
          }

          if (url === ARIO_ORIGIN || url === `${ARIO_ORIGIN}/`) {
            return new Response('<html><script src="/assets/index-CG.js"></script></html>', {
              status: 200,
              headers: { "content-type": "text/html" },
            });
          }

          if (url === `${ARIO_ORIGIN}/assets/index-CG.js`) {
            return new Response(`"${ARIO_PUBLISHABLE_KEY}"`, {
              status: 200,
              headers: { "content-type": "application/javascript" },
            });
          }

          if (url.startsWith(`${ARIO_API_ORIGIN}/rest/v1/yards`)) {
            return arioDirectoryResponse();
          }

          if (url === `${ARIO_API_ORIGIN}/functions/v1/search-inventory`) {
            const req = decodeArioSearchReq(String(init?.body ?? "{}"));

            return jsonResponse({
              items: [
                makeArioItem({
                  id: "aa-1",
                  slug: freshCfg.slug,
                  itemRank: 1,
                  total: 1,
                  vin: VALID_VINS[0],
                  datePlaced: "2026-12-28",
                }),
              ],
              total: 1,
              yards_meta: req.yard_list.map((slug) => ({
                yard: slug,
                returned: slug === freshCfg.slug ? 1 : 0,
                total_matching: slug === freshCfg.slug ? 1 : 0,
                truncated: false,
                next_offset: 100,
              })),
            });
          }

          throw new Error(`Unexpected fetch ${url}`);
        },
      }),
    );

    expect(bubbleGlobalCalls).toBe(2);
    expect(ChunkRunOutcome.$is("Complete")(res.finalOutcome)).toBe(true);

    if (ChunkRunOutcome.$is("Complete")(res.finalOutcome)) {
      const byCode = new Map<
        string,
        { readonly kind: "accepted" | "kept"; readonly count: number }
      >();

      for (const o of res.finalOutcome.outcomes) {
        VerifiedYardOutcomes.$match(o, {
          AcceptedYard: (a) =>
            byCode.set(a.yard.code, { kind: "accepted", count: a.observedCount }),
          KeptYard: (k) => byCode.set(k.code, { kind: "kept", count: k.observedCount ?? 0 }),
        });
      }

      expect(byCode.get(freshCode)).toEqual({ kind: "accepted", count: 1 });
      expect(byCode.get(JDM_LOOKUP)).toEqual({ kind: "accepted", count: 1 });
    }
  });
});
