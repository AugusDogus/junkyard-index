import { validateReceipt } from "./rewrite-receipts/receipt";
import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { INGESTION_SOURCES } from "~/lib/ingestion-source";
import { exportSearchHour } from "./search-hour-export";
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
    ) =>
      exportSearchHour(
        request,
        kind,
        hash,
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
  expect(await res.json()).toEqual({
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
