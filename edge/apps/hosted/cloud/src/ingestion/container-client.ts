import { Effect, Redacted, Schema } from "effect";
import { CensusVehicle, CensusYard } from "../publication/contracts.ts";
import { ChunkRequest, ChunkResponse } from "./contracts.ts";

class ChunkRunnerError extends Schema.TaggedError<ChunkRunnerError>()("ChunkRunnerError", {
  message: Schema.String,
  transient: Schema.Boolean,
  status: Schema.optionalKey(Schema.Number),
}) {}

export interface ChunkRunner {
  readonly runChunk: (request: ChunkRequest) => Effect.Effect<ChunkResponse, ChunkRunnerError>;
}

const isChunkResponse = Schema.is(ChunkResponse);
const CHUNK_RESPONSE_KEYS = new Set(Object.keys(ChunkResponse.fields));
const CENSUS_YARD_KEYS = new Set(Object.keys(CensusYard.fields));
const CENSUS_VEHICLE_KEYS = new Set(Object.keys(CensusVehicle.fields));
const OBSERVED_VIN_KEYS = new Set(["vin", "locationCode"]);
const BATCH_CONTINUATION_KEYS = new Set(["id", "offset"]);
const YARD_ISSUE_KEYS = new Set(["code", "disposition", "reason"]);
const DEFERRAL_DIAGNOSTIC_KEYS = new Set(["status", "retryAfter", "elapsedMs", "kind", "message"]);
const KERNEL_USAGE_EVENT_KEYS = new Set(["id", "source", "mode", "startedAt", "endedAt"]);

type StrictRecord =
  | ChunkResponse
  | typeof CensusYard.Type
  | typeof CensusVehicle.Type
  | ChunkResponse["observedVins"][number]
  | NonNullable<ChunkResponse["batchContinuation"]>
  | NonNullable<ChunkResponse["yardIssues"]>[number]
  | NonNullable<ChunkResponse["deferral"]>
  | NonNullable<ChunkResponse["kernelUsageEvents"]>[number];

function hasExcessKeys(value: StrictRecord, allowed: ReadonlySet<string>): boolean {
  for (const key in value) {
    if (!allowed.has(key)) return true;
  }

  return false;
}

function isStrictChunkResponse(value: unknown): value is ChunkResponse {
  if (!isChunkResponse(value) || hasExcessKeys(value, CHUNK_RESPONSE_KEYS)) return false;

  if (
    value.batchContinuation !== undefined &&
    hasExcessKeys(value.batchContinuation, BATCH_CONTINUATION_KEYS)
  )
    return false;

  for (const yard of value.yards) {
    if (hasExcessKeys(yard, CENSUS_YARD_KEYS)) return false;
  }

  for (const vehicle of value.vehicles) {
    if (hasExcessKeys(vehicle, CENSUS_VEHICLE_KEYS)) return false;
  }

  for (const row of value.observedVins) {
    if (hasExcessKeys(row, OBSERVED_VIN_KEYS)) return false;
  }

  if (value.yardIssues !== undefined) {
    for (const issue of value.yardIssues) {
      if (hasExcessKeys(issue, YARD_ISSUE_KEYS)) return false;
    }
  }

  if (value.deferral !== undefined && hasExcessKeys(value.deferral, DEFERRAL_DIAGNOSTIC_KEYS)) {
    return false;
  }

  if (value.kernelUsageEvents !== undefined) {
    for (const event of value.kernelUsageEvents) {
      if (hasExcessKeys(event, KERNEL_USAGE_EVENT_KEYS)) return false;
    }
  }

  return true;
}

export interface ChunkRunnerSendResult {
  readonly status: number;
  readonly text: string;
  readonly runnerLabel?: "Container" | "HTTP worker";
  readonly placement?: string | undefined;
  readonly cfRay?: string | undefined;
  readonly upstreamCfRay?: string | undefined;
}

