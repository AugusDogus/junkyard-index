import { describe, expect, test } from "bun:test";
import { Effect, Option, Redacted, Schema } from "effect";
import { ChunkRequest, IngestionDay } from "./contracts.ts";
import {
  DEFAULT_SMOKE_CONTAINER_SOURCE,
  DEFAULT_SMOKE_HTTP_SOURCE,
  handleIngestionSmokeRequest,
  SMOKE_CONTAINER_SLOT,
} from "./smoke-check.ts";
import { isWorkerHttpSource } from "./worker-http-sources.ts";

const decodeChunkRequest = Schema.decodeUnknownSync(Schema.fromJsonString(ChunkRequest));

function makeSmokeChunkResponseJson(source: string): string {
  return JSON.stringify({
    source,
    status: "paused",
    terminal: false,
    cursor: { source, page: 0 },
    pagesProcessed: 0,
    raw: 0,
    processed: 0,
    rejected: 0,
    duplicateVehicles: 0,
    vehicles: [],
    yards: [],
    observedVins: [],
    errors: [],
  });
}

describe("ingestion post-deploy smoke check", () => {
  test("exercises real Container DO on dedicated smoke slot and HTTP Worker with smoke: true and always stops container", async () => {
    const containerCalls: Array<{
      readonly slotName: string;
      readonly request: ChunkRequest;
      readonly authorization: string;
    }> = [];

    const httpCalls: Array<{
      readonly request: ChunkRequest;
      readonly authorization: string;
    }> = [];

    const stoppedSlots: string[] = [];
    const day = Schema.decodeUnknownSync(IngestionDay)("2026-12-28");

    expect(isWorkerHttpSource(DEFAULT_SMOKE_CONTAINER_SOURCE)).toBe(false);
    expect(isWorkerHttpSource(DEFAULT_SMOKE_HTTP_SOURCE)).toBe(true);

    const response = await Effect.runPromise(
      handleIngestionSmokeRequest(
        {},
        {
          day,
          containerSecret: Option.some(Redacted.make("smoke-container-secret")),
          callContainer: (slotName, body, authorization) =>
            Effect.sync(() => {
              const request = decodeChunkRequest(body);
              containerCalls.push({ slotName, request, authorization });

              return {
                status: 200,
                text: makeSmokeChunkResponseJson(request.source),
              };
            }),
          stopContainer: (slotName) =>
            Effect.sync(() => {
              stoppedSlots.push(slotName);
            }),
          callHttpWorker: (body, authorization) =>
            Effect.sync(() => {
              const request = decodeChunkRequest(body);
              httpCalls.push({ request, authorization });

              return {
                status: 200,
                text: makeSmokeChunkResponseJson(request.source),
                runnerLabel: "HTTP worker" as const,
                placement: "remote-IAD",
                cfRay: "9a1b2c3d4e5f6789-IAD",
              };
            }),
        },
      ),
    );

    expect(response.status).toBe(200);
    expect(response.body.ok).toBe(true);
    expect(response.body.day).toBe("2026-12-28");
    expect(response.body.container?.ok).toBe(true);
    expect(response.body.container?.slot).toBe(SMOKE_CONTAINER_SLOT);
    expect(response.body.container?.source).toBe(DEFAULT_SMOKE_CONTAINER_SOURCE);
    expect(response.body.container?.status).toBe(200);
    expect(response.body.container?.chunkStatus).toBe("paused");
    expect(response.body.httpWorker?.ok).toBe(true);
    expect(response.body.httpWorker?.source).toBe(DEFAULT_SMOKE_HTTP_SOURCE);
    expect(response.body.httpWorker?.status).toBe(200);
    expect(response.body.httpWorker?.placement).toBe("remote-IAD");
    expect(response.body.httpWorker?.cfRay).toBe("9a1b2c3d4e5f6789-IAD");

    expect(containerCalls).toHaveLength(1);
    expect(containerCalls[0]?.slotName).toBe("smoke");
    expect(containerCalls[0]?.authorization).toBe("Bearer smoke-container-secret");
    expect(containerCalls[0]?.request.smoke).toBe(true);
    expect(containerCalls[0]?.request.source).toBe(DEFAULT_SMOKE_CONTAINER_SOURCE);
    expect(containerCalls[0]?.request.runId.startsWith("smoke-container-2026-12-28-")).toBe(true);

    expect(httpCalls).toHaveLength(1);
    expect(httpCalls[0]?.authorization).toBe("Bearer smoke-container-secret");
    expect(httpCalls[0]?.request.smoke).toBe(true);
    expect(httpCalls[0]?.request.source).toBe(DEFAULT_SMOKE_HTTP_SOURCE);
    expect(httpCalls[0]?.request.runId.startsWith("smoke-http-2026-12-28-")).toBe(true);

    expect(stoppedSlots).toEqual(["smoke"]);
  });

  test("returns HTTP 503 when Container DO fails to start (e.g. Service not found: Stage) and still stops smoke slot", async () => {
    const stoppedSlots: string[] = [];
    const day = Schema.decodeUnknownSync(IngestionDay)("2026-12-28");

    const response = await Effect.runPromise(
      handleIngestionSmokeRequest(
        {},
        {
          day,
          containerSecret: Option.some(Redacted.make("smoke-container-secret")),
          callContainer: () =>
            Effect.succeed({
              status: 503,
              text: "Ingestion container Durable Object failed: Error: Service not found: Stage",
            }),
          stopContainer: (slotName) =>
            Effect.sync(() => {
              stoppedSlots.push(slotName);
            }),
          callHttpWorker: (body) =>
            Effect.sync(() => {
              const request = decodeChunkRequest(body);

              return {
                status: 200,
                text: makeSmokeChunkResponseJson(request.source),
                runnerLabel: "HTTP worker" as const,
              };
            }),
        },
      ),
    );

    expect(response.status).toBe(503);
    expect(response.body.ok).toBe(false);
    expect(response.body.container?.ok).toBe(false);
    expect(response.body.container?.slot).toBe("smoke");
    expect(response.body.container?.status).toBe(503);
    expect(response.body.container?.error).toContain("Service not found: Stage");
    expect(response.body.httpWorker?.ok).toBe(true);
    expect(stoppedSlots).toEqual(["smoke"]);
  });

  test("returns HTTP 503 when HTTP Worker chunk fails even if Container DO succeeds", async () => {
    const stoppedSlots: string[] = [];
    const day = Schema.decodeUnknownSync(IngestionDay)("2026-12-28");

    const response = await Effect.runPromise(
      handleIngestionSmokeRequest(
        {},
        {
          day,
          containerSecret: Option.some(Redacted.make("smoke-container-secret")),
          callContainer: (_slot, body) =>
            Effect.sync(() => {
              const request = decodeChunkRequest(body);

              return {
                status: 200,
                text: makeSmokeChunkResponseJson(request.source),
              };
            }),
          stopContainer: (slotName) =>
            Effect.sync(() => {
              stoppedSlots.push(slotName);
            }),
          callHttpWorker: () =>
            Effect.succeed({
              status: 503,
              text: "Ingestion HTTP runner Worker failed: worker script threw",
              runnerLabel: "HTTP worker" as const,
              cfRay: "abcdef1234567890-IAD",
            }),
        },
      ),
    );

    expect(response.status).toBe(503);
    expect(response.body.ok).toBe(false);
    expect(response.body.container?.ok).toBe(true);
    expect(response.body.httpWorker?.ok).toBe(false);
    expect(response.body.httpWorker?.status).toBe(503);
    expect(response.body.httpWorker?.error).toContain("worker script threw");
    expect(stoppedSlots).toEqual(["smoke"]);
  });

  test("rejects mismatched source assignments with HTTP 400 and fails closed when secret is missing", async () => {
    const day = Schema.decodeUnknownSync(IngestionDay)("2026-12-28");
    let containerInvoked = false;
    let httpInvoked = false;

    const baseDispatch = {
      day,
      containerSecret: Option.some(Redacted.make("secret")),
      callContainer: () =>
        Effect.sync(() => {
          containerInvoked = true;

          return { status: 200, text: "" };
        }),
      stopContainer: () => Effect.void,
      callHttpWorker: () =>
        Effect.sync(() => {
          httpInvoked = true;

          return { status: 200, text: "" };
        }),
    };

    const badContainer = await Effect.runPromise(
      handleIngestionSmokeRequest({ containerSource: "speedys" }, baseDispatch),
    );

    expect(badContainer.status).toBe(400);
    expect(badContainer.body.ok).toBe(false);

    const badHttp = await Effect.runPromise(
      handleIngestionSmokeRequest({ httpSource: "gopullit" }, baseDispatch),
    );

    expect(badHttp.status).toBe(400);
    expect(badHttp.body.ok).toBe(false);

    const noSecret = await Effect.runPromise(
      handleIngestionSmokeRequest({}, { ...baseDispatch, containerSecret: Option.none() }),
    );

    expect(noSecret.status).toBe(503);
    expect(noSecret.body.ok).toBe(false);
    expect(noSecret.body.error).toContain("INGESTION_CONTAINER_SECRET");
    expect(containerInvoked).toBe(false);
    expect(httpInvoked).toBe(false);
  });
});
