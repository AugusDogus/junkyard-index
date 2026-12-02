import { createHash, randomUUID } from "node:crypto";
export const hash = (input: string) =>
  createHash("sha256").update(input).digest("hex");
export const encode = (input: unknown) => Buffer.from(JSON.stringify(input));
export function reportCapture<Report extends { id: string; source: string }>(
  stack: string,
  reports: readonly Report[],
  window: { from: string; until: string },
) {
  const listing: [string, string, string, number][] = [];
  let size = 0;
  const entries = reports.map((report) => {
    const bytes = encode(report);
    const etag = '"' + createHash("md5").update(bytes).digest("hex") + '"';
    const uploadedAt = new Date(
      Date.parse(window.from) + 8 * 3600000,
    ).toISOString();
    listing.push([
      "v1/" + stack + "/" + report.source + "/" + report.id + ".json",
      uploadedAt,
      etag,
      bytes.length,
    ]);
    size += bytes.length;
    return { uploadedAt, etag, report };
  });
  const bytes = encode({ ...window, stack, reports: entries });
  return {
    bytes,
    proof: {
      ...window,
      version: 1,
      bucket: "junkyard-index-rewrite-crawlreports-parallel-yklfa3miff2tcgnc",
      capturedAt: window.until,
      prefix: "v1/" + stack + "/",
      objects: reports.length,
      objectBytes: size,
      firstListPages: 1,
      secondListPages: 1,
      readPermission: "object-read-only",
      matchedManifests: 2,
      manifestSha256: hash(JSON.stringify(listing)),
      rawSha256: hash(bytes.toString()),
    },
  };
}
type BlockedRetry = {
  status: number;
  challenge: boolean;
  retryAfter: string | null;
  waitMs: number;
  storeBlockMs: number;
};
export function fixture(blocked?: BlockedRetry) {
  const day = "2026-11-30",
    runId = randomUUID();
  const stepId = "step-test",
    attempt = 1,
    invocation = randomUUID();
  const startedAt = Date.parse(day + "T07:00:00Z");
  const call = (
    yard: string | null,
    page: number | null,
    time: number,
    retryAfter: string | null = null,
  ) => ({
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
    retryAfter,
    physical: "sent",
  });
  const directory = call(null, null, 0),
    retry = {
      ...call("1", 0, 2),
      host: blocked ? "pyp.com" : "www.pyp.com",
      status: blocked?.status ?? 503,
      challenge: blocked?.challenge ?? false,
      retryAfter: blocked?.retryAfter ?? null,
    },
    page = call("1", 0, 3 + (blocked?.waitMs ?? 1));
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
  const deploymentId = "dpl_fixture",
    workflowRunId = "native-legacy";
  const chunk =
    "step//./src/workflows/vehicle-steps//runDurableSourceChunkStep";
  const originalSteps = [
    { stepId, runId: workflowRunId, stepName: chunk, status: "completed" },
  ];
  const originalEvents = [
    "run_created",
    "step_created",
    "step_started",
    "step_completed",
    "run_completed",
  ].map((eventType, i) => ({
    deploymentId,
    runId: workflowRunId,
    eventType,
    eventId: "id-" + i,
    createdAt: new Date(startedAt + i * 10000 - 20000).toISOString(),
    correlationId: eventType.startsWith("step_") ? stepId : workflowRunId,
    stepName: eventType === "step_created" ? chunk : null,
  }));
  const workflowSteps = encode(originalSteps),
    workflowEvents = encode(originalEvents);

  const window = {
    from: day + "T00:00:00.000Z",
    until: "2026-12-01T00:13:20.000Z",
  };
  const hostReport = {
    id: randomUUID(),
    stack: "vercel",
    source: "pyp",
    rows: [directory, retry, page].map((c) => ({
      utcDay: Math.floor(startedAt / 86400000),
      host: c.host,
      transport: "http",
      outcome: { kind: "response", status: c.status, challenge: c.challenge },
      count: 1,
      ...(c.yard ? { yard: c.yard } : {}),
    })),
  };
  const ordinary = reportCapture("vercel", [hostReport], window);
  const cf = reportCapture("cloudflare", [], window);
  const policy = {
    dailyLimit: 3,
    pacingMs: 1,
    blockMs: 1000,
    openingNextSendAt: 0,
    closingNextSendAt: page.finishedAt + 1,
  };
  const ledgerData = {
    day,
    sender: {
      stack: "vercel",
      source: "pyp",
      runId,
      workflowRunId: "native-legacy",
      deploymentId,
    },
    writerFrom: startedAt,
    writerUntil: startedAt + 20000,
    host: policy,
    stores: [
      {
        yard: "1",
        policy: {
          ...policy,
          dailyLimit: 2,
          blockMs: blocked?.storeBlockMs ?? policy.blockMs,
        },
      },
    ],
    attempts: [directory, retry, page].map((c) => ({
      id: c.attemptId,
      stack: "vercel",
      host: c.host,
      yard: c.yard,
      admittedAt: c.startedAt,
      finishedAt: c.finishedAt,
      outcome: {
        kind: "response",
        status: c.status,
        challenge: c.challenge,
        retryAfter: c.retryAfter,
      },
    })),
  };
  const ledger = encode(ledgerData);
  const ledgerManifest = {
    day,
    from: window.from,
    until: "2026-12-01T00:00:00.000Z",
    capturedAt: window.until,
    aliases: [
      "www.pyp.com",
      "pyp.com",
      "www.lkqpickyourpart.com",
      "lkqpickyourpart.com",
    ],
    stacks: ["vercel", "cloudflare"],
    attempts: 3,
    rawSha256: hash(ledger.toString()),
    pendingAtOpen: 0,
    pendingAtClose: 0,
    unresolvedDeliveries: 0,
  };
  return {
    originalSteps,
    originalEvents,
    workflowSteps,
    workflowEvents,
    ledgerData,
    hostReport,
    window,
    ordinary: ordinary.bytes,
    ordinaryManifest: ordinary.proof,
    cloudflare: cf.bytes,
    cloudflareManifest: cf.proof,
    ledger,
    ledgerManifest,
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
      listings: {
        deploymentId,
        stepsSha256: hash(workflowSteps.toString()),
        eventsSha256: hash(workflowEvents.toString()),
      },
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
