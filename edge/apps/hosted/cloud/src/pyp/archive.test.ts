import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { Effect, Schema } from "effect";
import { expectedPypWorker } from "../../../../../packages/oracles/src/pyp-worker-witness.ts";
import { PypDailyError, runPypDaily, PypDayManifest } from "@junkyard-index/crawlers/pyp-daily";
import { replayPypArchive, type PypArchiveStore } from "./archive.ts";

const hash = (text: string) => createHash("sha256").update(text).digest("hex");
const day = "2026-11-30";
const runId = "03d5bf69-8a19-488a-8ed7-e65b0245a0b3";
const instance = "pyp-" + day + "-" + runId;
const archive = "archive/pyp/" + day + "/" + runId;
const prefix = "staging/pyp/" + day + "/" + runId;
const final = prefix + "/result.json";
const startedAt = Date.parse(day + "T01:00:00Z");

function setup() {
  const objects = new Map<string, string>();
  const keysWritten: string[] = [];

  const store: PypArchiveStore = {
    read: (key, maxBytes) =>
      Effect.gen(function* () {
        const text = objects.get(key);

        if (text === undefined || Buffer.byteLength(text) > maxBytes)
          return yield* new PypDailyError({ message: "Missing or oversized " + key });

        return new TextEncoder().encode(text);
      }),
    create: (key, body) =>
      Effect.sync(() => {
        if (objects.has(key)) return false;
        objects.set(key, body);
        keysWritten.push(key);

        return true;
      }),
  };

  let sequence = 0;

  function body(raw: string) {
    const sha256 = hash(raw);
    const ordinal = ++sequence;
    objects.set(archive + "/bodies/" + sha256, raw);

    return {
      sha256,
      bytes: Buffer.byteLength(raw),
      receivedAt: startedAt + ordinal,
      attemptId: "00000000-0000-4000-8000-" + ordinal.toString().padStart(12, "0"),
    };
  }

  const locations = Array.from({ length: 20 }, (_, i) => {
    const code = String(1200 + i);

    return {
      LocationCode: code,
      LocationPageURL: "",
      Name: "PYP " + code,
      DisplayName: "Yard " + code,
      Address: "1 Main Street",
      City: "Riverside",
      State: "California",
      StateAbbr: "CA",
      Zip: "92509",
      Phone: "951-555-0199",
      Lat: 34,
      Lng: -117,
      Distance: 0,
      LegacyCode: "",
      Primo: "",
      Urls: {
        Store: "",
        Interchange: "",
        Inventory: "",
        Prices: "",
        Directions: "",
        SellACar: "",
        Contact: "",
        CustomerServiceChat: null,
        CarbuyChat: null,
        Deals: "",
        Parts: "",
      },
    };
  });

  function chunk(selected: typeof locations) {
    const directory = body(JSON.stringify(locations));

    const pages = selected.map(({ LocationCode: yard }) => ({
      yard,
      page: 0,
      body: body(
        JSON.stringify({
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
            Vehicles: [
              {
                YardCode: yard,
                Year: "2004",
                Make: "Honda",
                Model: "Civic",
                InYardDate: "2026-11-30T00:00:00Z",
                StockNumber: yard + "-01",
                Vin: "JHMES96644S02" + yard,
                Photos: [],
              },
            ],
          },
        }),
      ),
    }));

    return { directory, pages };
  }

  const chunks = [chunk(locations.slice(0, 10)), chunk(locations.slice(10))];

  const manifest = {
    version: 1,
    source: "pyp",
    day,
    runId,
    startedAt,
    closedAt: startedAt + 100,
    chunks,
  };

  function pin(raw: string) {
    const manifestSha256 = hash(raw);
    objects.set(archive + "/manifest/" + manifestSha256, raw);

    return { day, runId, manifestSha256 };
  }

  const input = pin(JSON.stringify(manifest));

  type Saved = Effect.Success<Parameters<Parameters<typeof replayPypArchive>[3]>[1]>;

  const steps = new Map<string, Saved>();

  const step: Parameters<typeof replayPypArchive>[3] = (key, work) =>
    Effect.gen(function* () {
      const saved = steps.get(key);

      if (saved) return saved;
      const result = yield* work;
      steps.set(key, result);

      return result;
    });

  const run = (params = input, id = instance) => replayPypArchive(params, id, store, step);

  return { objects, keysWritten, manifest, steps, pin, input, run, store };
}

