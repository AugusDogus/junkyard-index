import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { gzipSync, gunzipSync } from "node:zlib";
import {
  ordinarySnapshotDigest,
  sha256,
  type OrdinaryProviderArchive,
} from "@junkyard-index/crawlers/ordinary-provider-archive";
import { WEBERBROTHERS_CATALOG } from "@junkyard-index/crawlers/weberbrothers-yard";
import { Effect } from "effect";
import {
  decodeWeberbrothersManifest,
  replayWeberbrothersDay,
  type WeberbrothersManifest,
} from "./archive.ts";

const source = "weberbrothers";
const day = "2026-12-02";
const runId = "dd5f5b22-82a6-437f-9892-fb92ca5ac9f3";
const startedAt = Date.parse(day);
const terminalCursorSha256 = sha256("terminal");

const ordinaryClock = {
  commitStartedAt: startedAt + 10 * 3600_000,
  publishedAt: startedAt + 11 * 3600_000,
};

const origin = new URL(WEBERBROTHERS_CATALOG).origin;

const captured = [
  {
    file: "murano",
    slug: "2025-nissan-murano-b2b370",
    id: "1908003",
    stock: "B2B370",
    title: "2025 NISSAN MURANO SV",
    vin: "5N1AZ3BS4SC111240",
  },
  {
    file: "malformed-year",
    slug: "2025-mazda-cx-90-b2a362",
    id: "1906500",
    stock: "B2A362",
    title: "20225 MAZDA CX-90 PREFERRED",
    vin: "JM3KKBHD6S1200827",
  },
  {
    file: "simple-product",
    slug: "2025-volkswagen-tiguan-b2a194",
    id: "1838106",
    stock: "B2A194",
    title: "2025 VOLKSWAGEN TIGUAN S",
    vin: "3VVCR7RM0SM069967",
  },
];

type Post = Pick<(typeof captured)[number], "slug" | "id" | "stock" | "title">;

const donor = (post: Post) => origin + "/product/" + post.slug + "/";

const listingUrl = (page: number) =>
  page === 1
    ? WEBERBROTHERS_CATALOG
    : origin + `/product-category/vehicles/page/${page}/?perpage=36`;

function document(body: string) {
  return `<html><body>${body}<footer>Weber Brothers Auto 1325 East Main Street<br>Unit 1<br>Annville, PA 17003-1612</footer></body></html>`;
}

