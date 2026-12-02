import { HOLLANDER_YARDS } from "@junkyard-index/crawlers/hollander-yards";
import { collectHollanderPage } from "@junkyard-index/crawlers/hollander-page";
import { expect, test } from "bun:test";
import { Effect, Exit } from "effect";
import { HttpServerRequest } from "effect/http";
import { sha256 } from "./body.ts";
import { provenance, type NativeAttempt } from "./contract.ts";
import { readObservedAttempt, type Observation, type ObservationStore } from "./observation.ts";
import { archivePolicy } from "./policy.ts";
import { receiveObservedAttempt } from "./passive.ts";

const catalog: NativeAttempt = {
  stack: "vercel",
  source: "chesterfield",
  day: "2026-12-02",
  runId: crypto.randomUUID(),
  attemptId: crypto.randomUUID(),
  logicalKeySha256: sha256("catalog:1:2"),
  method: "POST",
  url: "https://chesterfieldauto.com/search-our-inventory-by-location?SelectedMake.Id=298",
  requestBodySha256: sha256("form-with-rotating-test-token"),
  localYards: [],
};

const epoch = Date.parse("2026-12-02T01:00:00Z");

const signed = (pur: string) =>
  Buffer.from(JSON.stringify({ _rails: { message: "fixture", pur } })).toString("base64url") +
  "--" +
  "a".repeat(40);

const photoUrl =
  "https://api.yardsmartapp.com/rails/active_storage/representations/redirect/" +
  signed("blob_id") +
  "/" +
  signed("variation") +
  "/test.png";

const nextUrl = "https://cap-uploads-production.s3.amazonaws.com/fixture?signature=private-test";
const stock = "123456789012";

const html =
  "<html><table><thead><tr>" +
  ["Pics", "Store", "Make", "Model", "Year", "Color", "Body", "Engine", "Yard Row", "Set"]
    .map((i) => "<th>" + i + "</th>")
    .join("") +
  "</tr></thead><tbody><tr>" +
  [
    '<button data-target="#fixture">show</button>',
    "Fort Lee",
    "Ford",
    "Focus",
    "2010",
    "Red",
    "sedan",
    "gas",
    "1",
    "1/1/2026",
  ]
    .map((i) => "<td>" + i + "</td>")
    .join("") +
  '</tr></tbody></table><div class="modal" id="fixture"><h5 class="modal-title">Images for Stock# ' +
  stock +
  '</h5><img class="yard-veh-img" src="' +
  photoUrl +
  '"></div></html>';

const image = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jxZkAAAAASUVORK5CYII=",
  "base64",
);

const donor = {
  yard: "Fort Lee",
  stock,
  catalogAttemptId: catalog.attemptId,
  catalogSha256: sha256(html),
  originalTargetSha256: sha256(photoUrl),
};

function fixture() {
  const rows = new Map<string, Observation>(),
    objects = new Map<string, Uint8Array>();

  const store: ObservationStore<never> = {
    find: (id) => Effect.succeed(rows.get(id) ?? null),
    save: (value) =>
      Effect.sync(() => {
        const old = rows.get(value.identity.attemptId);

        if (old) return JSON.stringify(old) === JSON.stringify(value);
        rows.set(value.identity.attemptId, value);

        return true;
      }),
  };

  const archive = {
    createIfAbsent: (key: string, bytes: Uint8Array) =>
      Effect.sync(() => {
        if (!objects.has(key)) objects.set(key, bytes);
      }),
    readIfSize: (key: string, size: number) =>
      Effect.sync(() => {
        const b = objects.get(key);

        return b?.length === size ? b : null;
      }),
  };

  const send = (
    a: NativeAttempt,
    body: string | Uint8Array,
    contentType: string,
    status: number,
    more: Record<string, string> = {},
  ) => {
    const raw = new Request("https://receiver.invalid", {
      method: "POST",
      body: body instanceof Uint8Array ? new Uint8Array(body) : body,
      headers: {
        "content-type": contentType,
        "x-native-day": a.day,
        "x-native-run": a.runId,
        "x-native-method": a.method,
        "x-native-logical-sha256": a.logicalKeySha256,
        "x-native-yards": a.localYards.join(","),
        "x-native-target": a.url,
        "x-native-target-sha256": sha256(a.url),
        "x-native-request-sha256": a.requestBodySha256,
        "x-native-sha256": sha256(body),
        "x-native-status": String(status),
        "x-native-sent-at": String(epoch),
        "x-native-received-at": String(epoch),
        "x-native-finished-at": String(epoch),
        ...more,
      },
    });

    return Effect.runPromise(
      receiveObservedAttempt(HttpServerRequest.fromWeb(raw), a.source, a.attemptId, store, archive),
    );
  };

  return {
    rows,
    objects,
    send,
    read: (a: NativeAttempt) =>
      Effect.runPromiseExit(readObservedAttempt(provenance(a), store, archive)),
  };
}

