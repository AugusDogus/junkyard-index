import { expect, test } from "bun:test";

// Isolate module mocks so other workflow tests keep the real ingestion functions.
const script = `
  import { mock } from "bun:test";
  mock.module("server-only", () => ({}));
  const workflow = await import("workflow");
  let metadataCalls = 0;
  mock.module("workflow", () => ({
    ...workflow,
    getStepMetadata: () => {
      metadataCalls++;
      return { stepId: "calton-fixture-step", attempt: 2 };
    },
  }));
  const calls = [];
  const ingestion = await import("./src/server/ingestion/durable-ingestion");
  mock.module("./src/server/ingestion/durable-ingestion", () => ({
    ...ingestion,
    resolveDurableWorkflowCursor: async (_, cursor) => cursor,
    runDurableSourceChunk: async (params) => {
      calls.push(params.deliveryStep ?? null);
      return { status: "deferred", cursor: params.cursor, message: "fixture" };
    },
  }));
  const { runDurableSourceChunkStep } = await import("./src/workflows/vehicle-steps");
  const { caltonRetentionRun } = await import("./src/server/ingestion/calton-ordinary-retention");
  const runId = "ec5e64cc-0174-4b59-9e8c-879a7601f05d";
  const cursor = { source: "calton" };
  const retained = [];
  for (const opts of [
    { VERCEL: "1", VERCEL_ENV: "production", CALTON_PASSIVE_CAPTURE: undefined },
    { VERCEL: "1", VERCEL_ENV: "preview", CALTON_PASSIVE_CAPTURE: "true" },
    { VERCEL: undefined, VERCEL_ENV: "production", CALTON_PASSIVE_CAPTURE: "true" },
    { VERCEL: "1", VERCEL_ENV: "production", CALTON_PASSIVE_CAPTURE: "true" },
  ]) {
    for (const [key, value] of Object.entries(opts)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await runDurableSourceChunkStep(runId, cursor);
    retained.push(caltonRetentionRun(calls.at(-1) ?? undefined));
  }
  console.log(JSON.stringify({ metadataCalls, calls, retained }));
`;

test("the Calton workflow passes collector identity only for opted-in production", () => {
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

  const runId = "ec5e64cc-0174-4b59-9e8c-879a7601f05d";
  const line = result.stdout.toString().trim().split("\n").at(-1) ?? "null";
  expect(JSON.parse(line)).toEqual({
    metadataCalls: 1,
    calls: [
      null,
      null,
      null,
      { runId, stepId: "calton-fixture-step", attempt: 2 },
    ],
    retained: [null, null, null, runId],
  });
});
