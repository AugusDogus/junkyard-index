import { expect, test } from "bun:test";

const sources = [
  "calton",
  "central",
  "pratt",
  "northwest",
  "nvpap",
  "pontiac",
  "partsgalore",
  "army",
  "weberbrothers",
  "fenix",
  "cstruck",
  "dutchers",
  "heavytruckparts",
  "autorecycler",
  "pullnsave",
  "aviation",
  "scotts",
  "sandw",
  "jimsimport",
  "oem",
  "joliet",
  "pickers",
  "pipes",
  "uwrench",
  "pickapartva",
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
    getWorkflowMetadata: () => { throw Error("Passive capture read writer identity"); },
    getStepMetadata: () => {
      metadataCalls++;
      return metadata;
    },
  }));
  const { caltonRetentionRun } = await import("./src/server/ingestion/calton-ordinary-retention");
  const { arioOrdinaryCaptureEnabled } = await import("./src/server/ingestion/autorecycler-ordinary-retention");
  const { configuredPickapartvaCapture } = await import("./src/server/ingestion/pickapartva-observation");
  const { pullNSaveCaptureEnabled } = await import("./src/server/ingestion/pullnsave-ordinary-archive");
  const { configuredProviderReceipts } = await import("./src/server/ingestion/ordinary-provider-receipt-store");
  const pyp = await import("./src/server/ingestion/pyp-field-step");
  const pypReceipts = [];
  mock.module("./src/server/ingestion/pyp-field-step", () => ({
    ...pyp,
    savePypStep: async (day, deliveryStep, census) => {
      pypReceipts.push({ day, deliveryStep, census });
    },
  }));
  globalThis.fetch = Object.assign(async () => {
    throw Error("Compiled Workflow selector reached network transport");
  }, { preconnect: globalThis.fetch.preconnect });
  const ingestion = await import("./src/server/ingestion/durable-ingestion");
  const calls = [];
  const pypModes = [];
  mock.module("./src/server/ingestion/durable-ingestion", () => ({
    ...ingestion,
    resolveDurableWorkflowCursor: async (_, cursor) => cursor,
    runDurableSourceChunk: async ({ runId, cursor, deliveryStep }) => {
      let enabled;
      switch (cursor.source) {
        case "calton":
          enabled = caltonRetentionRun(deliveryStep) === runId;
          break;
        case "autorecycler":
          enabled = deliveryStep?.runId === runId && arioOrdinaryCaptureEnabled();
          break;
        case "pullnsave":
          enabled = deliveryStep?.runId === runId && pullNSaveCaptureEnabled();
          break;
        case "pickapartva":
          enabled = Boolean(configuredPickapartvaCapture(deliveryStep?.runId, cursor));
          break;
        default:
          enabled = configuredProviderReceipts(cursor.source, runId, deliveryStep, "unused") !== null;
      }
      if (cursor.source === "pyp") pypModes.push(pyp.observingPassivePypCalls());
      calls.push({ source: cursor.source, deliveryStep: deliveryStep ?? null, enabled });
      return { status: "deferred", cursor, message: "fixture" };
    },
  }));
  const compiled = process.env.TEST_COMPILED_WORKFLOW === "1";
  if (compiled) {
    const loader = require("@workflow/next/loader").default;
    Bun.plugin({
      name: "Next Workflow step loader",
      setup(builder) {
        builder.onLoad({ filter: /vehicle-steps[.]ts$/ }, async ({path}) => {
          const contents = await loader.call({resourcePath:path}, await Bun.file(path).text());
          return {contents, loader:"js"};
        });
      },
    });
  }
  const { runDurableSourceChunkStep } = await import("./src/workflows/vehicle-steps");
  if (compiled) {
    const stepId = "step//./src/workflows/vehicle-steps//runDurableSourceChunkStep";
    assert.equal(runDurableSourceChunkStep.stepId,stepId);
    assert.equal(globalThis[Symbol.for("@workflow/core//registeredSteps")].get(stepId),runDurableSourceChunkStep);
  }
  const sources = ${JSON.stringify(sources)};
  const runId = ${JSON.stringify(runId)};
  const dedicated = {
    calton:"CALTON_PASSIVE_CAPTURE",
    autorecycler:"AUTORECYCLER_PASSIVE_CAPTURE",
    pullnsave:"PULLNSAVE_PASSIVE_CAPTURE",
    pickapartva:"PICKAPARTVA_PASSIVE_CAPTURE",
  };
  process.env.CRAWL_BUDGET_ORIGIN = "https://junkyard-index-rewrite-crawlbudget-fixture.augusdogus.workers.dev";
  process.env.CRAWL_BUDGET_VERCEL_KEY = "0".repeat(64);
  function select(source, vercel, environment) {
    if (vercel) process.env.VERCEL = vercel;
    else delete process.env.VERCEL;
    process.env.VERCEL_ENV = environment;
    delete process.env.ORDINARY_PROVIDER_RECEIPT_SOURCES;
    delete process.env.PYP_CENSUS_DAY;
    delete process.env.PYP_FIELD_DAY;
    delete process.env.PYP_SHARED_BUDGET;
    delete process.env.PYP_NATIVE_ARCHIVE_KEY;
    for (const key of Object.values(dedicated)) delete process.env[key];
    if (dedicated[source]) process.env[dedicated[source]] = "true";
    else if (source) process.env.ORDINARY_PROVIDER_RECEIPT_SOURCES = source;
  }
  const withheld = { deliveryStep: null, enabled: false };
  const captured = { deliveryStep: { runId, ...metadata }, enabled: true };
  async function caseOf(source, selection, vercel, environment, expected) {
    select(selection, vercel, environment);
    const count = metadataCalls;
    const result = await runDurableSourceChunkStep(runId, { source, phase:"start" });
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
  await caseOf("pullnsave", "pullnsave,central", "1", "production", withheld);
  await caseOf("pickapartva", "pickapartva,central", "1", "production", withheld);
  await caseOf("oemgarage", "oemgarage", "1", "production", withheld);
  await caseOf("alshned", undefined, "1", "production", { deliveryStep: captured.deliveryStep, enabled: false });
  const today = new Date().toISOString().slice(0, 10);
  for (const [source, vercel, env, day, passive] of [
    ["pyp", "1", "production", today, true],
    ["pyp", "1", "production", undefined, false],
    ["pyp", "1", "production", "2000-01-01", false],
    ["pyp", "1", "preview", today, false],
    ["pyp", undefined, "production", today, false],
    ["row52", "1", "production", today, false],
  ]) {
    select(undefined, vercel, env);
    if (day) process.env.PYP_CENSUS_DAY = day;
    const before = pypReceipts.length;
    const count = metadataCalls;
    await runDurableSourceChunkStep(runId, { source, phase: "start" });
    assert.equal(pypReceipts.length - before, Number(passive));
    assert.equal(metadataCalls - count, Number(passive));
    if (source === "pyp") assert.equal(pypModes.at(-1), passive);
    if (passive) assert.deepEqual(pypReceipts.at(-1), {
      day: today,
      deliveryStep: { runId, ...metadata },
      census: { calls: [], overflow: 0 },
    });
  }
  select(undefined, "1", "production");
  process.env.PYP_CENSUS_DAY = today;
  process.env.PYP_FIELD_DAY = today;
  await runDurableSourceChunkStep(runId, { source: "pyp", phase: "start" });
  assert.equal(pypModes.at(-1), false);
  console.log(JSON.stringify({ cases: calls.length, metadataCalls, captures: calls.filter(row => row.enabled).length, pypReceipts: pypReceipts.length }));
`;

test.each([false, true])(
  "ordinary Workflow passes opt-in metadata (compiled=%s)",
  (compiled) => {
    const result = Bun.spawnSync([process.execPath, "--eval", script], {
      cwd: process.cwd(),
      env: {
        ...process.env,
        TEST_COMPILED_WORKFLOW: compiled ? "1" : "0",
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
      cases: sources.length * 4 + 13,
      metadataCalls: sources.length + 3,
      captures: sources.length,
      pypReceipts: 2,
    });
  },
);
