import {
  NEXT_SEARCH_WINDOW,
  DEC05_SEARCH_WINDOW,
} from "~/lib/search-observation-period";
import { validateReceipt } from "./rewrite-receipts/receipt";
import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { INGESTION_SOURCES } from "~/lib/ingestion-source";
import { exportSearchHour, sourceHourRoles } from "./search-hour-export";
import {
  BUYER_EXPIRY,
  BUYER_WINDOW_END,
  BUYER_WINDOW_START,
  buyerBounds,
} from "./search-hour-log";
import type { ProjectReaders } from "./search-hour-capture";
import type { HourKind, ProjectStore } from "./search-hour-store";

const token = "b".repeat(64),
  digest = createHash("sha256").update(token).digest("hex");
const nextToken = "c".repeat(64),
  nextDigest = createHash("sha256").update(nextToken).digest("hex");
const eligible = buyerBounds(0).eligible;
const sample = {
  capturedAt: eligible,
  sourceSamples: INGESTION_SOURCES.map((source) => ({
    source,
    examined: 0,
    publishedAt: null,
    ownerHidden: 0,
  })),
  latestPublication: null,
  latestSearchReleaseAt: null,
  indexVersion: null,
  liveGeneration: null,
  inFlightGeneration: null,
  projector: null,
  retainedOutboxTip: null,
};
const fixtureRow = {
  timestamp: new Date(BUYER_WINDOW_START).toISOString(),
  sha1: "signature",
  method: "GET",
  url: "/private",
  answer_code: "200",
  query_body: "private",
  answer: "private",
};
function req(
  body = '{"index":0}',
  options: { auth?: string; search?: string; mime?: string } = {},
) {
  return new Request(
    "https://example.invalid/api/internal/rewrite/buyer-hour" +
      (options.search ?? ""),
    {
      method: "POST",
      headers: {
        authorization: options.auth ?? "Bearer " + token,
        "content-type": options.mime ?? "application/json",
      },
      body,
    },
  );
}
function fixture(input: Partial<ProjectReaders> = {}) {
  const calls = {
    connect: 0,
    bucket: 0,
    checkpoint: 0,
    offsets: Array<number>(),
  };
  let time = eligible,
    admissions = 0;
  const stored = new Map<string, string>();
  const store: ProjectStore = {
    admit: async () => ++admissions <= 8,
    stage: async (key, field, read) => {
      const name = key.kind + key.index + field,
        previous = stored.get(name);
      if (previous !== undefined) return previous;
      const value = await read();
      stored.set(name, value);
      return value;
    },
  };
  const readers: ProjectReaders = {
    now: () => time,
    bucket: async () => {
      calls.bucket++;
      return [[], []];
    },
    logPage: async (offset) => {
      calls.offsets.push(offset);
      time += 250;
      return { logs: [] };
    },
    checkpoint: async () => {
      calls.checkpoint++;
      return sample;
    },
    ...input,
  };
  return {
    send: (
      request: Request,
      kind: HourKind = "buyer",
      at = time,
      hash: string | undefined = digest,
      next?: string,
      dec05?: string,
    ) =>
      exportSearchHour(
        request,
        kind,
        { first: hash, next, dec05 },
        async () => {
          calls.connect++;
          return { store, readers };
        },
        () => at,
      ),
    calls,
    advance: (ms: number) => {
      time += ms;
    },
  };
}
test("rejects invalid authorization, hours, input and source kind before opening providers", async () => {
  const f = fixture();
  for (const [request, expected] of [
    [req(undefined, { auth: "Bearer " + "f".repeat(64) }), 404],
    [req(undefined, { search: "?index=0" }), 400],
    [req(undefined, { mime: "text/plain" }), 400],
    [req('{"index":0,"url":"https://other.invalid"}'), 400],
    [req('{"index":48}'), 400],
    [req('{"index":0.5}'), 400],
    [req('{"index":"1"}'), 400],
    [req(" ".repeat(65)), 413],
  ] as const)
    expect((await f.send(request)).status).toBe(expected);
  expect((await f.send(req(), "buyer", eligible - 1)).status).toBe(425);
  expect((await f.send(req(), "ssr", BUYER_WINDOW_END - 1)).status).toBe(425);
  expect((await f.send(req(), "ssr", BUYER_EXPIRY)).status).toBe(410);
  expect((await f.send(req(), "buyer", eligible, "")).status).toBe(404);
  expect(f.calls.connect).toBe(0);
});
test("preserves original clocks, absent bucket evidence and fixed read counts on repeated collection", async () => {
  const f = fixture();
  const first = await f.send(req()),
    bytes = await first.text();
  expect(first.status).toBe(200);
  expect(createHash("sha256").update(bytes).digest("hex")).toBe(
    "73b83eea76662ded5b2408fad25dea99935e1f5eccacca58f39beaa89a0a828d",
  );
  expect(first.headers.get("cache-control")).toBe("private, no-store");
  expect(JSON.parse(bytes)).toMatchObject({
    version: 1,
    windowStart: BUYER_WINDOW_START,
    index: 0,
    redis: {
      capturedAt: new Date(eligible).toISOString(),
      bucket: {
        records: [],
        coverage: { sourcePresence: "no-retained-records-or-counters" },
      },
    },
    logs: {
      capturedAt: new Date(eligible + 250).toISOString(),
      lowerBracket: null,
      upperBracket: null,
      archivedRows: 0,
      pageLimitReached: false,
    },
    source: { capturedAt: eligible, historicalRequestGeneration: "unknown" },
  });
  f.advance(60000);
  for (let n = 1; n < 8; n++)
    expect(await (await f.send(req())).text()).toBe(bytes);
  expect((await f.send(req())).status).toBe(429);
  expect(f.calls).toEqual({
    connect: 9,
    checkpoint: 1,
    bucket: 1,
    offsets: [0],
  });
});
test("ends pagination at three physical pages and retains ambiguity", async () => {
  const offsets: number[] = [];
  const f = fixture({
    logPage: async (offset) => {
      offsets.push(offset);
      return { logs: Array.from({ length: 1000 }, () => fixtureRow) };
    },
  });
  const res = await f.send(req());
  expect(res.status).toBe(200);
  expect(await res.json()).toMatchObject({
    logs: {
      archivedRows: 3000,
      physicalPages: 3,
      pageLimitReached: true,
      lowerBracket: null,
      upperBracket: null,
    },
  });
  expect(offsets).toEqual([0, 1000, 2000]);
});
test("returns upstream failures without private details and rejects a browser time outside the physical window", async () => {
  const errors = [
    fixture({
      checkpoint: async () => {
        throw Error("private failure");
      },
    }),
    fixture({
      checkpoint: async () => ({ ...sample, capturedAt: eligible - 1 }),
    }),
    fixture({
      bucket: async () => [
        [
          {
            provenance: "browser-reported",
            receivedAt: BUYER_WINDOW_START,
            submission: {
              kind: "unpaired",
              version: 1,
              sentAt: BUYER_WINDOW_START - 1,
            },
          },
        ],
        ["batch", "1"],
      ],
    }),
  ];
  for (const f of errors) {
    const res = await f.send(req());
    expect(res.status).toBe(503);
    expect(await res.text()).not.toContain("private");
  }
});
test("exports only the requested SSR bucket after close, including explicit empty evidence", async () => {
  const f = fixture();
  f.advance(BUYER_WINDOW_END - eligible);
  const res = await f.send(req(), "ssr");
  expect(res.status).toBe(200);
  const bytes = await res.text();
  expect(createHash("sha256").update(bytes).digest("hex")).toBe(
    "590a87f6df478864e141f75a904364cf268824412bcd10fb91dcd62e5271010e",
  );
  expect(JSON.parse(bytes)).toEqual({
    version: 1,
    windowStart: BUYER_WINDOW_START,
    index: 0,
    from: BUYER_WINDOW_START,
    records: [],
    capacity: 0,
  });
  expect(f.calls).toEqual({
    connect: 1,
    bucket: 1,
    checkpoint: 0,
    offsets: [],
  });
});