test("archives only the exact catalog request sent for a selected make", async () => {
  const f = fixture();
  const base = "https://chesterfieldauto.com/search-our-inventory-by-location";

  for (const method of ["GET", "POST"] as const) {
    const request = {
      ...catalog,
      method,
      requestBodySha256: method === "GET" ? sha256("") : catalog.requestBodySha256,
    };

    for (const query of [
      "",
      "?",
      "?SelectedMake.Id=0",
      "?SelectedMake.Id=000298",
      "?SelectedMake.Id=1000000",
      "?SelectedMake.Id=%32%39%38",
      "?SelectedMake%2EId=298",
      "?selectedmake.id=298",
      "?SelectedMake.Id=298&SelectedMake.Id=298",
      "?SelectedMake.Id=298&sort=1",
      "?SelectedMake.Id=298&",
    ]) {
      expect((await f.send({ ...request, url: base + query }, html, "text/html", 200)).status).toBe(
        415,
      );
    }

    for (const make of ["1", "287", "298", "999999"]) {
      const attempt = {
        ...request,
        attemptId: crypto.randomUUID(),
        url: base + "?SelectedMake.Id=" + make,
      };

      expect((await f.send(attempt, html, "text/html", 200)).status).toBe(204);
      expect(Exit.isSuccess(await f.read(attempt))).toBe(true);
      expect(Exit.isFailure(await f.read({ ...attempt, requestBodySha256: sha256("other") }))).toBe(
        true,
      );
    }
  }
});

test("a photo requires its own run's authenticated catalog POST as parent", async () => {
  const f = fixture();

  const photo: NativeAttempt = {
    ...catalog,
    method: "GET",
    url: photoUrl,
    localYards: ["Fort Lee"],
    requestBodySha256: sha256(""),
    attemptId: crypto.randomUUID(),
  };

  const headers = {
    "x-native-donor": JSON.stringify(donor),
    "x-native-decoded-sha256": sha256(image),
  };

  expect((await f.send(photo, image, "image/png", 200, headers)).status).toBe(415);

  for (const parent of [
    { ...catalog, method: "GET" as const, requestBodySha256: sha256("") },
    {
      ...catalog,
      method: "GET" as const,
      url: "https://chesterfieldauto.com/newest-cars",
      requestBodySha256: sha256(""),
    },
    { ...catalog, runId: crypto.randomUUID() },
  ]) {
    const attempt = { ...parent, attemptId: crypto.randomUUID() };
    expect((await f.send(attempt, html, "text/html", 200)).status).toBe(204);
    expect(
      (
        await f.send(photo, image, "image/png", 200, {
          ...headers,
          "x-native-donor": JSON.stringify({ ...donor, catalogAttemptId: attempt.attemptId }),
        })
      ).status,
    ).toBe(415);
  }

  expect((await f.send(catalog, html, "text/html", 200)).status).toBe(204);
  const parent = f.rows.get(catalog.attemptId);

  if (!parent || parent.witness.outcome.kind !== "document")
    throw new Error("Missing fixture catalog");

  const legacy = {
    ...parent,
    witness: {
      ...parent.witness,
      outcome: {
        kind: "document" as const,
        status: 200 as const,
        contentType: "text/html",
        sha256: sha256(html),
        size: Buffer.byteLength(html),
      },
    },
  };

  f.rows.set(catalog.attemptId, legacy);
  expect(Exit.isSuccess(await f.read(catalog))).toBe(true);
  expect((await f.send(photo, image, "image/png", 200, headers)).status).toBe(415);

  for (const identity of [
    { ...parent.identity, targetSha256: sha256("other") },
    { ...parent.identity, attemptId: crypto.randomUUID() },
    { ...parent.identity, source: "pullapart" as const },
  ]) {
    f.rows.set(catalog.attemptId, { ...parent, identity });
    expect((await f.send(photo, image, "image/png", 200, headers)).status).toBe(415);
  }

  f.rows.set(catalog.attemptId, parent);
  expect((await f.send(photo, image, "image/png", 200, headers)).status).toBe(204);
});

