import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import {
  ordinaryProviderDigest as hash,
  ordinaryProviderDirectory,
} from "../../src/server/ingestion/ordinary-provider-archive";

const parent = "10000000-0000-4000-8000-000000000001";
const prior = "10000000-0000-4000-8000-000000000002";
const startedAt = Date.parse("2026-12-02T07:00:00Z");

test("binds the winning catalog to parent-and-source IDs returned by the ledger", async () => {
  const directory = await mkdtemp(join(tmpdir(), "single-catalog-close-"));
  const body = "<html>ordinary parser input</html>";
  const raw = JSON.stringify({
    version: 1,
    encoding: "parser-input-utf8",
    source: "army",
    step: { runId: parent, stepId: "fixture", attempt: 1 },
    checkpoint: {
      beforeSha256: hash("start"),
      afterSha256: hash("terminal"),
      pagesBefore: 0,
      pagesAfter: 1,
      snapshotSha256: hash("accepted membership"),
    },
    attempts: [
      {
        target: "https://armysauto.com/self-service-inventory/",
        method: "GET",
        requestSha256: hash(""),
        sentAt: startedAt + 10,
        receivedAt: startedAt + 20,
        finishedAt: startedAt + 30,
        status: 200,
        document: {
          text: body,
          bytes: Buffer.byteLength(body),
          sha256: hash(body),
        },
      },
    ],
  });
  const blobPath =
    ordinaryProviderDirectory("army", parent, 0, 1) +
    hash(raw) +
    "-10000000-0000-4000-8000-000000000003.json.gz";
  const archive = join(directory, "winning.json.gz");
  await Bun.write(archive, gzipSync(raw));

  try {
    for (const source of ["army", "partsgalore"]) {
      const rows = [
        {
          sourceRunId: `${parent}:army`,
          startedAt,
          sourceStartedAt: startedAt,
          completedAt: startedAt + 40,
          commitStartedAt: startedAt + 50,
          publishedAt: startedAt + 60,
          startCursor: "start",
          terminalCursor: "terminal",
          accepted: 207,
          processed: 210,
          duplicates: 0,
          rejected: 3,
        },
        {
          runId: prior,
          sourceRunId: `${prior}:${source}`,
          publishedAt: startedAt - 86_400_000,
          accepted: 207,
        },
      ];
      const script = `
        import { mock } from "bun:test";
        const rows = ${JSON.stringify(rows)};
        mock.module("@libsql/client/web", () => ({
          createClient: () => ({
            execute: async () => ({ rows: [rows.shift()] }),
            close: () => undefined,
          }),
        }));
        process.argv = ${JSON.stringify(["bun", "close-single-catalog.ts", "army", parent, blobPath, archive, directory])};
        await import("./scripts/rewrite/close-single-catalog.ts");
      `;
      const result = Bun.spawnSync([process.execPath, "--eval", script], {
        env: {
          ...process.env,
          TURSO_DATABASE_URL: "http://127.0.0.1:9",
          TURSO_AUTH_TOKEN: "fixture",
        },
      });
      if (source === "army") {
        expect({
          code: result.exitCode,
          error: result.stderr.toString(),
        }).toEqual({
          code: 0,
          error: "",
        });
        const sealed = JSON.parse(result.stdout.toString());
        const manifest = await Bun.file(
          join(directory, sealed.manifestKey),
        ).json();
        expect(manifest.sourceRunId).toBe(`${parent}:army`);
        expect(manifest.predecessor.sourceRunId).toBe(`${prior}:army`);
      } else {
        expect(result.exitCode).toBe(1);
        expect(result.stderr.toString()).toContain(
          "The predecessor source run does not match its parent and source.",
        );
      }
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
