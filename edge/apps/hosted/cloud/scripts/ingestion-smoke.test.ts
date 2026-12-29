import { describe, expect, test } from "bun:test";
import type { DrainFetch } from "./ingestion-drain.ts";
import { runIngestionSmoke } from "./ingestion-smoke.ts";

const PASSING_SMOKE_PAYLOAD = {
  ok: true,
  day: "2026-12-28",
  container: {
    ok: true,
    slot: "smoke",
    source: "gopullit",
    status: 200,
    elapsedMs: 1420,
    chunkStatus: "paused",
  },
  httpWorker: {
    ok: true,
    source: "speedys",
    status: 200,
    elapsedMs: 120,
    chunkStatus: "paused",
    placement: "remote-IAD",
    cfRay: "9a1b2c3d4e5f6789-IAD",
  },
};

describe("ingestion-smoke CI helper", () => {
  test("passes when both Container DO and HTTP Worker smoke checks return 200 ok and writes summary", async () => {
    const requests: Array<{
      readonly url: string;
      readonly method: string;
      readonly auth: string | null;
    }> = [];

    const summaries: string[] = [];

    const fetchFn: DrainFetch = async (url, init) => {
      const headers = new Headers(init?.headers);

      requests.push({
        url,
        method: init?.method ?? "GET",
        auth: headers.get("authorization"),
      });

      return Response.json(PASSING_SMOKE_PAYLOAD, { status: 200 });
    };

    const result = await runIngestionSmoke({
      env: {
        DAILY_INGESTION_URL: "https://junkyard-index-daily-ingestion.example.workers.dev/",
        INGESTION_OPERATOR_KEY: "test-operator-key",
        GITHUB_SHA: "d1cd129e0123456789",
      },
      fetchFn,
      log: () => {},
      writeSummary: (md) => {
        summaries.push(md);
      },
    });

    expect(result.ok).toBe(true);
    expect(result.container.slot).toBe("smoke");
    expect(result.httpWorker.source).toBe("speedys");
    expect(requests).toEqual([
      {
        url: "https://junkyard-index-daily-ingestion.example.workers.dev/smoke",
        method: "POST",
        auth: "Bearer test-operator-key",
      },
    ]);
    expect(summaries).toHaveLength(1);
    expect(summaries[0]).toContain("d1cd129e0");
    expect(summaries[0]).toContain("Container DO");
    expect(summaries[0]).toContain("HTTP Worker");
  });

  test("fails the release immediately when Container DO or HTTP Worker returns HTTP 503", async () => {
    let attempts = 0;
    const summaries: string[] = [];

    const fetchFn: DrainFetch = async () => {
      attempts += 1;

      return Response.json(
        {
          ok: false,
          day: "2026-12-28",
          container: {
            ok: false,
            slot: "smoke",
            source: "gopullit",
            status: 503,
            elapsedMs: 85,
            error: "Container returned HTTP 503: Service not found: Stage",
          },
          httpWorker: {
            ok: true,
            source: "speedys",
            status: 200,
            elapsedMs: 95,
            chunkStatus: "paused",
          },
        },
        { status: 503 },
      );
    };

    await expect(
      runIngestionSmoke({
        env: {
          DAILY_INGESTION_URL: "https://junkyard-index-daily-ingestion.example.workers.dev",
          INGESTION_OPERATOR_KEY: "test-operator-key",
        },
        fetchFn,
        retryDelayMs: 0,
        log: () => {},
        writeSummary: (md) => {
          summaries.push(md);
        },
      }),
    ).rejects.toThrow("HTTP 503");

    expect(attempts).toBe(1);
    expect(summaries).toHaveLength(1);
    expect(summaries[0]).toContain("Service not found: Stage");
  });

  test("retries once on transient 502 propagation error and succeeds on attempt 2", async () => {
    let attempts = 0;
    const sleeps: number[] = [];

    const fetchFn: DrainFetch = async () => {
      attempts += 1;

      if (attempts === 1) {
        return new Response("Bad Gateway", { status: 502 });
      }

      return Response.json(PASSING_SMOKE_PAYLOAD, { status: 200 });
    };

    const result = await runIngestionSmoke({
      env: {
        DAILY_INGESTION_URL: "https://junkyard-index-daily-ingestion.example.workers.dev",
        INGESTION_OPERATOR_KEY: "test-operator-key",
      },
      fetchFn,
      maxAttempts: 2,
      retryDelayMs: 50,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
      log: () => {},
      writeSummary: () => {},
    });

    expect(result.ok).toBe(true);
    expect(attempts).toBe(2);
    expect(sleeps).toEqual([50]);
  });

  test("fails the release when INGESTION_OPERATOR_KEY is missing or HTTP 200 body reports ok: false", async () => {
    await expect(
      runIngestionSmoke({
        env: { DAILY_INGESTION_URL: "https://junkyard-index-daily-ingestion.example.workers.dev" },
        log: () => {},
      }),
    ).rejects.toThrow("INGESTION_OPERATOR_KEY");

    const fetchUnhealthy200: DrainFetch = async () =>
      Response.json(
        {
          ...PASSING_SMOKE_PAYLOAD,
          ok: false,
          httpWorker: {
            ...PASSING_SMOKE_PAYLOAD.httpWorker,
            ok: false,
            error: "bad chunk",
          },
        },
        { status: 200 },
      );

    await expect(
      runIngestionSmoke({
        env: {
          DAILY_INGESTION_URL: "https://junkyard-index-daily-ingestion.example.workers.dev",
          INGESTION_OPERATOR_KEY: "test-operator-key",
        },
        fetchFn: fetchUnhealthy200,
        log: () => {},
        writeSummary: () => {},
      }),
    ).rejects.toThrow("unhealthy runner");
  });
});
