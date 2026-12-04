import { expect, test } from "bun:test";
import { Effect } from "effect";
import { vin } from "./buyer-hour-fixture.ts";
import { checkpoint, now, supplement, workerVersion } from "./candidate-witness-fixture.ts";
import { digest, encodeCandidateReply, requestDigest } from "./candidate-slot.ts";
import { HOUR_MS, WINDOW_START } from "./hourly-shadow-inputs.ts";
import { readCorpusRun } from "./search-release-corpus-run.ts";
import { type CorpusFile, searchRosterHash } from "./search-release-corpus-data.ts";

const file = (bytes: string) => ({ bytes, sha256: digest(bytes) });
const json = <A>(v: A) => file(JSON.stringify(v));
const corpusSha256 = digest("fixed corpus");

const request = {
  spec: {
    terms: ["audi"],
    makes: [],
    models: [],
    yardNames: [],
    service: null,
    earliestArrival: null,
    minimumYear: null,
    maximumYear: null,
    page: 0,
    hitsPerPage: 24,
  },
  hidden: [],
};

const requestSha256 = requestDigest(request);
const s = supplement();
const m = s.measured[0];

if (!m) throw Error("Missing candidate measurement fixture.");

const reply = file(
  encodeCandidateReply({
    ...m,
    version: 1,
    windowStart: WINDOW_START,
    index: 0,
    buyerSha256: s.buyerSha256,
    workerVersion,
  }),
);

const slot = { kind: "slot", reply };

const sql = {
  startedAt: now - 2,
  finishedAt: now + 2,
  requestSha256,
  request,
  before: checkpoint,
  after: checkpoint,
  indexed: [vin],
  independent: { n: 1, missing: 0, unexpected: 0, sha256: searchRosterHash([vin]) },
};

const archive = <A>(observations: A[]) =>
  json({ version: 1, kind: "dedicated-search-corpus-run", corpusSha256, observations });

const run = (
  input?: CorpusFile,
  versions: readonly string[] = [workerVersion],
  from: number = WINDOW_START,
  to = from + 24 * HOUR_MS,
) => Effect.runPromise(readCorpusRun(input, corpusSha256, versions, from, to));

test("daily corpus consumes the actual Worker reply and its independent bracketed SQL page", async () => {
  const capture = archive([{ request, worker: slot, sql: json(sql) }]);
  expect(await run(capture)).toMatchObject([
    {
      state: "passed",
      at: now,
      workerVersion,
      nbHits: 1,
      requestKey: requestSha256,
      orderedVins: [vin],
      eligibleSha256: searchRosterHash([vin]),
    },
  ]);
  expect(await run(capture, [], WINDOW_START)).toMatchObject([
    { state: "unknown", reason: "unapproved-worker" },
  ]);
  expect(await run(capture, [workerVersion], WINDOW_START + 24 * HOUR_MS)).toMatchObject([
    { state: "unknown", reason: "measurement-outside-window" },
  ]);
  expect(await run()).toEqual([]);
});

test("SQL absence, stale observations and measured anti-join failures have distinct outcomes", async () => {
  const observe = (measurement: CorpusFile | null) =>
    run(archive([{ request, worker: slot, sql: measurement }]));

  expect(await observe(null)).toMatchObject([{ state: "unknown", eligibleSha256: null }]);
  expect(await observe(json({ ...sql, startedAt: now + 1 }))).toMatchObject([
    { state: "unknown", reason: "independent-sql-outside-measurement" },
  ]);
  expect(await observe(json({ ...sql, after: { ...checkpoint, acceptedDays: 1 } }))).toMatchObject([
    { state: "unknown", reason: "inventory-changed-during-measurement" },
  ]);
  expect(
    await observe(json({ ...sql, independent: { ...sql.independent, missing: 1 } })),
  ).toMatchObject([{ state: "failed" }]);
  expect(await observe(json({ ...sql, indexed: [] }))).toMatchObject([{ state: "failed" }]);
  await expect(
    observe(json({ ...sql, request: { ...request, hidden: ["row52"] } })),
  ).rejects.toThrow("Dedicated corpus");
});

