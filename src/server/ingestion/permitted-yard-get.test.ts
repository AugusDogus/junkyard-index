import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";

test("enforces crawler permits on the Node HTTP transport used by Vercel", () => {
  const result = spawnSync(
    "node",
    ["--import", "tsx", "--test", "src/server/ingestion/yard-permits.node.ts"],
    { encoding: "utf8", timeout: 15000 },
  );
  expect(result.status, result.stdout + result.stderr).toBe(0);
}, 20000);
