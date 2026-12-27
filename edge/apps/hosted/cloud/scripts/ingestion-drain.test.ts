import { describe, expect, test } from "bun:test";
import { Schema } from "effect";
import { OPS_WEBHOOK_SIGNATURE_HEADER, signOpsWebhookBody } from "../src/telemetry/ops-webhook.ts";
import {
  clearDrain,
  DEFAULT_DRAIN_FETCH_TIMEOUT_MS,
  DEFAULT_DRAIN_TTL_MS,
  drainAndWait,
  resolveDailyIngestionUrl,
  runDrainCommand,
  type DrainFetch,
} from "./ingestion-drain.ts";

const OpsWebhookEnvelope = Schema.Struct({
  id: Schema.NonEmptyString,
  event: Schema.Literal("deploy.ingestion_drain_warning"),
  key: Schema.NonEmptyString,
  timestamp: Schema.NonEmptyString,
  data: Schema.Struct({
    command: Schema.Literals(["drain", "clear"]),
    phase: Schema.Literals(["config", "resolve_url", "drain_request", "clear_request"]),
    error: Schema.NonEmptyString,
    status: Schema.optionalKey(Schema.Number),
    sha: Schema.optionalKey(Schema.String),
    runUrl: Schema.optionalKey(Schema.String),
  }),
});

interface RecordedWebhookCall {
  readonly url: string;
  readonly method: string;
  readonly redirect: RequestRedirect | undefined;
  readonly signature: string | null;
  readonly hasSignal: boolean;
  readonly body: string;
}

const TEST_WEBHOOK_URL = "https://ops.example.invalid/webhooks/deploy";
const TEST_WEBHOOK_SECRET = "test-drain-ops-secret";

function makeWebhookRecorder(responseFactory?: () => Promise<Response> | Response) {
  const calls: RecordedWebhookCall[] = [];

  const webhookFetchFn: DrainFetch = async (url, init) => {
    const headers = new Headers(init?.headers);
    const body = Schema.is(Schema.String)(init?.body) ? init.body : "";

    calls.push({
      url,
      method: init?.method ?? "GET",
      redirect: init?.redirect,
      signature: headers.get(OPS_WEBHOOK_SIGNATURE_HEADER),
      hasSignal: init?.signal instanceof AbortSignal,
      body,
    });

    if (responseFactory) return await responseFactory();

    return new Response("accepted", { status: 202 });
  };

  return { calls, webhookFetchFn };
}

function makeHangingFetch() {
  let aborted = false;

  const fetchFn: DrainFetch = (_url, init) =>
    new Promise<Response>((_resolve, reject) => {
      const signal = init?.signal;

      if (!signal) {
        reject(new Error("Expected AbortSignal on hanging fetch"));

        return;
      }

      if (signal.aborted) {
        aborted = true;
        reject(signal.reason instanceof Error ? signal.reason : new Error("Aborted"));

        return;
      }

      signal.addEventListener(
        "abort",
        () => {
          aborted = true;
          reject(signal.reason instanceof Error ? signal.reason : new Error("Aborted"));
        },
        { once: true },
      );
    });

  return { fetchFn, getAborted: () => aborted };
}

