import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { Effect } from "effect";
import { closePypSource } from "./pyp-source-close.ts";
import { failPypClose, pypHash, type PypCheckpoint } from "./pyp-checkpoint-chain.ts";
import type { PypPublication } from "./pyp-publication.ts";

const day = "2026-11-30";
const start = Date.parse(day + "T08:00:00Z");
const codes = Array.from({ length: 20 }, (_, n) => String(1200 + n));
const bytes = (value: string) => new TextEncoder().encode(value);

function fixture(rewrite?: (link: PypCheckpoint, index: number) => PypCheckpoint) {
  const runId = randomUUID();
  const objects = new Map<string, Uint8Array>();
  const holds: string[] = [];
  const prefix = "archive/pyp/" + day + "/" + runId;

  const paths = [0, 1].map(
    (index) => "ingestion-runs/" + runId + "/pyp/chunk-" + index + ".json.gz",
  );

  const put = (kind: string, json: string) => {
    const hash = pypHash(json);
    objects.set(prefix + "/" + kind + "/" + hash, bytes(json));

    return hash;
  };

  let time = start;

  const native = (json: string) => ({
    attemptId: randomUUID(),
    receivedAt: ++time,
    bytes: Buffer.byteLength(json),
    sha256: put("bodies", json),
  });

  const directory = JSON.stringify(
    codes.map((code) => ({
      LocationCode: code,
      LocationPageURL: "",
      Name: code,
      DisplayName: code,
      Address: "",
      City: "Town",
      State: "Ohio",
      StateAbbr: "OH",
      Zip: "",
      Phone: "",
      Lat: 1,
      Lng: 2,
      Distance: 0,
      LegacyCode: "",
      Primo: "",
      Urls: {
        Store: "",
        Interchange: "",
        Inventory: "/inventory/",
        Prices: "",
        Directions: "",
        SellACar: "",
        Contact: "",
        CustomerServiceChat: null,
        CarbuyChat: null,
        Deals: "",
        Parts: "",
      },
    })),
  );

  let prior: string | null = null;
  let priorPages = 0;

  for (const [index, selected] of [
    codes.slice(0, 1),
    codes.slice(1, 2),
    codes.slice(2),
  ].entries()) {
    const dir = native(directory);

    const pages = selected.map((yard) => {
      const vehicle = {
        YardCode: yard,
        Year: "2016",
        Make: "BMW",
        Model: "3 SERIES",
        InYardDate: "",
        StockNumber: "",
        Vin: "TEST-VIN",
        Row: "1",
        Photos: [],
      };

      const json = JSON.stringify({
        Success: true,
        Errors: [],
        Messages: [],
        ResponseData: {
          Request: {
            YardCode: [yard],
            Filter: "",
            PageSize: 500,
            PageNumber: 1,
            FilterDeals: false,
          },
          Vehicles: index < 2 ? [vehicle, { ...vehicle, Row: "2" }] : [],
        },
      });

      return { yard, page: 0, body: native(json) };
    });

    const yard = selected[0] ?? "";

    // Independently reproduce the pinned ordinary Blob's ordered JSON,
    // including the first duplicate's position and chunk-level yard report.
    const canonical = {
      vin: "TEST-VIN",
      source: "pyp",
      year: 2016,
      make: "BMW",
      model: "3 SERIES",
      color: null,
      stockNumber: null,
      imageUrl: null,
      availableDate: null,
      locationCode: yard,
      locationName: yard,
      locationCity: "Town",
      state: "Ohio",
      stateAbbr: "OH",
      lat: 1,
      lng: 2,
      section: null,
      row: "1",
      space: null,
      detailsUrl: "https://www.pyp.com/inventory/2016-bmw-3-series/",
      partsUrl: null,
      pricesUrl: null,
      engine: null,
      trim: null,
      transmission: null,
    };

    const pathname = paths[index];

    const snapshot = pathname
      ? {
          pathname,
          sha256: pypHash(
            JSON.stringify({
              vehicles: [canonical],
              observedVins: [],
              yardChecks: [{ locationCode: yard, outcome: "fetched" }],
            }),
          ),
        }
      : null;

    const original: PypCheckpoint = {
      version: 1,
      source: "pyp",
      day,
      directory: dir,
      pages,
      checkpoint: {
        runId,
        sourceRunId: runId + ":pyp",
        sourceStartedAt: start,
        priorHead: prior,
        priorPages,
        pages: pages.length,
        status: index === 2 ? "complete" : "paused",
        restart: false,
        snapshot,
      },
    };

    prior = put("checkpoints", JSON.stringify(rewrite?.(original, index) ?? original));
    priorPages += pages.length;
  }

  if (!prior) throw new Error("Missing test checkpoint head.");

  const published: PypPublication = {
    workflowRunId: "wrun_fixture",
    source: "pyp",
    status: "success",
    acceptance: "accepted",
    runId,
    sourceRunId: runId + ":pyp",
    startedAt: start,
    completedAt: time + 10,
    publishedAt: time + 15,
    head: prior,
    pages: 20,
    unique: 1,
    paths,
    cursor: { source: "pyp", storeCodes: codes, storeIndex: 20, page: 0 },
    activeSlot: null,
  };

  const close = (a = published, b = a) => {
    let reads = 0;
    const vins = new Set<string>();

    return closePypSource(day, runId, {
      publication: () => Effect.succeed(reads++ ? b : a),
      read: (path) => {
        const data = objects.get(path);

        return data ? Effect.succeed(data) : Effect.fail(failPypClose("Missing fixture object."));
      },
      rememberVins: (incoming) =>
        Effect.sync(() => {
          const count = vins.size;

          for (const vin of incoming) vins.add(vin);

          return vins.size - count;
        }),
      putManifestIfAbsent: (path, json) =>
        Effect.sync(() => {
          holds.push(path);

          if (!objects.has(path)) objects.set(path, bytes(json));
        }),
    });
  };

  return { close, published, holds, objects, prefix };
}