test("standalone HTTP replay binds the raw response and grant to a single project Worker invocation", async () => {
  const scriptName = "junkyard-index-rewrite-api-parallel-abc";
  const url = "https://" + scriptName + ".augusdogus.workers.dev/internal/buyer-search";
  const traceId = "a".repeat(16);

  const raw = {
    url,
    method: "POST",
    status: 200,
    cfRay: traceId + "-ORD",
    startedAt: now,
    finishedAt: now + 1,
    requestBody: JSON.stringify({
      spec: { ...request.spec, page: 8, hitsPerPage: 100 },
      access: { tier: "free", hiddenSources: [] },
    }),
    responseBody: JSON.stringify({
      nbHits: 1,
      hits: [{ objectID: vin, source: "row52", make: "Audi" }],
    }),
  };

  const event = {
    timestamp: now,
    $workers: {
      outcome: "ok",
      eventType: "fetch",
      requestId: traceId,
      scriptName,
      scriptVersion: { id: workerVersion },
      event: { request: { url, method: "POST" }, response: { status: 200 } },
    },
  };

  const worker = { kind: "http", transcript: json(raw), invocation: json(event) };
  expect(await run(archive([{ request, worker, sql: json(sql) }]))).toMatchObject([
    { state: "passed", orderedVins: [vin] },
  ]);

  const serial = "DemoKey1979";
  const identity = digest(JSON.stringify([serial, "row52", "yard-7", 1979]));

  const listingWorker = {
    ...worker,
    transcript: json({
      ...raw,
      responseBody: JSON.stringify({
        nbHits: 1,
        hits: [
          { objectID: serial, vin: serial, source: "row52", locationCode: "yard-7", year: 1979 },
        ],
      }),
    }),
  };

  const listingSql = {
    ...sql,
    indexed: [serial],
    independent: { ...sql.independent, sha256: searchRosterHash([serial]) },
  };

  const known = { ...listingSql, inventoryIdentities: [identity] };

  expect(await run(archive([{ request, worker: listingWorker, sql: json(known) }]))).toMatchObject([
    { state: "passed", orderedVins: [serial] },
  ]);
  await expect(
    run(archive([{ request, worker: listingWorker, sql: json(listingSql) }])),
  ).rejects.toThrow("Dedicated corpus");
  await expect(run(archive([{ request, worker: slot, sql: json(known) }]))).rejects.toThrow(
    "Dedicated corpus",
  );
  expect(
    await run(
      archive([{ request, worker: listingWorker, sql: json({ ...known, indexed: [vin] }) }]),
    ),
  ).toMatchObject([{ state: "failed" }]);

  const tail = {
    scriptName,
    scriptVersion: { id: workerVersion },
    eventTimestamp: now,
    outcome: "ok",
    truncated: false,
    event: {
      request: { url, method: "POST", headers: { "cf-ray": traceId } },
      response: { status: 200 },
    },
  };

  const fromTail = (input: typeof tail) =>
    run(archive([{ request, worker: { ...worker, invocation: json(input) }, sql: json(sql) }]));

  expect(await fromTail(tail)).toMatchObject([{ state: "passed", orderedVins: [vin] }]);
  await expect(fromTail({ ...tail, truncated: true })).rejects.toThrow("Dedicated corpus");
  await expect(fromTail({ ...tail, eventTimestamp: now - 1 })).rejects.toThrow("Dedicated corpus");
  await expect(
    fromTail({
      ...tail,
      event: {
        ...tail.event,
        request: { ...tail.event.request, headers: { "cf-ray": "b".repeat(16) } },
      },
    }),
  ).rejects.toThrow("Dedicated corpus");
  await expect(
    run(
      archive([
        {
          request,
          worker: {
            ...worker,
            invocation: json({
              ...event,
              $workers: { ...event.$workers, requestId: "b".repeat(16) },
            }),
          },
          sql: json(sql),
        },
      ]),
    ),
  ).rejects.toThrow("Dedicated corpus");
  await expect(
    run(archive([{ request: { ...request, hidden: ["row52"] }, worker, sql: json(sql) }])),
  ).rejects.toThrow("Dedicated corpus");
  await expect(
    run(
      archive([
        { request, worker, sql: json(sql) },
        { request, worker, sql: json(sql) },
      ]),
    ),
  ).rejects.toThrow("Dedicated corpus");
});