test("binds each physical redirect to the catalog donor, previous Location, run and terminal decoded bytes", async () => {
  for (const status of [301, 302, 303, 307, 308]) {
    const f = fixture();
    expect((await f.send(catalog, html, "text/html", 200)).status).toBe(204);

    const first: NativeAttempt = {
      ...catalog,
      url: photoUrl,
      method: "GET",
      localYards: ["Fort Lee"],
      requestBodySha256: sha256(""),
      attemptId: crypto.randomUUID(),
    };

    const h = { "x-native-donor": JSON.stringify(donor), "x-native-location": nextUrl };
    expect(
      (
        await f.send(first, "", "application/octet-stream", status, {
          ...h,
          "x-native-donor": JSON.stringify({ ...donor, stock: "123456789011" }),
        })
      ).status,
    ).toBe(415);
    expect(
      (
        await f.send(first, "", "application/octet-stream", status, {
          ...h,
          "x-native-location": "https://other.invalid/",
        })
      ).status,
    ).toBe(400);
    expect((await f.send(first, "", "application/octet-stream", status, h)).status).toBe(204);
    const terminal = { ...first, attemptId: crypto.randomUUID(), url: nextUrl };

    const th = {
      "x-native-donor": JSON.stringify(donor),
      "x-native-redirect-from": first.attemptId,
      "x-native-decoded-sha256": sha256(image),
    };

    expect(
      (await f.send({ ...terminal, url: nextUrl + "x" }, image, "image/png", 200, th)).status,
    ).toBe(415);
    expect(
      (await f.send({ ...terminal, runId: crypto.randomUUID() }, image, "image/png", 200, th))
        .status,
    ).toBe(415);
    expect((await f.send(terminal, image, "image/jpeg", 200, th)).status).toBe(400);
    expect(
      (await f.send(terminal, image, "image/png", 200, { ...th, "content-length": "4000001" }))
        .status,
    ).toBe(413);
    expect((await f.send(terminal, image, "image/png", 200, th)).status).toBe(204);
    expect((await f.send(terminal, image, "image/png", 200, th)).status).toBe(204);
    const read = await f.read(terminal);
    expect(Exit.isSuccess(read) && read.value.kind === "photo" && read.value.hop).toBe(2);
    expect(JSON.stringify([...f.rows.values()])).not.toContain("signature=private-test");
    expect(f.objects.size).toBe(2);
    expect(Exit.isFailure(await f.read({ ...terminal, logicalKeySha256: sha256("other") }))).toBe(
      true,
    );
  }
});

test("Ario bootstrap retains only an observed digest; optional PAP misses retain the complete identity", async () => {
  const f = fixture();

  const bundle: NativeAttempt = {
    ...catalog,
    source: "autorecycler",
    method: "GET",
    requestBodySha256: sha256(""),
    url: "https://ario.autorecycler.io/assets/index-synthetic.js",
  };

  expect(
    (
      await f.send(bundle, "", "text/javascript", 200, {
        "x-native-size": "12",
        "x-native-sha256": sha256("private code"),
      })
    ).status,
  ).toBe(204);

  const optional: NativeAttempt = {
    ...bundle,
    attemptId: crypto.randomUUID(),
    source: "pullapart",
    url: "https://inventoryservice.pullapart.com/VehicleExtendedInfo/7/1/2",
    localYards: ["7"],
  };

  expect((await f.send(optional, "", "application/octet-stream", 404)).status).toBe(204);
  const read = await f.read(optional);
  expect(Exit.isSuccess(read) && read.value).toMatchObject({
    ...provenance(optional),
    kind: "negative",
    status: 404,
    retainedBytes: 0,
  });
  expect(f.objects.size).toBe(0);
});