test("both source projections pass the independent sink decoder for every hour", async () => {
  const now = BUYER_WINDOW_END + 3600000;
  for (let index = 0; index < 48; index++) {
    const sentAt = BUYER_WINDOW_START + index * 3600000;
    const batch = { version: 1, kind: "unpaired", sentAt };
    const f = fixture({
      now: () => now,
      bucket: async (kind) => [
        [
          JSON.stringify(
            kind === "buyer"
              ? {
                  provenance: "browser-reported",
                  receivedAt: sentAt + 1,
                  submission: batch,
                }
              : {
                  version: 1,
                  path: "signed-in-ssr",
                  sentAt,
                  receivedAt: sentAt + 1,
                  batch,
                },
          ),
        ],
        ["batch", "1"],
      ],
      logPage: async () => ({
        logs: [{ ...fixtureRow, timestamp: new Date(sentAt).toISOString() }],
      }),
      checkpoint: async () => ({ ...sample, capturedAt: now }),
    });
    for (const kind of ["buyer", "ssr"] as const) {
      const response = await f.send(req(JSON.stringify({ index })), kind, now);
      expect(response.status).toBe(200);
      expect(
        validateReceipt({ kind, index }, await response.text(), now),
      ).toEqual({ kind: "hour" });
    }
  }
});

