import { describe, expect, test } from "bun:test";
import type { DrainFetch } from "./ingestion-drain.ts";
import {
  DEFAULT_SMOKE_MAX_ATTEMPTS,
  DEFAULT_SMOKE_RETRY_DELAY_MS,
  runIngestionSmoke,
} from "./ingestion-smoke.ts";

const PASSING_SMOKE_PAYLOAD = {
  ok: true,
  day: "2026-12-28",
  container: {
    ok: true,
    slot: "smoke",
    source: "gopullit",
    status: 200,
    elapsedMs: 1420,
  },
  saveWorker: {
    ok: true,
    source: "gopullit",
    status: 200,
    elapsedMs: 40,
    placement: "IAD",
  },
  httpWorker: {
    ok: true,
    source: "speedys",
    status: 200,
    elapsedMs: 120,
    placement: "remote-IAD",
  },
};

const FAILING_STAGE_503 = {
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
  saveWorker: {
    ok: true,
    source: "gopullit",
    status: 200,
    elapsedMs: 40,
    placement: "IAD",
  },
  httpWorker: {
    ok: true,
    source: "speedys",
    status: 200,
    elapsedMs: 95,
  },
};

describe("ingestion-smoke CI helper", () => {
  test("defaults to 3 attempts with 15s delay to absorb rollout NoContainerInstanceError", () => {
    expect(DEFAULT_SMOKE_MAX_ATTEMPTS).toBe(3);
    expect(DEFAULT_SMOKE_RETRY_DELAY_MS).toBe(15_000);
  });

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

  test("retries transient HTTP 503 during rollout and passes once container becomes ready", async () => {
    let attempts = 0;
    const sleeps: number[] = [];

    const fetchFn: DrainFetch = async () => {
      attempts += 1;

      if (attempts === 1) {
        return Response.json(
          {
            ...FAILING_STAGE_503,
            container: {
              ...FAILING_STAGE_503.container,
              error: "Container returned HTTP 503: NoContainerInstanceError",
            },
          },
          { status: 503 },
        );
      }

      return Response.json(PASSING_SMOKE_PAYLOAD, { status: 200 });
    };

    const result = await runIngestionSmoke({
      env: {
        DAILY_INGESTION_URL: "https://junkyard-index-daily-ingestion.example.workers.dev",
        INGESTION_OPERATOR_KEY: "test-operator-key",
      },
      fetchFn,
      retryDelayMs: 25,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
      log: () => {},
      writeSummary: () => {},
    });

    expect(result.ok).toBe(true);
    expect(attempts).toBe(2);
    expect(sleeps).toEqual([25]);
  });

  test("fails the release after 3 attempts on persistent HTTP 503 and writes failure summary once", async () => {
    let attempts = 0;
    const summaries: string[] = [];

    const fetchFn: DrainFetch = async () => {
      attempts += 1;

      return Response.json(FAILING_STAGE_503, { status: 503 });
    };

    await expect(
      runIngestionSmoke({
        env: {
          DAILY_INGESTION_URL: "https://junkyard-index-daily-ingestion.example.workers.dev",
          INGESTION_OPERATOR_KEY: "test-operator-key",
        },
        fetchFn,
        retryDelayMs: 0,
        sleep: async () => {},
        log: () => {},
        writeSummary: (md) => {
          summaries.push(md);
        },
      }),
    ).rejects.toThrow("HTTP 503");

    expect(attempts).toBe(3);
    expect(summaries).toHaveLength(1);
    expect(summaries[0]).toContain("Service not found: Stage");
  });

  test("fails immediately on non-retryable HTTP 401 and when INGESTION_OPERATOR_KEY is missing", async () => {
    await expect(
      runIngestionSmoke({
        env: { DAILY_INGESTION_URL: "https://junkyard-index-daily-ingestion.example.workers.dev" },
        log: () => {},
      }),
    ).rejects.toThrow("INGESTION_OPERATOR_KEY");

    let attempts = 0;

    const fetch401: DrainFetch = async () => {
      attempts += 1;

      return new Response("unauthorized", { status: 401 });
    };

    await expect(
      runIngestionSmoke({
        env: {
          DAILY_INGESTION_URL: "https://junkyard-index-daily-ingestion.example.workers.dev",
          INGESTION_OPERATOR_KEY: "bad-key",
        },
        fetchFn: fetch401,
        retryDelayMs: 0,
        log: () => {},
        writeSummary: () => {},
      }),
    ).rejects.toThrow("HTTP 401");

    expect(attempts).toBe(1);
  });
});