test("a relative Location binds its resolved target and the fourth physical send ends the chain", async () => {
  const f = fixture();
  await f.send(catalog, html, "text/html", 200);

  let attempt: NativeAttempt = {
    ...catalog,
    url: photoUrl,
    method: "GET",
    localYards: ["Fort Lee"],
    requestBodySha256: sha256(""),
    attemptId: crypto.randomUUID(),
  };

  let previous: string | undefined;

  for (let hop = 1; hop <= 5; hop++) {
    const headers = {
      "x-native-donor": JSON.stringify(donor),
      "x-native-location": hop === 1 ? nextUrl : "?signature=private-" + hop,
    };

    const res = await f.send(
      attempt,
      "",
      "application/octet-stream",
      307,
      previous ? { ...headers, "x-native-redirect-from": previous } : headers,
    );

    expect(res.status).toBe(hop <= 4 ? 204 : 415);
    previous = attempt.attemptId;
    attempt = {
      ...attempt,
      attemptId: crypto.randomUUID(),
      url: new URL(headers["x-native-location"] ?? "", attempt.url).href,
    };
  }

  expect(f.rows.size).toBe(5);
  expect(f.objects.size).toBe(1);
});

test("limits catalog retention by actual bytes and excludes noncanonical operator scopes, challenges and ranged responses", async () => {
  const f = fixture();
  expect(
    (await f.send(catalog, html, "text/html", 200, { "x-native-yards": "Richmond" })).status,
  ).toBe(415);
  expect(
    (await f.send(catalog, html, "text/html", 200, { "content-range": "bytes 0-1/3" })).status,
  ).toBe(400);
  expect(
    (await f.send(catalog, html, "text/html", 200, { "cf-mitigated": "challenge" })).status,
  ).toBe(400);
  expect((await f.send(catalog, "x".repeat(8_000_001), "text/html", 200)).status).toBe(413);

  const newest = {
    ...catalog,
    method: "GET" as const,
    requestBodySha256: sha256(""),
    url: "https://chesterfieldauto.com/newest-cars",
  };

  expect((await f.send(newest, html, "text/html", 200)).status).toBe(204);
  expect(f.objects.size).toBe(1);
});

test("replays each winning Hollander card POST only for its own tenant and phase", async () => {
  const [yard, other] = HOLLANDER_YARDS;
  const f = fixture();
  const form = sha256("hdnChangeDisplay=card");
  const raw = `<html><a class="hpdcLogo">${yard.logo}</a><p>Showing 1 Vehicles in Inventory</p><div class="individualPartHolder"><span>&#39;17 Ford Focus</span><li>VIN 00000000200000001</li><li>Stock# XYZ</li><a href="/VehicleDealerShowParts/${yard.tenant}/1">parts</a></div></html>`;

  const post: NativeAttempt = {
    ...catalog,
    source: "hollanderstores",
    url: yard.websiteUrl + "VehicleDealerSearch",
    localYards: [yard.code],
    requestBodySha256: form,
    logicalKeySha256: sha256(JSON.stringify(["hollanderstores", "opening", yard.code, 1])),
  };

  for (const invalid of [
    { ...post, url: other.websiteUrl + "VehicleDealerSearch" },
    { ...post, url: post.url + "?page=1" },
    { ...post, localYards: [] },
    { ...post, localYards: [yard.code, other.code].sort() },
    { ...post, requestBodySha256: sha256("hdnChangeDisplay=list") },
    { ...post, logicalKeySha256: sha256("unrelated operation") },
  ])
    expect((await f.send(invalid, raw, "text/html", 200)).status).toBe(415);

  expect((await f.send(post, raw, "text/html", 200, { "content-length": "16777217" })).status).toBe(
    413,
  );
  expect((await f.send(post, raw, "text/html", 200)).status).toBe(204);
  expect((await f.send(post, raw, "text/html", 200)).status).toBe(204);

  const closing = {
    ...post,
    logicalKeySha256: sha256(JSON.stringify(["hollanderstores", "closing", yard.code, 1])),
  };

  expect(Exit.isFailure(await f.read(closing))).toBe(true);
  expect((await f.send(closing, raw, "text/html", 200)).status).toBe(409);
  const separate = { ...closing, attemptId: crypto.randomUUID() };
  expect((await f.send(separate, raw, "text/html", 200)).status).toBe(204);

  for (const attempt of [post, separate]) {
    const saved = await f.read(attempt);

    if (!Exit.isSuccess(saved) || saved.value.kind !== "document")
      throw new Error("Missing original card response");
    const bytes = saved.value.bytes;

    const page = await Effect.runPromise(
      collectHollanderPage(yard, async () =>
        new TextDecoder("utf-8", { fatal: true }).decode(bytes),
      ),
    );

    expect(page.rows.map((r) => [r.stock, r.vin, r.model])).toEqual([
      ["XYZ", "00000000200000001", "Focus"],
    ]);
  }

  expect(f.objects.size).toBe(2);
});

