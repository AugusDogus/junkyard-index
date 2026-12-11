import { expect, test } from "bun:test";
import { z } from "zod/v4";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NEXT_SEARCH_WINDOW } from "../../lib/search-observation-period";
import { sha256 } from "../rewrite-receipts/storage";
import { receiptWindow } from "../rewrite-receipts/window";
import { admissionKey, ledgerKey } from "./ledger";
import { supplementPath } from "./supplement";

test("the bundled candidate CLI archives raw Redis replies and exact witness bytes", async () => {
  const dir = await mkdtemp(join(tmpdir(), "candidate-cli-"));
  const start = NEXT_SEARCH_WINDOW;
  const window = receiptWindow(start);
  const bytes = Buffer.from('{"synthetic":true}');
  const digest = sha256(bytes);
  const owner = "1".repeat(64);
  const fields = [
    "slot:15",
    owner + ":pending",
    "predicate:1",
    owner,
    "slot:0",
    owner + ":" + digest,
  ];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const path = new URL(request.url).pathname;
      if (request.method === "GET") {
        if (path !== "/" + window.blobPrefix + supplementPath(0))
          return new Response(null, { status: 404 });
        return new Response(bytes, {
          headers: {
            "content-type": "application/json",
            etag: '"fixture"',
            "content-length": String(bytes.length),
          },
        });
      }
      const body: unknown = await request.json();
      if (path === "/") {
        const [, key] = z.tuple([z.literal("hgetall"), z.string()]).parse(body);
        return Response.json({
          result: key === ledgerKey(0, start) ? fields : [],
        });
      }
      const gets = z.array(z.tuple([z.literal("get"), z.string()])).parse(body);
      return Response.json(
        gets.map(([, key]) => {
          if (key === admissionKey(0, start)) return { result: owner };
          if (key === window.statusKey(supplementPath(0)))
            return { result: "stored:" + digest };
          return { result: null };
        }),
      );
    },
  });
  try {
    const build = await Bun.build({
      entrypoints: [
        "candidate-results",
        "observation-receipts",
        "search-hour-stages",
      ].map(
        (name) =>
          new URL(
            "../../../scripts/rewrite/archive-" + name + ".ts",
            import.meta.url,
          ).pathname,
      ),
      target: "bun",
      outdir: dir,
    });
    expect(build.success).toBe(true);
    const preload = join(dir, "fixture.js");
    // Keep the real Redis SDK and Blob parser, and serve their responses on loopback.
    await writeFile(
      preload,
      `
      import { spyOn, setSystemTime } from "bun:test";
      import * as undici from "undici";
      setSystemTime(new Date(${window.writeEnd}));
      spyOn(undici, "fetch").mockImplementation((url, init) =>
        fetch(new URL(new URL(url).pathname, ${JSON.stringify(server.url.origin)}), init));
    `,
    );
    const archive = join(dir, "witness");
    const run = Bun.spawn(
      [
        process.execPath,
        "--preload",
        preload,
        join(dir, "archive-candidate-results.js"),
        "archive",
        "witness",
        archive,
        "2026-12-03T00:00:00Z",
      ],
      {
        cwd: dir,
        env: {
          UPSTASH_REDIS_REST_URL: server.url.origin,
          UPSTASH_REDIS_REST_TOKEN: "fixture",
          BLOB_READ_WRITE_TOKEN: "vercel_blob_rw_fixture_synthetic",
        },
        stderr: "pipe",
        stdout: "pipe",
      },
    );
    expect(await new Response(run.stderr).text()).toBe("");
    expect(await run.exited).toBe(0);
    expect(await readFile(join(archive, "000.json"))).toEqual(bytes);
    const emptySlots = Array.from({ length: 16 }, () => null);
    const empty = {
      admission: null,
      predicates: [null, null],
      slots: emptySlots,
      witness: null,
    };
    const ledger: unknown = JSON.parse(
      await readFile(join(archive, "candidate-ledger.json"), "utf8"),
    );
    expect(ledger).toEqual({
      windowStart: start,
      rows: [
        {
          admission: owner,
          predicates: [null, owner],
          slots: [
            owner + ":" + digest,
            ...emptySlots.slice(1, 15),
            owner + ":pending",
          ],
          witness: "stored:" + digest,
        },
        ...Array.from({ length: 47 }, () => empty),
      ],
    });
  } finally {
    await server.stop(true);
    await rm(dir, { recursive: true, force: true });
  }
});
