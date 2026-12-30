import { describe, expect, test } from "bun:test";
import { Effect, Option, Redacted, Schema } from "effect";
import { ChunkRequest, IngestionDay } from "./contracts.ts";
import { HttpClientResponse } from "effect/http";
import type { AskSaveWorker } from "./remote-save.ts";
import {
  handleIngestionSmokeRequest,
  SMOKE_CONTAINER_SLOT,
  SMOKE_CONTAINER_SOURCE,
  SMOKE_HTTP_SOURCE,
} from "./smoke-check.ts";
import { isWorkerHttpSource } from "./worker-http-sources.ts";

const decodeChunkRequest = Schema.decodeUnknownSync(Schema.fromJsonString(ChunkRequest));

function makeSmokeChunkResponseJson(
  source: string,
  overrides?: {
    readonly status?: "paused" | "complete" | "failed";
    readonly pagesProcessed?: number;
  },
): string {
  return JSON.stringify({
    source,
    status: overrides?.status ?? "paused",
    terminal: false,
    cursor: { source, page: 0 },
    pagesProcessed: overrides?.pagesProcessed ?? 0,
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

/** The save Worker refusing a run no crawl made, from beside the database. */
const askSaveWorker: AskSaveWorker = (request) =>
  Effect.succeed(
    HttpClientResponse.fromWeb(
      request,
      Response.json({ outcome: "refused", message: "Unknown run.", colo: "IAD" }),
    ),
  );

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

    expect(isWorkerHttpSource(SMOKE_CONTAINER_SOURCE)).toBe(false);
    expect(isWorkerHttpSource(SMOKE_HTTP_SOURCE)).toBe(true);

    const response = await Effect.runPromise(
      handleIngestionSmokeRequest({
        day,
        askSaveWorker,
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
      }),
    );

    expect(response.status).toBe(200);
    expect(response.body.ok).toBe(true);
    expect(response.body.day).toBe("2026-12-28");
    expect(response.body.container?.ok).toBe(true);
    expect(response.body.container?.slot).toBe(SMOKE_CONTAINER_SLOT);
    expect(response.body.container?.source).toBe(SMOKE_CONTAINER_SOURCE);
    expect(response.body.container?.status).toBe(200);
    expect(response.body.httpWorker?.ok).toBe(true);
    expect(response.body.httpWorker?.source).toBe(SMOKE_HTTP_SOURCE);
    expect(response.body.httpWorker?.status).toBe(200);
    expect(response.body.httpWorker?.placement).toBe("remote-IAD");
    expect(response.body.httpWorker?.cfRay).toBe("9a1b2c3d4e5f6789-IAD");

    expect(response.body.saveWorker).toMatchObject({ ok: true, status: 200, placement: "IAD" });

    expect(containerCalls).toHaveLength(1);
    expect(containerCalls[0]?.slotName).toBe("smoke");
    expect(containerCalls[0]?.authorization).toBe("Bearer smoke-container-secret");
    expect(containerCalls[0]?.request.smoke).toBe(true);
    expect(containerCalls[0]?.request.source).toBe(SMOKE_CONTAINER_SOURCE);
    expect(containerCalls[0]?.request.runId.startsWith("smoke-container-2026-12-28-")).toBe(true);

    expect(httpCalls).toHaveLength(1);
    expect(httpCalls[0]?.authorization).toBe("Bearer smoke-container-secret");
    expect(httpCalls[0]?.request.smoke).toBe(true);
    expect(httpCalls[0]?.request.source).toBe(SMOKE_HTTP_SOURCE);
    expect(httpCalls[0]?.request.runId.startsWith("smoke-http-2026-12-28-")).toBe(true);

    expect(stoppedSlots).toEqual(["smoke"]);
  });

  test("returns HTTP 503 when Container DO fails to start (e.g. Service not found: Stage) and still stops smoke slot", async () => {
    const stoppedSlots: string[] = [];
    const day = Schema.decodeUnknownSync(IngestionDay)("2026-12-28");

    const response = await Effect.runPromise(
      handleIngestionSmokeRequest({
        day,
        askSaveWorker,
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
      }),
    );

    expect(response.status).toBe(503);
    expect(response.body.ok).toBe(false);
    expect(response.body.container?.ok).toBe(false);
    expect(response.body.container?.slot).toBe("smoke");
    expect(response.body.container?.status).toBe(503);

    if (response.body.container && !response.body.container.ok) {
      expect(response.body.container.error).toContain("Service not found: Stage");
    }

    expect(response.body.httpWorker?.ok).toBe(true);
    expect(stoppedSlots).toEqual(["smoke"]);
  });

  test("returns HTTP 503 when HTTP Worker fails or returns status=failed or non-zero pagesProcessed", async () => {
    const stoppedSlots: string[] = [];
    const day = Schema.decodeUnknownSync(IngestionDay)("2026-12-28");

    const failedStatusResponse = await Effect.runPromise(
      handleIngestionSmokeRequest({
        day,
        askSaveWorker,
        containerSecret: Option.some(Redacted.make("smoke-container-secret")),
        callContainer: (_slot, body) =>
          Effect.sync(() => {
            const request = decodeChunkRequest(body);

            return {
              status: 200,
              text: makeSmokeChunkResponseJson(request.source, { status: "failed" }),
            };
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
              text: makeSmokeChunkResponseJson(request.source, { pagesProcessed: 1 }),
              runnerLabel: "HTTP worker" as const,
            };
          }),
      }),
    );

    expect(failedStatusResponse.status).toBe(503);
    expect(failedStatusResponse.body.ok).toBe(false);
    expect(failedStatusResponse.body.container?.ok).toBe(false);
    expect(failedStatusResponse.body.container?.status).toBe(502);
    expect(failedStatusResponse.body.httpWorker?.ok).toBe(false);
    expect(failedStatusResponse.body.httpWorker?.status).toBe(502);
    expect(stoppedSlots).toEqual(["smoke"]);
  });

  test("returns HTTP 503 when only the save Worker gives no clear answer", async () => {
    const day = Schema.decodeUnknownSync(IngestionDay)("2026-12-28");

    const healthy = (body: string) =>
      Effect.sync(() => ({
        status: 200,
        text: makeSmokeChunkResponseJson(decodeChunkRequest(body).source),
      }));

    const response = await Effect.runPromise(
      handleIngestionSmokeRequest({
        day,
        askSaveWorker: (request) =>
          Effect.succeed(HttpClientResponse.fromWeb(request, new Response(null, { status: 500 }))),
        containerSecret: Option.some(Redacted.make("smoke-container-secret")),
        callContainer: (_slot, body) => healthy(body),
        stopContainer: () => Effect.void,
        callHttpWorker: (body) =>
          Effect.map(healthy(body), (answer) => ({
            ...answer,
            runnerLabel: "HTTP worker" as const,
          })),
      }),
    );

    expect(response.status).toBe(503);
    expect(response.body.container?.ok).toBe(true);
    expect(response.body.httpWorker?.ok).toBe(true);
    expect(response.body.saveWorker).toMatchObject({ ok: false, status: 503 });
  });

  test("fails closed with HTTP 503 when INGESTION_CONTAINER_SECRET is unset", async () => {
    const day = Schema.decodeUnknownSync(IngestionDay)("2026-12-28");
    let containerInvoked = false;
    let httpInvoked = false;

    const noSecret = await Effect.runPromise(
      handleIngestionSmokeRequest({
        day,
        askSaveWorker,
        containerSecret: Option.none(),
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
      }),
    );

    expect(noSecret.status).toBe(503);
    expect(noSecret.body.ok).toBe(false);
    expect(noSecret.body.error).toContain("INGESTION_CONTAINER_SECRET");
    expect(containerInvoked).toBe(false);
    expect(httpInvoked).toBe(false);
  });
});
