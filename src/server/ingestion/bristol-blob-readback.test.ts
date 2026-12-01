import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

test("negotiates original receipt bytes through the Blob SDK and rejects changed or encoded readbacks", () => {
  // Vercel uses Node fetch, which decodes the body and preserves the wire headers.
  const fixture = fileURLToPath(
    new URL("./bristol-blob-readback.test-support.ts", import.meta.url),
  );
  const run = spawnSync("node", ["--import", "tsx", fixture], {
    encoding: "utf8",
    timeout: 10_000,
    env: { NODE_ENV: "test", PATH: process.env.PATH },
  });
  expect({ status: run.status, stderr: run.stderr }).toEqual({
    status: 0,
    stderr: "",
  });
});
