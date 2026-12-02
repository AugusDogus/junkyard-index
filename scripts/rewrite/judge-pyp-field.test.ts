import { expect, test } from "bun:test";
import { fixture, encode, hash, reportCapture } from "./pyp-field-fixture";
import { judgePypField } from "./judge-pyp-field";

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
  const missing = reportCapture("vercel", [], data.window);
  expect(() =>
    judgePypField({
      ...data,
      ordinary: missing.bytes,
      ordinaryManifest: missing.proof,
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

test("reconciles the exact four destinations across stacks independently of the reporting source", () => {
  const f = fixture();
  for (const alias of f.ledgerManifest.aliases) {
    for (const stack of ["vercel", "cloudflare"])
      for (const source of ["other", "pyp"]) {
        const report = {
          ...f.hostReport,
          id: crypto.randomUUID(),
          stack,
          source,
          rows: f.hostReport.rows.map((r) => ({ ...r, host: alias })),
        };
        const saved = reportCapture(
          stack,
          stack === "vercel" ? [f.hostReport, report] : [report],
          f.window,
        );
        const input =
          stack === "vercel"
            ? { ordinary: saved.bytes, ordinaryManifest: saved.proof }
            : { cloudflare: saved.bytes, cloudflareManifest: saved.proof };
        expect(() => judgePypField({ ...f, ...input })).toThrow();
      }
  }
  const cached = {
    ...f.hostReport,
    stack: "cloudflare",
    source: "other",
    rows: f.hostReport.rows.map((r) => ({
      ...r,
      host: "lkqpickyourpart.com",
      outcome: { kind: "cached" },
    })),
  };
  const saved = reportCapture("cloudflare", [cached], f.window);
  expect(
    judgePypField({
      ...f,
      cloudflare: saved.bytes,
      cloudflareManifest: saved.proof,
    }).physicalSends,
  ).toBe(3);
});

test("pins both independent whole-prefix listings, delivery grace, stack and body custody", () => {
  const f = fixture();
  for (const field of ["ordinaryManifest", "cloudflareManifest"] as const) {
    for (const patch of [
      { bucket: "wrong" },
      { prefix: "v1/vercel/pyp/" },
      { matchedManifests: 1 },
      { firstListPages: 0 },
      { objectBytes: 1 },
      { capturedAt: f.window.from },
      { until: f.ledgerManifest.until },
      { manifestSha256: "0".repeat(64) },
      { rawSha256: "0".repeat(64) },
    ])
      expect(() =>
        judgePypField({ ...f, [field]: { ...f[field], ...patch } }),
      ).toThrow();
  }
  const doubled = reportCapture(
    "vercel",
    [f.hostReport, f.hostReport],
    f.window,
  );
  expect(() =>
    judgePypField({
      ...f,
      ordinary: doubled.bytes,
      ordinaryManifest: doubled.proof,
    }),
  ).toThrow("duplicate");
  expect(() => judgePypField({ ...f, cloudflare: f.ordinary })).toThrow();
});

function withLedger(
  f: ReturnType<typeof fixture>,
  data: unknown,
  attempts = f.ledgerManifest.attempts,
) {
  const ledger = encode(data);
  return {
    ...f,
    ledger,
    ledgerManifest: {
      ...f.ledgerManifest,
      rawSha256: hash(ledger.toString()),
      attempts,
    },
  };
}

test("requires an exact shared writer, closed scope, and one terminal row per physical attempt", () => {
  const f = fixture(),
    l = f.ledgerData;
  const [first, retry, last] = l.attempts;
  if (!first || !retry || !last)
    throw Error("Missing fixture ledger attempts.");
  for (const patch of [
    { sender: { ...l.sender, workflowRunId: "sibling" } },
    { writerFrom: first.admittedAt + 1 },
    { writerUntil: last.finishedAt },
    { stores: [] },
    { stores: [...l.stores, ...l.stores] },
    { host: { ...l.host, dailyLimit: 2 } },
    { host: { ...l.host, openingNextSendAt: first.admittedAt + 1 } },
    { host: { ...l.host, closingNextSendAt: last.finishedAt } },
    { host: { ...l.host, pacingMs: 2 } },
    {
      stores: l.stores.map((s) => ({
        ...s,
        policy: { ...s.policy, dailyLimit: 1 },
      })),
    },
    {
      stores: l.stores.map((s) => ({
        ...s,
        policy: { ...s.policy, openingNextSendAt: retry.admittedAt + 1 },
      })),
    },
    { attempts: [first, { ...retry, stack: "cloudflare" }, last] },
    { attempts: [first, { ...retry, host: "pyp.com" }, last] },
    { attempts: [first, { ...retry, yard: null }, last] },
    { attempts: [first, { ...retry, admittedAt: retry.admittedAt + 1 }, last] },
    { attempts: [first, { ...retry, finishedAt: retry.finishedAt - 1 }, last] },
    { attempts: [first, first, last] },
  ])
    expect(() => judgePypField(withLedger(f, { ...l, ...patch }))).toThrow();
  expect(() =>
    judgePypField(withLedger(f, { ...l, attempts: [first, last] }, 2)),
  ).toThrow("omits a physical");
  for (const patch of [
    { aliases: f.ledgerManifest.aliases.slice(1) },
    { stacks: ["vercel", "vercel"] },
    { pendingAtOpen: 1 },
    { pendingAtClose: 1 },
    { unresolvedDeliveries: 1 },
    { rawSha256: "0".repeat(64) },
  ])
    expect(() =>
      judgePypField({
        ...f,
        ledgerManifest: { ...f.ledgerManifest, ...patch },
      }),
    ).toThrow();
});

test("charges unanswered retries and distinguishes proved pre-send failures", () => {
  const f = fixture();
  const calls = f.receipts[0]?.body.calls;
  const retry = calls?.[1];
  if (!retry || !calls) throw Error("Missing retry.");
  const physical = { ...retry, status: null, failed: true };
  const unsent = {
    ...physical,
    attemptId: crypto.randomUUID(),
    physical: "unsent",
    requestBytes: 0,
  };
  const saved = reportCapture(
    "vercel",
    [
      {
        ...f.hostReport,
        rows: f.hostReport.rows.map((r, i) =>
          i === 1 ? { ...r, outcome: { kind: "unanswered" } } : r,
        ),
      },
    ],
    f.window,
  );
  const input = withLedger(f, {
    ...f.ledgerData,
    attempts: f.ledgerData.attempts.map((a, i) =>
      i === 1 ? { ...a, outcome: { kind: "unanswered" } } : a,
    ),
  });
  const actual = judgePypField({
    ...input,
    ordinary: saved.bytes,
    ordinaryManifest: saved.proof,
    receipts: f.receipts.map((r) => ({
      ...r,
      body: {
        ...r.body,
        calls: [...calls.slice(0, 1), unsent, physical, ...calls.slice(2)],
      },
    })),
  });
  expect(actual).toMatchObject({
    physicalSends: 3,
    sameStepRepeatSends: 1,
    additionalPhysicalSends: 1,
    sharedLedger: { attempts: 3, blocks: 0 },
  });
});

test("a blocked alias holds every alias, honoring Retry-After and the longer store or host block", () => {
  function run(
    status: number,
    challenge: boolean,
    retryAfter: string | null,
    waitMs: number,
    storeBlockMs: number,
  ) {
    return judgePypField(
      fixture({ status, challenge, retryAfter, waitMs, storeBlockMs }),
    );
  }
  for (const [status, challenge] of [
    [429, false],
    [403, false],
    [200, true],
  ] as const) {
    expect(() => run(status, challenge, "2", 1999, 1000)).toThrow("cooldown");
    expect(run(status, challenge, "2", 2000, 1000).sharedLedger.blocks).toBe(1);
    expect(() => run(status, challenge, null, 2000, 2001)).toThrow("cooldown");
    expect(() => run(status, challenge, "unknown", 1000, 1000)).toThrow(
      "Retry-After",
    );
  }
});
