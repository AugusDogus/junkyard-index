import { createHash } from "node:crypto";
import { Effect, Schema } from "effect";
import { check, type Control, InvalidPublicVinplusCensus } from "./controls.ts";
import { readPipesCensus } from "./pipes-census.ts";
import { PIPES_MAX_RESPONSE_BYTES } from "./pipes-parser.ts";
import { PIPES_CONFIG_URL, PIPES_SEARCH_URL, PIPES_YARD } from "./pipes-yard.ts";

export { PipesInventoryLag } from "./pipes-census.ts";

const hash = (value: string | Uint8Array) => createHash("sha256").update(value).digest("hex");
const uuid = Schema.String.check(Schema.isUUID(4), Schema.isPattern(/^[a-f0-9-]+$/));
const runBytes = 32 * 1024 * 1024;

type Run = { day: string; runId: string };

function requestAt(run: Run, ordinal: number, control: Control) {
  // The date and ordinal reserve a unique send even if another run races for the same day.
  const slot = hash(JSON.stringify(["pipes", run.day, ordinal]));

  const attemptId = [
    slot.slice(0, 8),
    slot.slice(8, 12),
    "4" + slot.slice(13, 16),
    "8" + slot.slice(17, 20),
    slot.slice(20, 32),
  ].join("-");

  const requestBodySha256 = hash(control.method === "POST" ? control.body : "");

  const logicalKeySha256 = hash(
    JSON.stringify([
      "pipes",
      run.day,
      run.runId,
      ordinal,
      control.method,
      control.target,
      requestBodySha256,
    ]),
  );

  const api = control.target === PIPES_SEARCH_URL || control.target === PIPES_CONFIG_URL;

  return {
    ordinal,
    control,
    contentType:
      control.method === "GET"
        ? null
        : api
          ? "application/json"
          : "application/x-www-form-urlencoded",
    accept: api ? "application/json" : "text/html",
    maximumBytes: PIPES_MAX_RESPONSE_BYTES,
    attempt: {
      ...run,
      source: PIPES_YARD.source,
      stack: "cloudflare" as const,
      method: control.method,
      url: control.target,
      localYards: [PIPES_YARD.code],
      attemptId,
      logicalKeySha256,
      requestBodySha256,
    },
  };
}

export type PipesRequest = ReturnType<typeof requestAt>;

export type PipesDocument = {
  attemptId: string;
  logicalKeySha256: string;
  status: number;
  contentType: string;
  admittedAt: string;
  finishedAt: string;
  bytes: Uint8Array;
  sha256: string;
};

/** The reader must resolve each request through the durable admission ledger and immutable
 * archive. A missing or ambiguous completion stays with its original attempt. */
export function acquirePipesCensus<E, R>(
  run: Run,
  readDocument: (request: PipesRequest) => Effect.Effect<PipesDocument, E, R>,
) {
  return Effect.gen(function* () {
    const start = Date.parse(run.day + "T00:00:00Z");

    if (
      !Schema.is(uuid)(run.runId) ||
      !Number.isFinite(start) ||
      new Date(start).toISOString().slice(0, 10) !== run.day
    )
      return yield* new InvalidPublicVinplusCensus({
        message: "Pipes acquisition requires a UTC date and original run UUID.",
      });

    let pages = 0;
    let bytes = 0;
    let previousFinish = start;

    const census = yield* readPipesCensus((control) =>
      Effect.gen(function* () {
        if (pages >= 512 || bytes > runBytes - PIPES_MAX_RESPONSE_BYTES)
          return yield* new InvalidPublicVinplusCensus({
            message: "Pipes has no remaining request or full-response byte allowance.",
          });
        const request = requestAt(run, pages, control);
        const doc = yield* readDocument(request);
        const admitted = Date.parse(doc.admittedAt);
        const finished = Date.parse(doc.finishedAt);

        if (
          doc.attemptId !== request.attempt.attemptId ||
          doc.logicalKeySha256 !== request.attempt.logicalKeySha256 ||
          !Number.isFinite(admitted) ||
          !Number.isFinite(finished) ||
          admitted < previousFinish ||
          finished < admitted ||
          finished >= start + 86_400_000 ||
          doc.status !== 200 ||
          doc.contentType !== request.accept ||
          !doc.bytes.length ||
          doc.bytes.length > request.maximumBytes ||
          hash(doc.bytes) !== doc.sha256
        )
          return yield* new InvalidPublicVinplusCensus({
            message:
              "Pipes document differs from the expected completed attempt at ordinal " +
              pages +
              ".",
          });
        previousFinish = finished;
        pages++;
        bytes += doc.bytes.length;

        return yield* check(() =>
          new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(doc.bytes),
        );
      }),
    );

    return { ...census, pages, bytes };
  });
}