test("records a single legacy yard's website search digest and timing without storing the response", async () => {
  const f = fixture();
  const yard = "1348695171700984260__LOOKUP__123x45";

  const attempt: NativeAttempt = {
    ...catalog,
    source: "autorecycler",
    url: "https://app.autorecycler.io/elasticsearch/msearch",
    localYards: [yard],
  };

  const body = '{"responses":[{"hits":{"hits":[]}}]}';
  const h = { "x-native-sha256": sha256(body), "x-native-size": String(body.length) };
  expect(archivePolicy(attempt)).toBeNull();
  expect(archivePolicy(attempt, "replay")).toBeNull();
  expect(archivePolicy({ ...attempt, localYards: [] }, "observe")?.retain).toBe(true);

  for (const invalid of [
    { ...attempt, localYards: [yard, yard + "6"] },
    { ...attempt, localYards: ["ario:26034db1-eadd-41b2-9aa3-99c376d13709"] },
    { ...attempt, requestBodySha256: sha256("") },
    { ...attempt, url: attempt.url + "?x=1" },
  ])
    expect((await f.send(invalid, "", "application/json", 200, h)).status).toBe(415);

  expect((await f.send(attempt, body, "application/json", 200, h)).status).toBe(400);
  expect((await f.send(attempt, "", "application/json", 200, h)).status).toBe(204);
  expect((await f.send(attempt, "", "application/json", 200, h)).status).toBe(204);
  const read = await f.read(attempt);
  expect(Exit.isSuccess(read) && read.value).toMatchObject({
    ...provenance(attempt),
    kind: "observation",
    status: 200,
    sha256: sha256(body),
    size: body.length,
    sentAt: epoch,
    receivedAt: epoch,
    finishedAt: epoch,
  });
  expect(f.objects.size).toBe(0);
});

test("records only the canonical single-yard legacy details bootstrap as metadata", async () => {
  const f = fixture();
  const yard = "1348695171700984260__LOOKUP__123x45";
  const base = "https://app.autorecycler.io/api/1.1/init/data?location=";
  const page = "https://app.autorecycler.io/details/123x456";

  const attempt: NativeAttempt = {
    ...catalog,
    source: "autorecycler",
    method: "GET",
    requestBodySha256: sha256(""),
    url: base + encodeURIComponent(page),
    localYards: [yard],
  };

  const body = '[{"type":"custom.organization"}]';
  const h = { "x-native-sha256": sha256(body), "x-native-size": String(body.length) };
  expect(archivePolicy(attempt)).toBeNull();
  expect(archivePolicy(attempt, "replay")).toBeNull();

  for (const invalid of [
    { ...attempt, method: "POST" as const },
    { ...attempt, localYards: [] },
    { ...attempt, localYards: ["123x45"] },
    { ...attempt, localYards: [yard, yard + "6"] },
    { ...attempt, url: attempt.url + "&more=1" },
    { ...attempt, url: base + page },
    { ...attempt, url: attempt.url.replace("%3A", "%3a") },
    { ...attempt, url: attempt.url.replace("123x456", "123") },
    { ...attempt, url: attempt.url.replace("%2Fdetails", "%2Fadmin") },
    { ...attempt, url: base + encodeURIComponent("https://example.org/details/123x456") },
  ])
    expect((await f.send(invalid, "", "application/json", 200, h)).status).toBe(415);

  expect((await f.send(attempt, "", "text/html", 200, h)).status).toBe(415);
  expect((await f.send(attempt, body, "application/json", 200, h)).status).toBe(400);
  expect((await f.send(attempt, "", "application/json", 200, h)).status).toBe(204);
  const read = await f.read(attempt);
  expect(Exit.isSuccess(read) && read.value).toMatchObject({
    ...provenance(attempt),
    kind: "observation",
    sha256: sha256(body),
    size: body.length,
  });

  const conflict = { ...h, "x-native-sha256": sha256("other") };
  expect((await f.send(attempt, "", "application/json", 200, conflict)).status).toBe(409);
  expect(f.rows.size).toBe(1);
  expect(f.objects.size).toBe(0);
});
