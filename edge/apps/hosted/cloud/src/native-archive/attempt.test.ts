import { expect, test } from "bun:test";
import { Effect, Exit } from "effect";
import { HttpServerRequest } from "effect/http";
import { sha256, type NativeArchive } from "./body.ts";
import type { NativeAttempt } from "./contract.ts";
import { receiveNativeAttempt } from "./ingress.ts";
import { readVerifiedNativeAttempt } from "./reader.ts";
import type { ArchiveAuthority, FinishedAttempt, StoredDocument } from "./access.ts";
import { archivePolicy } from "./policy.ts";

const directory: NativeAttempt = {
  stack: "vercel",
  source: "row52",
  day: "2026-12-01",
  runId: "26290c97-68d0-4420-83de-11f8fb14f157",
  attemptId: "1b576e5c-2704-43f4-b06b-35043aa9d75f",
  logicalKeySha256: sha256("directory:0"),
  method: "GET",
  url: "https://api.row52.com/odata/Locations/Row52.Search(postalCode='null',%20distance=0)?$filter=isPublishable%20eq%20true&$orderby=name%20asc&$count=true&$top=100&$skip=0",
  requestBodySha256: sha256(""),
  localYards: [],
};

const body = '{"value":[]}';

function fixture() {
  let document: StoredDocument | null = null;
  let finished: FinishedAttempt | null = null;
  const objects = new Map<string, Uint8Array>();

  const store: NativeArchive<never> = {
    createIfAbsent: (key, bytes) =>
      Effect.sync(() => {
        if (!objects.has(key)) objects.set(key, bytes.slice());
      }),
    readIfSize: (key, size) =>
      Effect.sync(() => {
        const bytes = objects.get(key);

        return bytes?.byteLength === size ? bytes : null;
      }),
  };

  const authority: ArchiveAuthority<never> = {
    pending: (a) => Effect.succeed(a.attemptId === directory.attemptId && !finished),
    accept: (_, r) =>
      Effect.sync(() => {
        if (finished) return false;

        if (document) return JSON.stringify(document) === JSON.stringify(r);
        document = r;

        return true;
      }),
    finished: () => Effect.succeed(finished),
  };

  const send = (headers: Record<string, string> = {}, text = body) => {
    const raw = new Request("https://example.test", {
      method: "POST",
      body: text,
      headers: {
        "content-type": "application/json; charset=utf-8",
        "x-native-day": directory.day,
        "x-native-method": "GET",
        "x-native-yards": "",
        "x-native-status": "200",
        "x-native-run": directory.runId,
        "x-native-target": directory.url,
        "x-native-target-sha256": sha256(directory.url),
        "x-native-request-sha256": directory.requestBodySha256,
        "x-native-logical-sha256": directory.logicalKeySha256,
        "x-native-sha256": sha256(text),
        ...headers,
      },
    });

    return Effect.runPromise(
      receiveNativeAttempt(
        HttpServerRequest.fromWeb(raw),
        directory.source,
        directory.attemptId,
        authority,
        store,
      ),
    );
  };

  const finish = (status: number) => {
    finished = {
      status,
      document,
      admittedAt: "2026-12-01T00:00:00Z",
      finishedAt: "2026-12-01T00:00:01Z",
    };
  };

  const read = (a = directory) =>
    Effect.runPromiseExit(readVerifiedNativeAttempt(a, authority, store));

  return { send, read, finish, objects };
}

test("an immutable successful upload becomes readable only after the authoritative matching finish", async () => {
  const f = fixture();
  expect(Exit.isFailure(await f.read())).toBe(true);
  expect((await f.send()).headers.etag).toBe('"' + sha256(body) + '"');
  expect((await f.send()).status).toBe(204);
  expect((await f.send({}, '{"value":[0]}')).status).toBe(409);
  expect(Exit.isFailure(await f.read())).toBe(true);
  f.finish(200);
  expect((await f.send()).status).toBe(409);
  const result = await f.read();
  expect(
    Exit.isSuccess(result) &&
      result.value.kind === "document" &&
      new TextDecoder().decode(result.value.bytes),
  ).toBe(body);

  for (const [key, value] of f.objects) f.objects.set(key, new Uint8Array(value.byteLength));
  expect(Exit.isFailure(await f.read())).toBe(true);
});

test("digest, media, destination, yard set, outcome and declared length all fence archives", async () => {
  const f = fixture();

  for (const h of [
    { "x-native-sha256": sha256("different") },
    { "x-native-request-sha256": sha256("different") },
    { "x-native-target-sha256": sha256("different") },
    { "x-native-day": "2026-02-30" },
    { "x-native-status": "403" },
    { "content-type": "text/html" },
    { "x-native-yards": "1,2" },
    {
      "x-native-target": "https://example.test/",
      "x-native-target-sha256": sha256("https://example.test/"),
    },
    { "content-length": "8388609" },
  ])
    expect((await f.send(h)).status).toBeGreaterThanOrEqual(400);
  expect(f.objects.size).toBe(0);
  expect((await f.send()).status).toBe(204);
  f.finish(403);
  expect(Exit.isFailure(await f.read())).toBe(true);
});

test("optional missing PAP enrichment has a status witness and no invented body", async () => {
  const f = fixture();
  f.finish(404);

  const a: NativeAttempt = {
    ...directory,
    source: "pullapart",
    localYards: ["7"],
    url: "https://inventoryservice.pullapart.com/VehicleExtendedInfo/7/8/9",
  };

  const observed = await f.read(a);
  expect(Exit.isSuccess(observed) && observed.value.kind).toBe("negative");
  expect(Exit.isFailure(await f.read())).toBe(true);
  expect(archivePolicy({ ...a, url: a.url.replace("/7/", "/6/") })).toBeNull();
});