function formatRunnerContext(
  meta: Pick<ChunkRunnerSendResult, "placement" | "cfRay" | "upstreamCfRay">,
  existingMessage: string,
): string {
  const parts: string[] = [];

  if (meta.placement) parts.push(`cf-placement=${meta.placement}`);

  if (meta.cfRay) parts.push(`cf-ray=${meta.cfRay}`);

  if (meta.upstreamCfRay && !existingMessage.includes(meta.upstreamCfRay)) {
    parts.push(`upstream-cf-ray=${meta.upstreamCfRay}`);
  }

  return parts.join(", ");
}

function annotateChunkErrors(
  chunk: ChunkResponse,
  meta: Pick<ChunkRunnerSendResult, "runnerLabel" | "placement" | "cfRay" | "upstreamCfRay">,
): ChunkResponse {
  if (meta.runnerLabel !== "HTTP worker" || chunk.errors.length === 0) return chunk;

  const annotatedErrors = chunk.errors.map((message) => {
    if (message.includes("[HTTP worker")) return message;
    const context = formatRunnerContext(meta, message);

    return context ? `${message} [HTTP worker: ${context}]` : `${message} [HTTP worker]`;
  });

  return { ...chunk, errors: annotatedErrors };
}

function decodeChunkResponse(
  result: ChunkRunnerSendResult,
): Effect.Effect<ChunkResponse, ChunkRunnerError> {
  const { status, text } = result;
  const label = result.runnerLabel ?? "Container";

  if (status < 200 || status >= 300) {
    const context = formatRunnerContext(result, text);
    const prefix = context ? `${label} (${context})` : label;

    return Effect.fail(
      new ChunkRunnerError({
        message: `${prefix} returned HTTP ${status}: ${text.slice(0, 750)}`,
        transient: status >= 500 || status === 429,
        status,
      }),
    );
  }

  let parsed: unknown;

  try {
    parsed = JSON.parse(text);
  } catch (cause) {
    return Effect.fail(
      new ChunkRunnerError({
        message: `Invalid chunk response contract: ${String(cause)}`,
        transient: false,
      }),
    );
  }

  // Fast-path in-place validation avoids cloning large vehicle arrays on Workers,
  // while falling back to decoding when excess properties (e.g. yard `inventoryUrl`)
  // must be stripped before strict census part staging.
  if (isStrictChunkResponse(parsed)) return Effect.succeed(annotateChunkErrors(parsed, result));

  return Schema.decodeUnknownEffect(ChunkResponse)(parsed).pipe(
    Effect.map((decoded) => annotateChunkErrors(decoded, result)),
    Effect.mapError(
      (cause) =>
        new ChunkRunnerError({
          message: `Invalid chunk response contract: ${String(cause)}`,
          transient: false,
        }),
    ),
  );
}

export function containerChunkRunner(
  send: (body: string) => Effect.Effect<ChunkRunnerSendResult>,
): ChunkRunner {
  return {
    runChunk: (request) =>
      send(JSON.stringify(request)).pipe(Effect.flatMap((result) => decodeChunkResponse(result))),
  };
}

export function httpChunkRunner(baseUrl: string, secret: Redacted.Redacted<string>): ChunkRunner {
  const endpoint = `${baseUrl.replace(/\/+$/u, "")}/crawl/chunk`;

  return {
    runChunk: (request) =>
      Effect.gen(function* () {
        const body = JSON.stringify(request);

        const response = yield* Effect.tryPromise({
          try: () =>
            fetch(endpoint, {
              method: "POST",
              headers: {
                "content-type": "application/json",
                authorization: `Bearer ${Redacted.value(secret)}`,
              },
              body,
            }),
          catch: (cause) =>
            new ChunkRunnerError({
              message: `Container chunk request failed: ${cause instanceof Error ? cause.message : String(cause)}`,
              transient: true,
            }),
        });

        const text = yield* Effect.tryPromise({
          try: () => response.text(),
          catch: () =>
            new ChunkRunnerError({
              message: `Container returned HTTP ${response.status}.`,
              transient: response.status >= 500 || response.status === 429,
              status: response.status,
            }),
        });

        return yield* decodeChunkResponse({ status: response.status, text });
      }),
  };
}
