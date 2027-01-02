import { expect, test } from "bun:test";
import { resolve } from "node:path";

const script = `
  import { spyOn } from "bun:test";
  import { Effect } from "effect";
  import { runIngestionEffect } from "./src/server/ingestion/runtime";
  import { streamUpullRPartsInventory } from "./src/server/ingestion/upullrparts-connector";

  const fetched = spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(async () => new Response("direct"), { preconnect: () => undefined }),
  );
  const outcome = await runIngestionEffect(
    streamUpullRPartsInventory({
      loadState: async () => undefined,
      onBatch: () => Effect.void,
    }),
  ).then(() => "read", String);
  console.log(JSON.stringify({ outcome, requests: fetched.mock.calls.length }));
  process.exit(0);
`;

test.each(["", "   "])(
  "the crawler runtime keeps INGESTION_PROXY_URL=%j blank and sends nothing",
  async (value) => {
    const child = Bun.spawn([process.execPath, "-e", script], {
      cwd: resolve(import.meta.dirname, "../../.."),
      env: {
        PATH: process.env.PATH,
        SKIP_ENV_VALIDATION: "1",
        INGESTION_PROXY_URL: value,
      },
      stdout: "pipe",
      stderr: "inherit",
    });
    const output = await new Response(child.stdout).text();
    expect(await child.exited).toBe(0);
    const result: unknown = JSON.parse(output.trim().split("\n").at(-1) ?? "");
    expect(result).toMatchObject({ requests: 0 });
    expect(output).toContain("set but blank");
  },
  30_000,
);