test("stages all canonical pages and complete yard metadata, then seals a retry-stable result", async () => {
  const data = setup();
  const first = await Effect.runPromise(data.run());
  expect(first).toMatchObject({
    pages: 20,
    chunks: 2,
    yards: 20,
    vehicles: 20,
    liveGateDays: 0,
    result: { key: final },
  });
  expect(data.keysWritten[0]).toBe(prefix + "/manifest-claim.json");
  expect(data.keysWritten.at(-1)).toBe(final);
  const yards = data.objects.get(prefix + "/yards/0.json");
  expect(yards).toContain("1 Main Street");
  expect(yards).toContain("Riverside");
  expect(data.objects.get(prefix + "/pages/0.json")).toContain("1200-01");
  expect(data.objects.get(final)).toContain(hash(yards ?? ""));
  const writes = data.keysWritten.length;
  expect(await Effect.runPromise(data.run())).toEqual(first);
  expect(data.keysWritten.length).toBe(writes);
});

test("an interrupted run can resume from verified pages, and a different manifest cannot reuse its cache", async () => {
  const data = setup();
  const tail = data.manifest.chunks.at(-1)?.pages.at(-1)?.body;

  if (!tail) throw new Error("Missing fixture tail.");
  const key = archive + "/bodies/" + tail.sha256;
  const body = data.objects.get(key);

  if (!body) throw new Error("Missing fixture bytes.");
  data.objects.delete(key);
  await Effect.runPromise(Effect.flip(data.run()));
  expect(data.steps.size).toBe(19);
  expect(data.objects.has(final)).toBe(false);
  const other = data.pin(JSON.stringify({ ...data.manifest, closedAt: startedAt + 200 }));
  const blocked = await Effect.runPromise(Effect.flip(data.run(other)));
  expect(blocked.message).toContain("manifest-claim");
  expect(data.objects.has(final)).toBe(false);
  data.objects.set(key, body);
  await Effect.runPromise(data.run());
  expect(data.objects.has(final)).toBe(true);
});

test("rejects corrupt canonical objects on cached replay and conflicting writes instead of sealing them", async () => {
  const data = setup();
  const key = prefix + "/pages/0.json";
  await Effect.runPromise(data.run());
  data.objects.delete(final);
  data.objects.set(key, "[]");
  const cached = await Effect.runPromise(Effect.flip(data.run()));
  expect(cached.message).toContain(key);
  expect(data.objects.has(final)).toBe(false);
  data.steps.clear();
  const fresh = await Effect.runPromise(Effect.flip(data.run()));
  expect(fresh.message).toContain(key);
  expect(data.objects.get(key)).toBe("[]");
  expect(data.objects.has(final)).toBe(false);
});

test("a checkpoint for a different staged page cannot close an interrupted run", async () => {
  const data = setup();
  await Effect.runPromise(data.run());
  data.objects.delete(final);
  const sibling = data.steps.get("pyp-page-1");

  if (!sibling) throw new Error("Missing synthetic page checkpoint.");
  data.steps.set("pyp-page-0", sibling);
  const error = await Effect.runPromise(Effect.flip(data.run()));
  expect(error.message).toContain("different source page");
  expect(data.objects.has(final)).toBe(false);
});

test("wrong instance, source day, manifest digest or claim cannot create a staged result", async () => {
  const data = setup();
  await Effect.runPromise(Effect.flip(data.run(data.input, "wrong")));
  await Effect.runPromise(
    Effect.flip(data.run(data.pin(JSON.stringify({ ...data.manifest, day: "2026-11-29" })))),
  );
  data.objects.set(archive + "/manifest/" + data.input.manifestSha256, "{}");
  await Effect.runPromise(Effect.flip(data.run()));
  expect(data.keysWritten).toEqual([]);
});

test("ordinary replay predicts the byte-exact deployed result and page references", async () => {
  const data = setup();
  const manifest = Schema.decodeUnknownSync(PypDayManifest)(data.manifest);
  const witness = expectedPypWorker(manifest, data.input.manifestSha256);

  const summary = await Effect.runPromise(
    runPypDaily(manifest, {
      read: (ref) => data.store.read(archive + "/bodies/" + ref.sha256, ref.bytes),
      stageYards: (index, yards) => Effect.sync(() => witness.directory(index, yards)),
      stagePage: (ordinal, yard, page, rows, raw) =>
        Effect.sync(() => witness.page(ordinal, yard, page, raw, rows)),
      step: (_index, work) => work,
    }),
  );

  const deployed = await Effect.runPromise(data.run());
  expect(witness.finish(summary).result).toEqual(deployed.result);
});
