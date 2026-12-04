import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";

test("Node startup installs the request guard for each catalog enrollment mode", () => {
  // Isolate the process-wide dispatcher and Sentry initialization from other tests.
  const script = `
    import assert from "node:assert/strict";
    import { mock } from "bun:test";
    import { getGlobalDispatcher } from "undici-dispatcher";
    mock.module("@sentry/nextjs", () => ({ init() {}, captureRequestError() {} }));
    const { register } = await import("./src/instrumentation");
    const before = getGlobalDispatcher();
    await register();
    assert.notEqual(getGlobalDispatcher(), before);
  `;
  for (const selector of [
    "ARMY_SCHEDULED_DAYS",
    "ARMY_ORDINARY_DAY",
    "PARTSGALORE_SCHEDULED_DAYS",
  ]) {
    const run = spawnSync(process.execPath, ["--no-env-file", "-e", script], {
      env: {
        PATH: process.env.PATH,
        NODE_ENV: "test",
        NEXT_RUNTIME: "nodejs",
        VERCEL_ENV: "production",
        [selector]: new Date().toISOString().slice(0, 10),
      },
      encoding: "utf8",
      timeout: 10000,
    });
    expect(run.status, run.stdout + run.stderr).toBe(0);
  }
});
