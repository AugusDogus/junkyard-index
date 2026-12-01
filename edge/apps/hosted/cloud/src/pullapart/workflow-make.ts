import {
  pullapartRequest,
  type PullapartRequest,
} from "@junkyard-index/crawlers/pullapart-request";
import type { PullapartRead } from "@junkyard-index/crawlers/pullapart-crawl-document";
import { decodeDetail, decodeImage } from "@junkyard-index/crawlers/pullapart-wire";
import { Effect, Schema } from "effect";
import { requestHash } from "./receipt.ts";
import { workflowError } from "./workflow-run.ts";
import { objectDigest } from "./workflow-store.ts";

const checksum = Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/));
const target = Schema.Struct({ locID: Schema.Int, ticketID: Schema.Int, lineID: Schema.Int });
const batchSize = 128;
export const targets = Schema.Array(target).check(Schema.isMaxLength(batchSize));

export type Target = typeof target.Type;

export type Seal = { digest: string; status: number } | null;

// Reject a malformed optional enrichment before authorizing another physical request.
export function checkedSeal(reply: { request: PullapartRequest; body: string; status: number }) {
  return Effect.gen(function* () {
    if (reply.status === 200 && reply.request.kind === "detail") yield* decodeDetail(reply.body);

    if (reply.status === 200 && reply.request.kind === "image") yield* decodeImage(reply.body);

    return { digest: objectDigest(reply.body), status: reply.status };
  });
}

export function sealedRead<E>(
  day: string,
  archive: PullapartRead<E, never>,
  seals: ReadonlyMap<string, Seal>,
) {
  return (request: PullapartRequest) =>
    Effect.gen(function* () {
      const seal = seals.get(requestHash(day, request));

      if (seal === undefined)
        return yield* workflowError("Pull-A-Part document was never acquired for this make.");
      const reply = yield* archive(request);

      if (seal && (seal.status !== reply.status || seal.digest !== objectDigest(reply.body)))
        return yield* workflowError(
          "Pull-A-Part body differs from its immutable native checkpoint.",
        );

      return reply;
    });
}

export interface MakeCheckpoint {
  <A, I, E>(
    name: string,
    schema: Schema.Codec<A, I>,
    work: Effect.Effect<A, E>,
  ): Effect.Effect<A, E | Schema.SchemaError>;
}

interface MakePorts<E> {
  acquire: (request: PullapartRequest) => Effect.Effect<Seal, E>;
  plan: (seal: Seal) => Effect.Effect<{ enrichments: readonly Target[] }, E>;
  stage: (seals: ReadonlyMap<string, Seal>) => Effect.Effect<string, E>;
  putTargets: (index: number, page: readonly Target[]) => Effect.Effect<string, E>;
  getTargets: (index: number, digest: string) => Effect.Effect<readonly Target[], E>;
}

export function runMakeSteps<E>(
  day: string,
  locationId: number,
  makeId: number,
  step: MakeCheckpoint,
  ports: MakePorts<E>,
) {
  return Effect.gen(function* () {
    const key = "make-" + makeId;
    const search = pullapartRequest.search(locationId, makeId);
    const selection = yield* ports.acquire(search);
    const seals = new Map<string, Seal>([[requestHash(day, search), selection]]);

    const manifest = yield* step(
      key + "-plan",
      Schema.Array(checksum),
      Effect.gen(function* () {
        const { enrichments } = yield* ports.plan(selection);
        const pages: string[] = [];

        for (let i = 0; i < enrichments.length; i += batchSize)
          pages.push(yield* ports.putTargets(pages.length, enrichments.slice(i, i + batchSize)));

        return pages;
      }),
    );

    for (const [index, digest] of manifest.entries()) {
      const entries = yield* step(
        key + "-targets-" + index,
        targets,
        ports.getTargets(index, digest),
      );

      for (const entry of entries) {
        for (const request of [pullapartRequest.detail(entry), pullapartRequest.image(entry)])
          seals.set(requestHash(day, request), yield* ports.acquire(request));
      }
    }

    return yield* step(key + "-canonical", checksum, ports.stage(seals));
  });
}