test("only a distinct production verifier enables the second source role", () => {
  const config: NodeJS.ProcessEnv = {
    NODE_ENV: "test",
    VERCEL_ENV: "production",
    BUYER_HOUR_EXPORT_TOKEN_SHA256: digest,
    BUYER_HOUR_EXPORT_NEXT_TOKEN_SHA256: nextDigest,
  };
  expect(sourceHourRoles("buyer", config)).toEqual({
    first: digest,
    next: nextDigest,
  });
  expect(sourceHourRoles("ssr", config).next).toBeUndefined();
  expect(
    sourceHourRoles("buyer", { ...config, VERCEL_ENV: "preview" }),
  ).toEqual({});
  for (const role of [
    "BUYER_HOUR_EXPORT_TOKEN_SHA256",
    "SSR_HOUR_EXPORT_TOKEN_SHA256",
    "SSR_HOUR_EXPORT_NEXT_TOKEN_SHA256",
    "OBSERVATION_RECEIPT_TOKEN_SHA256_DEC03",
    "CANDIDATE_RELAY_TOKEN_SHA256_DEC03",
  ]) {
    expect(
      sourceHourRoles("buyer", { ...config, [role]: nextDigest }).next,
    ).toBeUndefined();
  }
});

test("window bodies, capabilities and clocks are checked before opening a source", async () => {
  const f = fixture(),
    now = buyerBounds(0, NEXT_SEARCH_WINDOW).eligible;
  const next = JSON.stringify({ index: 0, windowStart: NEXT_SEARCH_WINDOW });
  const request = (body: string, secret: string) =>
    req(body, { auth: "Bearer " + secret });
  for (const [body, secret, expected] of [
    [next, token, 404],
    ['{"index":0}', nextToken, 404],
    ['{"index":0,"windowStart":"1796256000000"}', nextToken, 400],
    ['{"index":0,"windowStart":1796083200000}', token, 400],
    ['{"index":0,"windowStart":1796256000001}', nextToken, 400],
    ['{"index":48,"windowStart":1796256000000}', nextToken, 400],
  ] as const)
    expect(
      (await f.send(request(body, secret), "buyer", now, digest, nextDigest))
        .status,
    ).toBe(expected);
  const send = (kind: HourKind, at: number) =>
    f.send(request(next, nextToken), kind, at, digest, nextDigest);
  expect((await f.send(request(next, nextToken), "buyer", now)).status).toBe(
    404,
  );
  expect((await send("buyer", now - 1)).status).toBe(425);
  expect(
    (await send("ssr", NEXT_SEARCH_WINDOW + 48 * 3600000 - 1)).status,
  ).toBe(425);
  expect((await send("ssr", NEXT_SEARCH_WINDOW + 120 * 3600000)).status).toBe(
    410,
  );
  expect(f.calls.connect).toBe(0);
});