describe("ingestion-drain CI helper", () => {
  test("uses a 15-second default per-fetch timeout", () => {
    expect(DEFAULT_DRAIN_FETCH_TIMEOUT_MS).toBe(15_000);
  });

  test("resolves DailyIngestion URL from explicit override or Cloudflare workers.dev subdomain API", async () => {
    expect(
      await resolveDailyIngestionUrl({
        DAILY_INGESTION_URL: "https://daily-ingestion.example.workers.dev/",
      }),
    ).toBe("https://daily-ingestion.example.workers.dev");

    const fetchStub: DrainFetch = async (url, init) => {
      expect(url).toBe("https://api.cloudflare.com/client/v4/accounts/acct-123/workers/subdomain");
      expect(init?.signal instanceof AbortSignal).toBe(true);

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
      readonly hasSignal: boolean;
    }> = [];

    let statusCalls = 0;

    const fetchStub: DrainFetch = async (url, init) => {
      const method = init?.method ?? "GET";
      const headers = new Headers(init?.headers);

      calls.push({
        method,
        url,
        auth: headers.get("authorization"),
        hasSignal: init?.signal instanceof AbortSignal,
      });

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

    const webhook = makeWebhookRecorder();

    const waited = await drainAndWait({
      baseUrl: "https://daily-ingestion.example.workers.dev",
      operatorKey: "secret-key",
      fetchFn: fetchStub,
      webhookFetchFn: webhook.webhookFetchFn,
      opsWebhook: { url: TEST_WEBHOOK_URL, secret: TEST_WEBHOOK_SECRET },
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
      webhookFetchFn: webhook.webhookFetchFn,
      opsWebhook: { url: TEST_WEBHOOK_URL, secret: TEST_WEBHOOK_SECRET },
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
    expect(calls.every((c) => c.hasSignal)).toBe(true);
    expect(webhook.calls).toHaveLength(0);
  });

  test("drainAndWait stops polling at waitTimeoutMs bound and tolerates HTTP 404 on first pre-drain deploy", async () => {
    let nowMs = 1_700_000_000_000;

    const busyFetch: DrainFetch = async (_url, init) => {
      expect(init?.signal instanceof AbortSignal).toBe(true);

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

    const webhook = makeWebhookRecorder();
    const preDrainFetch: DrainFetch = async () => new Response("not found", { status: 404 });

    expect(
      await drainAndWait({
        baseUrl: "https://daily-ingestion.example.workers.dev",
        operatorKey: "secret-key",
        fetchFn: preDrainFetch,
        webhookFetchFn: webhook.webhookFetchFn,
        opsWebhook: { url: TEST_WEBHOOK_URL, secret: TEST_WEBHOOK_SECRET },
        log: () => {},
      }),
    ).toEqual({ outcome: "unsupported_pre_drain" });

    expect(
      await clearDrain({
        baseUrl: "https://daily-ingestion.example.workers.dev",
        operatorKey: "secret-key",
        fetchFn: preDrainFetch,
        webhookFetchFn: webhook.webhookFetchFn,
        opsWebhook: { url: TEST_WEBHOOK_URL, secret: TEST_WEBHOOK_SECRET },
        log: () => {},
      }),
    ).toEqual({ outcome: "unsupported_pre_drain" });

    expect(webhook.calls).toHaveLength(0);
  });

  test("POST /drain returning HTTP 500 warns via log and ops webhook and exits cleanly", async () => {
    const warnings: string[] = [];
    const webhook = makeWebhookRecorder();

    const failingFetch: DrainFetch = async () =>
      new Response("upstream unavailable", { status: 500 });

    const result = await runDrainCommand("drain", {
      env: {
        DAILY_INGESTION_URL: "https://daily-ingestion.example.workers.dev",
        INGESTION_OPERATOR_KEY: "secret-key",
        JUNKYARD_OPS_WEBHOOK_URL: TEST_WEBHOOK_URL,
        JUNKYARD_OPS_WEBHOOK_SECRET: TEST_WEBHOOK_SECRET,
        GITHUB_SHA: "abcdef1234567890",
        GITHUB_RUN_ID: "4242",
        GITHUB_SERVER_URL: "https://github.com",
        GITHUB_REPOSITORY: "AugusDogus/junkyard-index",
      },
      fetchFn: failingFetch,
      webhookFetchFn: webhook.webhookFetchFn,
      log: () => {},
      warn: (msg) => warnings.push(msg),
    });

    expect(result.outcome).toBe("warning");

    if (result.outcome === "warning") {
      expect(result.phase).toBe("drain_request");
      expect(result.status).toBe(500);
      expect(result.error).toContain("HTTP 500");
    }

    expect(warnings.some((msg) => msg.includes("POST /drain") && msg.includes("500"))).toBe(true);
    expect(webhook.calls).toHaveLength(1);

    const delivery = webhook.calls[0];
    expect(delivery?.url).toBe(TEST_WEBHOOK_URL);
    expect(delivery?.method).toBe("POST");
    expect(delivery?.redirect).toBe("manual");
    expect(delivery?.hasSignal).toBe(true);
    expect(delivery?.signature).toBe(signOpsWebhookBody(delivery?.body ?? "", TEST_WEBHOOK_SECRET));

    const envelope = Schema.decodeUnknownSync(Schema.fromJsonString(OpsWebhookEnvelope))(
      delivery?.body ?? "{}",
    );

    expect(envelope.data.command).toBe("drain");
    expect(envelope.data.phase).toBe("drain_request");
    expect(envelope.data.status).toBe(500);
    expect(envelope.data.sha).toBe("abcdef1234567890");
    expect(envelope.data.runUrl).toBe(
      "https://github.com/AugusDogus/junkyard-index/actions/runs/4242",
    );
  });

  test("POST /drain hanging past fetchTimeoutMs aborts on timeout, warns via log and ops webhook, and exits cleanly", async () => {
    const warnings: string[] = [];
    const webhook = makeWebhookRecorder();
    const hanging = makeHangingFetch();

    const result = await runDrainCommand("drain", {
      env: {
        DAILY_INGESTION_URL: "https://daily-ingestion.example.workers.dev",
        INGESTION_OPERATOR_KEY: "secret-key",
        JUNKYARD_OPS_WEBHOOK_URL: TEST_WEBHOOK_URL,
        JUNKYARD_OPS_WEBHOOK_SECRET: TEST_WEBHOOK_SECRET,
      },
      fetchFn: hanging.fetchFn,
      webhookFetchFn: webhook.webhookFetchFn,
      fetchTimeoutMs: 30,
      log: () => {},
      warn: (msg) => warnings.push(msg),
    });

    expect(hanging.getAborted()).toBe(true);
    expect(result.outcome).toBe("warning");

    if (result.outcome === "warning") {
      expect(result.phase).toBe("drain_request");
      expect(result.error).toMatch(/timed out|timeout|abort/iu);
    }

    expect(warnings.some((msg) => msg.includes("POST /drain"))).toBe(true);
    expect(webhook.calls).toHaveLength(1);

    const envelope = Schema.decodeUnknownSync(Schema.fromJsonString(OpsWebhookEnvelope))(
      webhook.calls[0]?.body ?? "{}",
    );

    expect(envelope.data.command).toBe("drain");
    expect(envelope.data.phase).toBe("drain_request");
  });

  test("failed worker URL lookup (HTTP error or timeout) warns via log and ops webhook and exits cleanly", async () => {
    const warnings: string[] = [];
    const webhook = makeWebhookRecorder();

    const cfFailFetch: DrainFetch = async () => new Response("forbidden", { status: 403 });

    const result = await runDrainCommand("drain", {
      env: {
        INGESTION_OPERATOR_KEY: "secret-key",
        CLOUDFLARE_ACCOUNT_ID: "acct-123",
        CLOUDFLARE_API_TOKEN: "tok-123",
        JUNKYARD_OPS_WEBHOOK_URL: TEST_WEBHOOK_URL,
        JUNKYARD_OPS_WEBHOOK_SECRET: TEST_WEBHOOK_SECRET,
      },
      fetchFn: cfFailFetch,
      webhookFetchFn: webhook.webhookFetchFn,
      log: () => {},
      warn: (msg) => warnings.push(msg),
    });

    expect(result.outcome).toBe("warning");

    if (result.outcome === "warning") {
      expect(result.phase).toBe("resolve_url");
      expect(result.error).toContain("403");
    }

    expect(warnings.some((msg) => msg.includes("403"))).toBe(true);
    expect(webhook.calls).toHaveLength(1);

    const envelope = Schema.decodeUnknownSync(Schema.fromJsonString(OpsWebhookEnvelope))(
      webhook.calls[0]?.body ?? "{}",
    );

    expect(envelope.data.command).toBe("drain");
    expect(envelope.data.phase).toBe("resolve_url");

    const timeoutWarnings: string[] = [];
    const timeoutWebhook = makeWebhookRecorder();
    const hanging = makeHangingFetch();

    const timeoutResult = await runDrainCommand("clear", {
      env: {
        INGESTION_OPERATOR_KEY: "secret-key",
        CLOUDFLARE_ACCOUNT_ID: "acct-123",
        CLOUDFLARE_API_TOKEN: "tok-123",
        JUNKYARD_OPS_WEBHOOK_URL: TEST_WEBHOOK_URL,
        JUNKYARD_OPS_WEBHOOK_SECRET: TEST_WEBHOOK_SECRET,
      },
      fetchFn: hanging.fetchFn,
      webhookFetchFn: timeoutWebhook.webhookFetchFn,
      fetchTimeoutMs: 30,
      log: () => {},
      warn: (msg) => timeoutWarnings.push(msg),
    });

    expect(hanging.getAborted()).toBe(true);
    expect(timeoutResult.outcome).toBe("warning");

    if (timeoutResult.outcome === "warning") {
      expect(timeoutResult.phase).toBe("resolve_url");
      expect(timeoutResult.error).toMatch(/timed out|timeout|abort/iu);
    }

    expect(timeoutWarnings.some((msg) => msg.includes("DailyIngestion URL"))).toBe(true);
    expect(timeoutWebhook.calls).toHaveLength(1);

    const timeoutEnvelope = Schema.decodeUnknownSync(Schema.fromJsonString(OpsWebhookEnvelope))(
      timeoutWebhook.calls[0]?.body ?? "{}",
    );

    expect(timeoutEnvelope.data.command).toBe("clear");
    expect(timeoutEnvelope.data.phase).toBe("resolve_url");
  });

  test("DELETE /drain returning HTTP 500 or timing out warns via log and ops webhook and exits cleanly", async () => {
    const warnings500: string[] = [];
    const webhook500 = makeWebhookRecorder();

    const res500 = await runDrainCommand("clear", {
      env: {
        DAILY_INGESTION_URL: "https://daily-ingestion.example.workers.dev",
        INGESTION_OPERATOR_KEY: "secret-key",
        JUNKYARD_OPS_WEBHOOK_URL: TEST_WEBHOOK_URL,
        JUNKYARD_OPS_WEBHOOK_SECRET: TEST_WEBHOOK_SECRET,
      },
      fetchFn: async () => new Response("boom", { status: 500 }),
      webhookFetchFn: webhook500.webhookFetchFn,
      log: () => {},
      warn: (msg) => warnings500.push(msg),
    });

    expect(res500.outcome).toBe("warning");

    if (res500.outcome === "warning") {
      expect(res500.phase).toBe("clear_request");
      expect(res500.status).toBe(500);
    }

    expect(warnings500.some((msg) => msg.includes("DELETE /drain") && msg.includes("500"))).toBe(
      true,
    );
    expect(webhook500.calls).toHaveLength(1);

    const env500 = Schema.decodeUnknownSync(Schema.fromJsonString(OpsWebhookEnvelope))(
      webhook500.calls[0]?.body ?? "{}",
    );

    expect(env500.data.command).toBe("clear");
    expect(env500.data.phase).toBe("clear_request");
    expect(env500.data.status).toBe(500);

    const warningsTimeout: string[] = [];

    const webhookTimeout = makeWebhookRecorder(() => {
      throw new Error("webhook unreachable");
    });

    const hanging = makeHangingFetch();

    const resTimeout = await runDrainCommand("clear", {
      env: {
        DAILY_INGESTION_URL: "https://daily-ingestion.example.workers.dev",
        INGESTION_OPERATOR_KEY: "secret-key",
        JUNKYARD_OPS_WEBHOOK_URL: TEST_WEBHOOK_URL,
        JUNKYARD_OPS_WEBHOOK_SECRET: TEST_WEBHOOK_SECRET,
      },
      fetchFn: hanging.fetchFn,
      webhookFetchFn: webhookTimeout.webhookFetchFn,
      fetchTimeoutMs: 30,
      log: () => {},
      warn: (msg) => warningsTimeout.push(msg),
    });

    expect(hanging.getAborted()).toBe(true);
    expect(resTimeout.outcome).toBe("warning");

    if (resTimeout.outcome === "warning") {
      expect(resTimeout.phase).toBe("clear_request");
      expect(resTimeout.error).toMatch(/timed out|timeout|abort/iu);
    }

    expect(warningsTimeout.some((msg) => msg.includes("DELETE /drain"))).toBe(true);
    expect(webhookTimeout.calls).toHaveLength(1);

    const envTimeout = Schema.decodeUnknownSync(Schema.fromJsonString(OpsWebhookEnvelope))(
      webhookTimeout.calls[0]?.body ?? "{}",
    );

    expect(envTimeout.data.command).toBe("clear");
    expect(envTimeout.data.phase).toBe("clear_request");
  });

  test("GET /status hanging past fetchTimeoutMs aborts on timeout and lets drainAndWait finish cleanly", async () => {
    let nowMs = 1_700_000_000_000;
    const hangingStatus = makeHangingFetch();
    const logs: string[] = [];

    const fetchStub: DrainFetch = async (url, init) => {
      if (init?.method === "POST" && url.endsWith("/drain")) {
        return Response.json({
          draining: true,
          drainUntil: nowMs + DEFAULT_DRAIN_TTL_MS,
          activePasses: ["op-1"],
          activeOperatorPass: "op-1",
          activeSources: ["urgiis"],
        });
      }

      return await hangingStatus.fetchFn(url, init);
    };

    const result = await drainAndWait({
      baseUrl: "https://daily-ingestion.example.workers.dev",
      operatorKey: "secret-key",
      fetchFn: fetchStub,
      fetchTimeoutMs: 30,
      now: () => nowMs,
      sleep: async (ms) => {
        nowMs += ms;
      },
      pollIntervalMs: 5_000,
      waitTimeoutMs: 5_000,
      log: (msg) => logs.push(msg),
    });

    expect(hangingStatus.getAborted()).toBe(true);
    expect(result.outcome).toBe("timed_out");
    expect(logs.some((msg) => msg.includes("GET /status error"))).toBe(true);
  });

  test("missing INGESTION_OPERATOR_KEY warns via log and ops webhook and exits cleanly", async () => {
    const warnings: string[] = [];
    const webhook = makeWebhookRecorder();

    const result = await runDrainCommand("drain", {
      env: {
        DAILY_INGESTION_URL: "https://daily-ingestion.example.workers.dev",
        JUNKYARD_OPS_WEBHOOK_URL: TEST_WEBHOOK_URL,
        JUNKYARD_OPS_WEBHOOK_SECRET: TEST_WEBHOOK_SECRET,
      },
      webhookFetchFn: webhook.webhookFetchFn,
      log: () => {},
      warn: (msg) => warnings.push(msg),
    });

    expect(result.outcome).toBe("warning");

    if (result.outcome === "warning") {
      expect(result.phase).toBe("config");
      expect(result.error).toContain("INGESTION_OPERATOR_KEY");
    }

    expect(warnings.some((msg) => msg.includes("INGESTION_OPERATOR_KEY"))).toBe(true);
    expect(webhook.calls).toHaveLength(1);

    const envelope = Schema.decodeUnknownSync(Schema.fromJsonString(OpsWebhookEnvelope))(
      webhook.calls[0]?.body ?? "{}",
    );

    expect(envelope.data.command).toBe("drain");
    expect(envelope.data.phase).toBe("config");
  });
});