test("Row52 archive requires all actual local locations and the original narrow query shape", () => {
  const filter = "isActive eq true and (locationId eq 99 or locationId eq 3)";

  const q = new URLSearchParams({
    $skip: "0",
    $top: "1000",
    $orderby: "dateAdded desc",
    $count: "true",
    $filter: filter,
    $expand: "model($expand=make),location($expand=state),images",
  });

  const a = {
    ...directory,
    localYards: ["3", "99"],
    url: "https://api.row52.com/odata/Vehicles?" + q.toString(),
  };

  expect(archivePolicy(a)?.limit).toBe(8388608);
  expect(archivePolicy({ ...a, localYards: ["99"] })).toBeNull();
  expect(archivePolicy({ ...a, url: a.url + "&$select=private" })).toBeNull();
});

test("AutoRecycler binds exact directory, grouped ranks and legacy lookup shapes while leaving bootstrap bytes private", () => {
  const base = { ...directory, source: "autorecycler" as const };
  const api = "https://zqfzqcyteuemzbnwtmcr.supabase.co";
  const legacy = "1348695171700984260__LOOKUP__123x45";
  const yard = "ario:26034db1-eadd-41b2-9aa3-99c376d13709";

  const ranks: NativeAttempt = {
    ...base,
    method: "POST",
    requestBodySha256: sha256("body"),
    url: api + "/functions/v1/search-inventory",
    localYards: [legacy, yard],
  };

  expect(archivePolicy(ranks)?.limit).toBe(16 * 1024 * 1024);
  expect(archivePolicy({ ...ranks, localYards: [] })).toBeNull();
  expect(archivePolicy({ ...ranks, url: ranks.url + "?other=1" })).toBeNull();
  expect(
    archivePolicy({
      ...base,
      url:
        api +
        "/rest/v1/yards?select=id,slug,display_name,organization_id,address,city,state,website_url,phone,data&customer_facing_visible=eq.true",
    })?.retain,
  ).toBe(true);
  expect(
    archivePolicy({
      ...ranks,
      url: "https://app.autorecycler.io/elasticsearch/mget",
      localYards: [legacy],
    })?.retain,
  ).toBe(true);
  expect(
    archivePolicy({
      ...ranks,
      url: "https://app.autorecycler.io/elasticsearch/mget",
      localYards: [yard],
    }),
  ).toBeNull();
  expect(
    archivePolicy({ ...base, url: "https://ario.autorecycler.io/assets/index-fixture.js" })?.retain,
  ).toBe(false);
});

test("a finished legacy Chesterfield catalog remains replayable by its original target", async () => {
  const attempt: NativeAttempt = {
    ...directory,
    source: "chesterfield",
    method: "POST",
    url: "https://chesterfieldauto.com/search-our-inventory-by-location",
    requestBodySha256: sha256("form"),
  };

  const bytes = new TextEncoder().encode("<table></table>");

  const receipt = {
    status: 200,
    contentType: "text/html",
    sha256: sha256(bytes),
    bytes: bytes.length,
  };

  const authority: ArchiveAuthority<never> = {
    pending: () => Effect.succeed(false),
    accept: () => Effect.succeed(false),
    finished: () =>
      Effect.succeed({
        status: 200,
        admittedAt: "2026-12-01T00:00:00Z",
        finishedAt: "2026-12-01T00:00:01Z",
        document: receipt,
      }),
  };

  expect(archivePolicy(attempt)).toBeNull();

  const read = await Effect.runPromise(
    readVerifiedNativeAttempt(attempt, authority, { readIfSize: () => Effect.succeed(bytes) }),
  );

  expect(read.kind).toBe("document");
});

test("Army accepts only the Cloudflare catalog for Lima and replays its run-scoped body", async () => {
  const url = "https://armysauto.com/self-service-inventory/";

  const army: NativeAttempt = {
    ...directory,
    source: "army",
    stack: "cloudflare",
    url,
    localYards: ["lima"],
  };

  expect(archivePolicy(army)?.retain).toBe(true);
  expect(archivePolicy({ ...army, stack: "vercel" })).toBeNull();
  expect(archivePolicy({ ...army, method: "POST" })).toBeNull();
  expect(archivePolicy({ ...army, url: url + "?page=1" })).toBeNull();
  expect(archivePolicy({ ...army, localYards: [] })).toBeNull();

  const bytes = new TextEncoder().encode("<html>catalog</html>");
  const hash = sha256(bytes);
  const expected = `archive/army/${army.day}/${army.runId}/document/${hash}`;

  const result = await Effect.runPromise(
    readVerifiedNativeAttempt(
      army,
      {
        pending: () => Effect.succeed(false),
        accept: () => Effect.succeed(false),
        finished: () =>
          Effect.succeed({
            admittedAt: army.day + "T07:00:00Z",
            finishedAt: army.day + "T07:00:01Z",
            status: 200,
            document: { status: 200, bytes: bytes.length, sha256: hash, contentType: "text/html" },
          }),
      },
      {
        readIfSize: (key, size) =>
          Effect.succeed(key === expected && size === bytes.length ? bytes : null),
      },
    ),
  );

  expect(result.kind === "document" && result.bytes).toEqual(bytes);
});