test("each December 3 hour projects only that window's records and log brackets", async () => {
  for (let index = 0; index < 48; index++) {
    const sentAt = NEXT_SEARCH_WINDOW + index * 3600000,
      at = NEXT_SEARCH_WINDOW + 49 * 3600000;
    const { from, to } = buyerBounds(index, NEXT_SEARCH_WINDOW);
    const f = fixture({
      now: () => at,
      bucket: async (kind, slot, start) => {
        expect(slot).toBe(index);
        expect(start).toBe(NEXT_SEARCH_WINDOW);
        const batch = { version: 1, kind: "unpaired", sentAt };
        return [
          [
            kind === "buyer"
              ? {
                  provenance: "browser-reported",
                  receivedAt: sentAt,
                  submission: batch,
                }
              : {
                  version: 1,
                  path: "signed-in-ssr",
                  sentAt,
                  receivedAt: sentAt,
                  batch,
                },
          ],
          ["batch", "1"],
        ];
      },
      logPage: async () => ({
        logs: [to, sentAt, from - 1].map((t) => ({
          ...fixtureRow,
          timestamp: new Date(t).toISOString(),
        })),
      }),
      checkpoint: async () => ({ ...sample, capturedAt: at }),
    });
    for (const kind of ["buyer", "ssr"] as const) {
      const send = () =>
        f.send(
          req(JSON.stringify({ index, windowStart: NEXT_SEARCH_WINDOW }), {
            auth: "Bearer " + nextToken,
          }),
          kind,
          at,
          digest,
          nextDigest,
        );
      const res = await send();
      expect(res.status).toBe(200);
      const bytes = await res.text();
      expect(JSON.parse(bytes)).toMatchObject({
        version: 1,
        windowStart: NEXT_SEARCH_WINDOW,
        index,
        ...(kind === "ssr"
          ? { from: sentAt }
          : {
              logs: {
                lowerBracket: new Date(from - 1).toISOString(),
                upperBracket: new Date(to).toISOString(),
              },
            }),
      });
      expect(await (await send()).text()).toBe(bytes);
    }
  }
});

test("December 5 exports require the new role, matching path and eligible hour", async () => {
  const now = buyerBounds(0, DEC05_SEARCH_WINDOW).eligible;
  const f = fixture({
    now: () => now,
    checkpoint: async () => ({ ...sample, capturedAt: now }),
  });
  const dec05Token = "d".repeat(64);
  const newDigest = createHash("sha256").update(dec05Token).digest("hex");
  const send = (start: number, secret: string, at: number) =>
    f.send(
      req(JSON.stringify({ index: 0, windowStart: start }), {
        auth: "Bearer " + secret,
      }),
      "buyer",
      at,
      digest,
      nextDigest,
      newDigest,
    );
  expect((await send(DEC05_SEARCH_WINDOW, nextToken, now)).status).toBe(404);
  expect((await send(NEXT_SEARCH_WINDOW, dec05Token, now)).status).toBe(404);
  expect((await send(DEC05_SEARCH_WINDOW, dec05Token, now - 1)).status).toBe(
    425,
  );
  expect(
    (await send(DEC05_SEARCH_WINDOW, dec05Token, now + 120 * 3600000)).status,
  ).toBe(410);
  expect(f.calls.connect).toBe(0);
  expect((await send(DEC05_SEARCH_WINDOW, dec05Token, now)).status).toBe(200);
});