function listing(posts: readonly Post[], page = 1, terminal = 1) {
  const next =
    page < terminal
      ? `<a class="next" href="${listingUrl(page + 1)}">Next</a><a href="${listingUrl(terminal)}">${terminal}</a>`
      : "";

  const prev = page > 1 ? `<a class="prev" href="${listingUrl(page - 1)}">Prev</a>` : "";

  return document(
    `<div class="products-loop">${posts
      .map(
        (post) =>
          `<div class="product-loop-item product_cat-vehicles post-${post.id}"><div class="title"><a href="${donor(post)}">${post.title}</a></div><div class="sku">Stock #: ${post.stock}</div></div>`,
      )
      .join(
        "",
      )}</div><nav class="woocommerce-pagination">${prev}<span aria-current="page">${page}</span>${next}</nav>`,
  );
}

function detail(post: Post, vin: string) {
  return document(`<div class="product product_cat-vehicles post-${post.id}" id="product-${post.id}">
    <div class="woocommerce-product-gallery"></div>
    <div class="summary"><h1 class="product_title">${post.title}</h1><div class="sku">Stock Number: ${post.stock}</div>
      <div class="attr-box"><div class="attr">VIN: ${vin}</div><div class="attr">Arrival Date: 12/01/2026</div></div>
    </div></div>`);
}

type Attempt = OrdinaryProviderArchive["attempts"][number];

function response(target: string, text: string | null, ordinal: number, bom = false): Attempt {
  const body = text === null ? null : Buffer.from(text);
  const native = bom && body ? Buffer.concat([Uint8Array.of(0xef, 0xbb, 0xbf), body]) : body;
  const sentAt = startedAt + ordinal * 5000;

  return {
    target,
    yard: "annville",
    method: "GET",
    requestSha256: sha256(""),
    sentAt,
    receivedAt: sentAt + 16,
    finishedAt: sentAt + 20,
    status: body ? 200 : 503,
    document:
      body && native && text !== null
        ? {
            text,
            bytes: body.length,
            sha256: sha256(body),
            nativeUtf8: { bytes: native.length, sha256: sha256(native), bom },
          }
        : null,
  };
}

function seal(
  groups: readonly Attempt[][],
  membership: string[],
  presence: string[],
  rejected: number,
) {
  const hashes: string[] = [];
  const archives: Buffer[] = [];
  let pages = 0;
  let cursor = sha256("start");
  const startCursorSha256 = cursor;

  for (const [i, attempts] of groups.entries()) {
    const pagesAfter = pages + attempts.filter((value) => value.document).length;
    const final = i + 1 === groups.length;
    const afterSha256 = final ? terminalCursorSha256 : sha256("intermediate:" + i);

    const raw = JSON.stringify({
      version: 1,
      encoding: "parser-input-utf8",
      source,
      step: { runId, stepId: "test-" + i, attempt: 1 },
      checkpoint: {
        beforeSha256: cursor,
        afterSha256,
        pagesBefore: pages,
        pagesAfter,
        snapshotSha256: ordinarySnapshotDigest(
          final ? membership.map((vin) => ({ vin, locationCode: "annville" })) : [],
          final ? presence : [],
        ),
      },
      attempts,
    } satisfies OrdinaryProviderArchive);

    hashes.push(sha256(raw));
    archives.push(gzipSync(raw));
    cursor = afterSha256;
    pages = pagesAfter;
  }

  const [first, ...rest] = hashes;

  if (!first) throw new Error("Fixture has no archived checkpoint.");

  return {
    archives,
    manifest: {
      source,
      day,
      runId,
      startedAt,
      ordinaryClock,
      pages,
      startCursorSha256,
      terminalCursorSha256,
      segments: [first, ...rest],
      accepted: membership.length,
      recordsProcessed: membership.length + rejected,
      recordsRejected: rejected,
      duplicateVehicles: 0,
    } satisfies WeberbrothersManifest,
  };
}

function verify({ manifest, archives }: ReturnType<typeof seal>) {
  return Effect.runPromise(
    Effect.gen(function* () {
      const raw = Buffer.from(JSON.stringify(manifest));

      const fixed = yield* decodeWeberbrothersManifest(
        { source, day, runId, closureSha256: sha256(raw) },
        raw,
      );

      const replay = replayWeberbrothersDay(fixed);
      let maximumStepOutput = 0;

      for (const [i, digest] of manifest.segments.entries()) {
        const archive = archives[i];

        if (!archive) throw new Error("Fixture segment missing.");
        const step = yield* replay.read(archive, digest);
        maximumStepOutput = Math.max(maximumStepOutput, Buffer.byteLength(JSON.stringify(step)));
        replay.append(step);
      }

      return { census: yield* replay.finish, maximumStepOutput };
    }),
  );
}

function savedBodies() {
  return captured.map((post, index) => {
    const file = new URL(
      "../../../../../../src/server/ingestion/weberbrothers-test-fixtures/" +
        post.file +
        ".html.gz",
      import.meta.url,
    );

    return response(donor(post), gunzipSync(readFileSync(file)).toString("utf8"), index + 2);
  });
}

test("rebuilds two active donors and rejected VIN presence from three original Weber responses", async () => {
  const records = savedBodies();
  const [first, rejected, third] = captured;

  if (!first || !rejected || !third) throw new Error("Missing pinned source evidence.");
  const opening = response(WEBERBROTHERS_CATALOG, listing(captured), 0);
  const closing = response(WEBERBROTHERS_CATALOG, listing(captured), 5);

  const fixture = seal(
    [
      [opening, response(donor(first), null, 1)],
      [...records, closing],
    ],
    [first.vin, third.vin],
    [rejected.vin],
    1,
  );

  const { census } = await verify(fixture);
  expect(census.accounting).toEqual({
    recordsProcessed: 3,
    recordsRejected: 1,
    duplicateVehicles: 0,
  });
  expect(census.observedVins).toEqual([rejected.vin]);
  expect(
    census.vehicles.map(({ vin, make, model, stockNumber, detailsUrl }) => ({
      vin,
      make,
      model,
      stockNumber,
      detailsUrl,
    })),
  ).toEqual([
    {
      vin: first.vin,
      make: "Nissan",
      model: "MURANO SV",
      stockNumber: first.stock,
      detailsUrl: donor(first),
    },
    {
      vin: third.vin,
      make: "Volkswagen",
      model: "TIGUAN S",
      stockNumber: third.stock,
      detailsUrl: donor(third),
    },
  ]);

  const changed = response(WEBERBROTHERS_CATALOG, listing(captured.slice(0, 2)), 5);
  await expect(
    verify(seal([[opening], [...records, changed]], [first.vin, third.vin], [rejected.vin], 1)),
  ).rejects.toThrow("do not form the expected complete native catalog");

  await expect(verify({ ...fixture, archives: [...fixture.archives].reverse() })).rejects.toThrow(
    "bytes differ from the sealed day",
  );

  const missingSidecar = records.map((attempt) => {
    if (!attempt.document) throw new Error("Fixture body missing.");
    const { nativeUtf8: _original, ...rest } = attempt.document;

    return { ...attempt, document: rest };
  });

  await expect(
    verify(
      seal([[opening], [...missingSidecar, closing]], [first.vin, third.vin], [rejected.vin], 1),
    ),
  ).rejects.toThrow("do not form the expected complete native catalog");
});

test("replays a full 162-page Weber census in durable steps with bounded outputs", async () => {
  const pages = 162;

  const groups = Array.from({ length: pages }, (_, page) =>
    Array.from({ length: page + 1 === pages ? 29 : 36 }, (_, slot) => {
      const id = String(page * 36 + slot + 1);

      return {
        id,
        slug: "2025-ford-focus-" + id,
        stock: "S" + id,
        title: "2025 FORD FOCUS",
        vin: "1FAHP3F20" + id.padStart(8, "0"),
      };
    }),
  );

  const catalog = groups.map((posts, index) => ({
    target: listingUrl(index + 1),
    body: listing(posts, index + 1, pages),
  }));

  const posts = groups.flat();

  const bodies = [
    ...catalog,
    ...posts.map((post) => ({ target: donor(post), body: detail(post, post.vin) })),
    ...catalog,
  ];

  const attempts = bodies.map(({ target, body }, index) => response(target, body, index));

  const segments = Array.from({ length: Math.ceil(attempts.length / 10) }, (_, index) =>
    attempts.slice(index * 10, index * 10 + 10),
  );

  const fixture = seal(
    segments,
    posts.map((post) => post.vin),
    [],
    0,
  );

  const { census, maximumStepOutput } = await verify(fixture);

  expect(census.pages).toBe(6149);
  expect(census.vehicles).toHaveLength(5825);
  expect(maximumStepOutput).toBeLessThan(256 * 1024);
});
