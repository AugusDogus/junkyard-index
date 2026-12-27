import { describe, expect, test } from "bun:test";
import {
  clearDrain,
  DEFAULT_DRAIN_TTL_MS,
  drainAndWait,
  resolveDailyIngestionUrl,
  type DrainFetch,
} from "./ingestion-drain.ts";

describe("ingestion-drain CI helper", () => {
  test("resolves DailyIngestion URL from explicit override or Cloudflare workers.dev subdomain API", async () => {
    expect(
      await resolveDailyIngestionUrl({
        DAILY_INGESTION_URL: "https://daily-ingestion.example.workers.dev/",
      }),
    ).toBe("https://daily-ingestion.example.workers.dev");

    const fetchStub: DrainFetch = async (url) => {
      expect(url).toBe("https://api.cloudflare.com/client/v4/accounts/acct-123/workers/subdomain");

      return Response.json({ result: { subdomain: "augusdogus" }, success: true });
    };

    expect(
      await resolveDailyIngestionUrl(
        {
          CLOUDFLARE_ACCOUNT_ID: "acct-123",
          CLOUDFLARE_API_TOKEN: "tok-123",
        },
        fetchStub,
      ),
    ).toBe("https://junkyard-index-daily-ingestion.augusdogus.workers.dev");
  });

  test("drainAndWait sends POST /drain, polls GET /status until idle, and clearDrain sends DELETE /drain", async () => {
    let nowMs = 1_700_000_000_000;

    const calls: Array<{
      readonly method: string;
      readonly url: string;
      readonly auth: string | null;
    }> = [];

    let statusCalls = 0;

    const fetchStub: DrainFetch = async (url, init) => {
      const method = init?.method ?? "GET";
      const headers = new Headers(init?.headers);
      calls.push({ method, url, auth: headers.get("authorization") });

      if (method === "POST" && url.endsWith("/drain")) {
        return Response.json({
          draining: true,
          drainUntil: nowMs + DEFAULT_DRAIN_TTL_MS,
          activePasses: ["op-1"],
          activeOperatorPass: "op-1",
          activeSources: ["urgiis"],
        });
      }

      if (method === "GET" && url.endsWith("/status")) {
        statusCalls += 1;

        if (statusCalls === 1) {
          return Response.json({
            drain: {
              active: true,
              drainUntil: nowMs + DEFAULT_DRAIN_TTL_MS,
              activeOperatorPass: null,
              activeSources: ["urgiis"],
            },
          });
        }

        return Response.json({
          drain: {
            active: true,
            drainUntil: nowMs + DEFAULT_DRAIN_TTL_MS,
            activeOperatorPass: null,
            activeSources: [],
          },
        });
      }

      if (method === "DELETE" && url.endsWith("/drain")) {
        return Response.json({
          draining: false,
          drainUntil: null,
          resumedPasses: ["op-2"],
          activePasses: [],
          activeSources: [],
        });
      }

      return new Response("not found", { status: 404 });
    };

    const waited = await drainAndWait({
      baseUrl: "https://daily-ingestion.example.workers.dev",
      operatorKey: "secret-key",
      fetchFn: fetchStub,
      now: () => nowMs,
      sleep: async (ms) => {
        nowMs += ms;
      },
      pollIntervalMs: 5_000,
      waitTimeoutMs: 60_000,
      log: () => {},
    });

    expect(waited).toEqual({
      outcome: "idle",
      drainUntil: 1_700_000_010_000 + DEFAULT_DRAIN_TTL_MS,
      polls: 2,
      elapsedMs: 10_000,
    });

    const cleared = await clearDrain({
      baseUrl: "https://daily-ingestion.example.workers.dev",
      operatorKey: "secret-key",
      fetchFn: fetchStub,
      log: () => {},
    });

    expect(cleared).toEqual({
      outcome: "cleared",
      resumedPasses: ["op-2"],
    });

    expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual([
      "POST https://daily-ingestion.example.workers.dev/drain",
      "GET https://daily-ingestion.example.workers.dev/status",
      "GET https://daily-ingestion.example.workers.dev/status",
      "DELETE https://daily-ingestion.example.workers.dev/drain",
    ]);
    expect(calls.every((c) => c.auth === "Bearer secret-key")).toBe(true);
  });

  test("drainAndWait stops polling at waitTimeoutMs bound and tolerates HTTP 404 on first pre-drain deploy", async () => {
    let nowMs = 1_700_000_000_000;

    const busyFetch: DrainFetch = async (_url, init) => {
      if (init?.method === "POST") {
        return Response.json({
          draining: true,
          drainUntil: nowMs + DEFAULT_DRAIN_TTL_MS,
          activePasses: ["op-1"],
          activeOperatorPass: "op-1",
          activeSources: ["urgiis"],
        });
      }

      return Response.json({
        drain: {
          active: true,
          drainUntil: nowMs + DEFAULT_DRAIN_TTL_MS,
          activeOperatorPass: "op-1",
          activeSources: ["urgiis"],
        },
      });
    };

    const timedOut = await drainAndWait({
      baseUrl: "https://daily-ingestion.example.workers.dev",
      operatorKey: "secret-key",
      fetchFn: busyFetch,
      now: () => nowMs,
      sleep: async (ms) => {
        nowMs += ms;
      },
      pollIntervalMs: 5_000,
      waitTimeoutMs: 12_000,
      log: () => {},
    });

    expect(timedOut.outcome).toBe("timed_out");

    if (timedOut.outcome === "timed_out") {
      expect(timedOut.elapsedMs).toBe(12_000);
      expect(timedOut.activeOperatorPass).toBe("op-1");
      expect(timedOut.activeSources).toEqual(["urgiis"]);
    }

    const preDrainFetch: DrainFetch = async () => new Response("not found", { status: 404 });

    expect(
      await drainAndWait({
        baseUrl: "https://daily-ingestion.example.workers.dev",
        operatorKey: "secret-key",
        fetchFn: preDrainFetch,
        log: () => {},
      }),
    ).toEqual({ outcome: "unsupported_pre_drain" });

    expect(
      await clearDrain({
        baseUrl: "https://daily-ingestion.example.workers.dev",
        operatorKey: "secret-key",
        fetchFn: preDrainFetch,
        log: () => {},
      }),
    ).toEqual({ outcome: "unsupported_pre_drain" });
  });
});