test("closes only the winning chain, with globally deduplicated VINs, an empty last checkpoint and a cleaned ordinary snapshot suffix", async () => {
  const data = fixture();

  const result = await Effect.runPromise(
    data.close(data.published, { ...data.published, paths: [] }),
  );

  expect(result).toMatchObject({
    yards: 20,
    chunks: 3,
    pages: 20,
    raw: 4,
    vehicles: 4,
    unique: 1,
    liveGateDays: 0,
  });
  expect(data.holds).toEqual([data.prefix + "/manifest/" + result.manifestSha256]);

  const again = await Effect.runPromise(
    data.close({ ...data.published, paths: data.published.paths.slice(1) }),
  );

  expect(again.manifestSha256).toBe(result.manifestSha256);
});

test("holds missing native bytes, leaked snapshot paths, changed publication identity and incorrect source counts", async () => {
  const data = fixture();
  const row = data.published;

  for (const attempt of [
    data.close({ ...row, head: "0".repeat(64) }),
    data.close({ ...row, unique: 2 }),
    data.close({ ...row, pages: 21 }),
    data.close({ ...row, paths: ["ingestion-runs/other/pyp/chunk.json.gz"] }),
    data.close({ ...row, activeSlot: 1, paths: [] }),
    data.close({ ...row, cursor: { ...row.cursor, storeIndex: 19 } }),
    data.close(row, { ...row, head: "a".repeat(64) }),
  ])
    expect((await Effect.runPromiseExit(attempt))._tag).toBe("Failure");

  for (const path of data.objects.keys()) {
    if (path.includes("/bodies/")) {
      data.objects.set(path, bytes("{}"));
      break;
    }
  }

  expect((await Effect.runPromiseExit(data.close()))._tag).toBe("Failure");
  expect(data.holds).toEqual([]);
});

test("a rehashed chain cannot discard its empty page, change an ordinary snapshot, or skip a page boundary", async () => {
  const mutations: ((link: PypCheckpoint, i: number) => PypCheckpoint)[] = [
    (link, i) => (i === 2 ? { ...link, pages: link.pages.slice(1) } : link),
    (link, i) => (i === 2 ? { ...link, checkpoint: { ...link.checkpoint, priorPages: 4 } } : link),
    (link, i) => (i === 0 ? { ...link, checkpoint: { ...link.checkpoint, snapshot: null } } : link),
    (link, i) =>
      i === 0 && link.checkpoint.snapshot
        ? {
            ...link,
            checkpoint: {
              ...link.checkpoint,
              snapshot: { ...link.checkpoint.snapshot, sha256: "0".repeat(64) },
            },
          }
        : link,
    (link, i) =>
      i === 1 ? { ...link, directory: { ...link.directory, receivedAt: start } } : link,
  ];

  for (const mutation of mutations) {
    const data = fixture(mutation);
    expect((await Effect.runPromiseExit(data.close()))._tag).toBe("Failure");
    expect(data.holds).toEqual([]);
  }
});
