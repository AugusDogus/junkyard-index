import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";

test("the Node dispatcher prevents an enrolled redirect from reaching the target", () => {
  const run = spawnSync(
    "node",
    [
      "--import",
      "tsx",
      "--test",
      "src/server/ingestion/crawl-origin-guard.node.ts",
    ],
    { encoding: "utf8", timeout: 45_000 },
  );
  expect(
    run.status,
    `signal: ${run.signal}, error: ${run.error?.message}\n${run.stdout}${run.stderr}`,
  ).toBe(0);
}, 60_000);
