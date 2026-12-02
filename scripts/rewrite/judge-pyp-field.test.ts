import { expect, test } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import { judgePypField } from "./judge-pyp-field";

const hash = (input: string) =>
  createHash("sha256").update(input).digest("hex");
const encode = (input: unknown) => Buffer.from(JSON.stringify(input));
function fixture() {
  const day = "2026-12-03",
    runId = randomUUID();
  const stepId = "step-test",
    attempt = 1,
    invocation = randomUUID();
  const startedAt = Date.parse(day + "T07:00:00Z");
  const call = (yard: string | null, page: number | null, time: number) => ({
    attemptId: randomUUID(),
    host: "www.pyp.com",
    yard,
    page,
    startedAt: startedAt + time,
    finishedAt: startedAt + time + 1,
    requestBytes: 100,
    status: 200,
    failed: false,
    challenge: false,
    physical: "sent",
  });
  const directory = call(null, null, 0),
    retry = { ...call("1", 0, 2), status: 503 },
    page = call("1", 0, 4);
  const ref = (c: typeof page) => ({
    attemptId: c.attemptId,
    receivedAt: c.finishedAt,
  });
  const manifest = encode({
    source: "pyp",
    runId,
    day,
    chunks: [
      {
        directory: ref(directory),
        pages: [{ yard: "1", page: 0, body: ref(page) }],
      },
    ],
  });
  const manifestSha256 = hash(manifest.toString());
  const canonical = { key: "test/page", sha256: "b".repeat(64), bytes: 200 };
  const result = encode({ manifestSha256, pages: [{ piece: canonical }] });
  const piece = {
    key: "staging/pyp/" + day + "/" + runId + "/result.json",
    bytes: result.length,
    sha256: hash(result.toString()),
  };
  const step = { stepId, attempt };
  const window = {
    from: day + "T00:00:00.000Z",
    until: "2026-12-04T00:15:00.000Z",
  };
  const ordinary = encode({
    ...window,
    stack: "vercel",
    reports: [
      {
        report: {
          id: randomUUID(),
          stack: "vercel",
          source: "pyp",
          rows: [directory, retry, page].map((c) => ({
            utcDay: Math.floor(startedAt / 86400000),
            host: c.host,
            transport: "http",
            outcome: { kind: "response", status: c.status, challenge: false },
            count: 1,
            ...(c.yard ? { yard: c.yard } : {}),
          })),
        },
      },
    ],
  });
  const ordinaryManifest = {
    ...window,
    prefix: "v1/vercel/",
    objects: 1,
    matchedManifests: 2,
    rawSha256: hash(ordinary.toString()),
  };
  return {
    ordinary,
    ordinaryManifest,
    manifest,
    result,
    close: {
      workflowRunId: "native-legacy",
      day,
      runId,
      pages: 1,
      manifestSha256,
      expectedWorker: { instanceId: "pyp-" + day + "-" + runId, result: piece },
    },
    instance: {
      status: "complete",
      success: true,
      versionId: "deployed",
      step_count: 1,
      params: { day, runId, manifestSha256 },
      output: { manifestSha256, result: piece },
      steps: [
        {
          type: "step",
          name: "pyp-page-0-1",
          success: true,
          output: JSON.stringify(canonical),
        },
      ],
    },
    roster: {
      day,
      runId,
      workflowRunId: "native-legacy",
      workerVersionId: "deployed",
      steps: [step],
    },
    receipts: [
      {
        pathname:
          "rewrite/pyp/physical/v1/" +
          day +
          "/" +
          hash(JSON.stringify([runId, stepId, attempt])) +
          "/" +
          invocation +
          ".json",
        body: {
          version: 1,
          day,
          runId,
          source: "pyp",
          invocation,
          ...step,
          overflow: 0,
          calls: [directory, retry, page],
        },
      },
    ],
  };
}

test("joins original curl calls to the winning bytes and independent Worker outputs, counting retries", () => {
  expect(judgePypField(fixture())).toMatchObject({
    physicalSends: 3,
    winningResponses: 2,
    directorySends: 1,
    stores: [{ yard: "1", sends: 2 }],
    liveGateDays: 0,
  });
});

test("holds missing native attempts, mismatched winning identities, unknown sends and divergent Worker readback", () => {
  const data = fixture();
  expect(() =>
    judgePypField({
      ...data,
      roster: {
        ...data.roster,
        steps: [...data.roster.steps, { stepId: "loser", attempt: 1 }],
      },
    }),
  ).toThrow();
  expect(() => judgePypField({ ...data, result: encode({}) })).toThrow();
  expect(() =>
    judgePypField({ ...data, instance: { ...data.instance, steps: [] } }),
  ).toThrow();
  const missing = encode({
    stack: "vercel",
    from: data.ordinaryManifest.from,
    until: data.ordinaryManifest.until,
    reports: [],
  });
  expect(() =>
    judgePypField({
      ...data,
      ordinary: missing,
      ordinaryManifest: {
        ...data.ordinaryManifest,
        objects: 0,
        rawSha256: hash(missing.toString()),
      },
    }),
  ).toThrow("full ordinary host report");
  const capture = data.receipts[0];
  if (!capture) throw Error("Missing test receipt");
  const calls = capture.body.calls;
  for (const replacement of [
    { physical: "unknown" },
    { yard: "sibling" },
    { finishedAt: 0 },
    { failed: true },
  ])
    expect(() =>
      judgePypField({
        ...data,
        receipts: [
          {
            ...capture,
            body: {
              ...capture.body,
              calls: calls.map((c, i) =>
                i === 2 ? { ...c, ...replacement } : c,
              ),
            },
          },
        ],
      }),
    ).toThrow();
});
