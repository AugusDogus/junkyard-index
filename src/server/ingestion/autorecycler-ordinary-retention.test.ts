import { expect, test } from "bun:test";
import { gunzipSync } from "node:zlib";
import type { AutorecyclerCursor } from "./autorecycler-cursor";
import { arioOrdinaryObservations } from "./autorecycler-ordinary-observation";
import {
  arioOrdinaryCodes,
  configuredArioOrdinaryCapture,
} from "./autorecycler-ordinary-retention";
import { ordinaryProviderDigest as hash } from "./ordinary-provider-archive";

const runId = "10000000-0000-4000-8000-000000000001";
const delivery = { runId, stepId: "fixture-step", attempt: 1 };
const asOf = Date.parse("2026-12-03T07:00:00Z");
const cursor = {
  source: "autorecycler",
  phase: "ario-read",
  offset: 0,
  closing: false,
  statePath: null,
  freshness: { asOf, legacy: {}, eligibleYards: [] },
} satisfies AutorecyclerCursor;

test("retains one physical 429 and its winning retry boundary only in opted-in production", async () => {
  const captureEnv = {
    VERCEL: process.env.VERCEL,
    VERCEL_ENV: process.env.VERCEL_ENV,
    AUTORECYCLER_PASSIVE_CAPTURE: process.env.AUTORECYCLER_PASSIVE_CAPTURE,
  };
  const output: { pathname: string; raw: Buffer }[] = [];
  const write = async (pathname: string, bytes: Buffer) => {
    output.push({ pathname, raw: gunzipSync(bytes) });
  };

  try {
    process.env.VERCEL = "1";
    process.env.VERCEL_ENV = "preview";
    process.env.AUTORECYCLER_PASSIVE_CAPTURE = "true";
    expect(
      configuredArioOrdinaryCapture(delivery, runId, cursor, "unused", write),
    ).toBeNull();
    process.env.VERCEL_ENV = "production";
    expect(
      configuredArioOrdinaryCapture(undefined, runId, cursor, "unused", write),
    ).toBeNull();
    const capture = configuredArioOrdinaryCapture(
      delivery,
      runId,
      cursor,
      "unused",
      write,
    );
    if (!capture) throw Error("Ordinary Ario fixture should be enrolled.");
    const retryAt = asOf + 3_600_100;
    await capture.run(async () => {
      arioOrdinaryObservations.getStore()?.push({
        trace: {
          target: "https://ario.autorecycler.io/",
          method: "GET",
          sends: 1,
          sentAt: asOf,
          receivedAt: asOf + 100,
          finishedAt: asOf + 100,
          status: 429,
        },
        requestSha256: hash(""),
        yards: [],
        offset: null,
        challenge: false,
      });
    });
    await capture.checkpoint(
      {
        before: "before ordinary retry",
        after: "after ordinary retry",
        pagesBefore: 0,
        pagesAfter: 0,
        snapshotSha256: hash("empty"),
      },
      { ...cursor, retryAt },
      { session: { key: "never-retain-credentials" } },
      [],
    );
    const [saved] = output;
    if (!saved) throw Error("Ordinary fixture has no saved checkpoint.");
    expect(output.length).toBe(1);
    expect(saved.pathname).toBe(
      `ario-ordinary/v1/${runId}/${hash(saved.raw)}.json.gz`,
    );
    expect(saved.raw.toString()).not.toContain("never-retain-credentials");
    const archive = JSON.parse(saved.raw.toString());
    expect(archive).toMatchObject({
      before: { offset: 0, retryAt: null },
      after: { offset: 0, retryAt },
      pagesBefore: 0,
      pagesAfter: 0,
      retryAt,
      physical: [{ status: 429, challenge: false, offset: null }],
      closed: null,
    });
    expect(arioOrdinaryCodes.length).toBe(2);
  } finally {
    for (const [key, value] of Object.entries(captureEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});
