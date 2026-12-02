import { expect, test } from "bun:test";

const sources = [
  "calton",
  "central",
  "pratt",
  "northwest",
  "partsgalore",
  "army",
];
const runId = "ec5e64cc-0174-4b59-9e8c-879a7601f05d";

const script = `
  import assert from "node:assert/strict";
  import { mock } from "bun:test";
  mock.module("server-only", () => ({}));
  const workflow = await import("workflow");
  const metadata = { stepId: "fixture-ordinary-step", attempt: 2 };
  let metadataCalls = 0;
  mock.module("workflow", () => ({
    ...workflow,
    getStepMetadata: () => {
      metadataCalls++;
      return metadata;
    },
  }));
  const { caltonRetentionRun } = await import("./src/server/ingestion/calton-ordinary-retention");
  const { configuredProviderReceipts } = await import("./src/server/ingestion/ordinary-provider-receipt-store");
  const ingestion = await import("./src/server/ingestion/durable-ingestion");
  const calls = [];
  mock.module("./src/server/ingestion/durable-ingestion", () => ({
    ...ingestion,
    resolveDurableWorkflowCursor: async (_, cursor) => cursor,
    runDurableSourceChunk: async ({ runId, cursor, deliveryStep }) => {
      const enabled = cursor.source === "calton"
        ? caltonRetentionRun(deliveryStep) === runId
        : configuredProviderReceipts(cursor.source, runId, deliveryStep, "unused") !== null;
      calls.push({ source: cursor.source, deliveryStep: deliveryStep ?? null, enabled });
      return { status: "deferred", cursor, message: "fixture" };
    },
  }));
  const { runDurableSourceChunkStep } = await import("./src/workflows/vehicle-steps");
  const sources = ${JSON.stringify(sources)};
  const runId = ${JSON.stringify(runId)};
  function select(source, vercel, environment) {
    if (vercel) process.env.VERCEL = vercel;
    else delete process.env.VERCEL;
    process.env.VERCEL_ENV = environment;
    delete process.env.ORDINARY_PROVIDER_RECEIPT_SOURCES;
    delete process.env.CALTON_PASSIVE_CAPTURE;
    if (source === "calton") process.env.CALTON_PASSIVE_CAPTURE = "true";
    else if (source) process.env.ORDINARY_PROVIDER_RECEIPT_SOURCES = source;
  }
  delete process.env.PARTSGALORE_CRAWL_OWNER;
  const withheld = { deliveryStep: null, enabled: false };
  const captured = { deliveryStep: { runId, ...metadata }, enabled: true };
  async function caseOf(source, selection, vercel, environment, expected) {
    select(selection, vercel, environment);
    const count = metadataCalls;
    const result = await runDurableSourceChunkStep(runId, { source });
    assert.equal(result.status, "deferred");
    assert.deepEqual(calls.at(-1), { source, ...expected });
    assert.equal(metadataCalls - count, expected.deliveryStep ? 1 : 0);
  }
  for (const source of sources) {
    await caseOf(source, undefined, "1", "production", withheld);
    await caseOf(source, source, "1", "preview", withheld);
    await caseOf(source, source, undefined, "production", withheld);
    await caseOf(source, source, "1", "production", captured);
  }
  await caseOf("pratt", "central", "1", "production", withheld);
  await caseOf("calton", "calton,central", "1", "production", withheld);
  await caseOf("oem", "oem", "1", "production", withheld);
  await caseOf("alshned", undefined, "1", "production", { deliveryStep: captured.deliveryStep, enabled: false });
  process.env.PARTSGALORE_CRAWL_OWNER = "cloudflare";
  await caseOf("partsgalore", "partsgalore", "1", "production", withheld);
  console.log(JSON.stringify({ cases: calls.length, metadataCalls, captures: calls.filter(row => row.enabled).length }));
`;

test("the ordinary Workflow supplies collector identity per opted-in production source", () => {
  const result = Bun.spawnSync([process.execPath, "--eval", script], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      SKIP_ENV_VALIDATION: "1",
      TURSO_DATABASE_URL: "http://127.0.0.1:9",
      NEXT_PUBLIC_ALGOLIA_APP_ID: "fixture",
      ALGOLIA_SEARCH_API_KEY: "fixture",
    },
  });
  expect({
    exitCode: result.exitCode,
    stderr: result.exitCode === 0 ? "" : result.stderr.toString(),
  }).toEqual({ exitCode: 0, stderr: "" });

  const line = result.stdout.toString().trim().split("\n").at(-1) ?? "null";
  expect(JSON.parse(line)).toEqual({
    cases: 29,
    metadataCalls: 7,
    captures: 6,
  });
});
