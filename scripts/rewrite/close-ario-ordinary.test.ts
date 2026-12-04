import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import {
  ARIO_CUSTOMER_YARDS,
  arioLocationCode,
} from "../../src/server/ingestion/autorecycler-ario-yards";
import { arioOrdinaryCodes } from "../../src/server/ingestion/autorecycler-ordinary-retention";
import { ordinaryProviderDigest as hash } from "../../src/server/ingestion/ordinary-provider-archive";

const runId = "10000000-0000-4000-8000-000000000001";
const startedAt = Date.parse("2026-12-02T07:00:00Z");
const step = { runId };
const completedAt = startedAt + 100;
const publishedAt = startedAt + 300;

test("only the accepted ledger claim authorizes a clocked Ario manifest", async () => {
  const folder = await mkdtemp(join(tmpdir(), "ario-close-"));
  async function proof(path: string, value: object) {
    const body = JSON.stringify({ version: 1, step, ...value });
    await Bun.write(join(path, hash(body) + ".json.gz"), gzipSync(body), {
      createPath: true,
    });
  }
  try {
    const input = join(folder, "proof");
    await proof(input, {
      before: { sha256: hash("before") },
      after: { sha256: hash("after"), phase: "ario" },
    });
    for (const yard of ARIO_CUSTOMER_YARDS.filter((y) =>
      arioOrdinaryCodes.includes(arioLocationCode(y)),
    )) {
      await proof(join(input, "yard", yard.slug), {
        code: arioLocationCode(yard),
        checkpointSha256: hash("after"),
        accepted: 1,
        vinSha256: hash("vin"),
      });
    }
    const validClaim = startedAt + 200;
    for (const claim of [null, completedAt - 1, publishedAt + 1, validClaim]) {
      const row = {
        sourceRunId: runId + ":autorecycler",
        startedAt,
        completedAt,
        commitStartedAt: claim,
        publishedAt,
        terminal: "complete",
      };
      const args = [
        "bun",
        "close-ario-ordinary.ts",
        runId,
        input,
        folder,
        "--publication-clock",
      ];
      const script = `
        import { mock } from "bun:test";
        mock.module("@libsql/client/web", () => ({
          createClient: () => ({ execute: () => ({ rows: [${JSON.stringify(row)}] }), close() {} }),
        }));
        process.argv = ${JSON.stringify(args)};
        await import("./scripts/rewrite/close-ario-ordinary.ts");
      `;
      const result = Bun.spawnSync(
        [process.execPath, "--no-env-file", "--eval", script],
        {
          env: {
            ...process.env,
            TURSO_DATABASE_URL: "http://127.0.0.1:9",
            TURSO_AUTH_TOKEN: "fixture",
          },
        },
      );
      if (claim === validClaim) {
        expect({
          code: result.exitCode,
          error: result.stderr.toString(),
        }).toEqual({ code: 0, error: "" });
        const { day, manifest } = JSON.parse(result.stdout.toString());
        const file = Bun.file(
          join(
            folder,
            "archive",
            "autorecycler",
            day,
            runId,
            "manifest",
            manifest,
          ),
        );
        expect((await file.json()).commitStartedAt).toBe(validClaim);
      } else {
        expect(result.exitCode).toBe(1);
        expect(result.stderr.toString()).toContain(
          "lacks a valid commit claim",
        );
      }
    }
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
});
