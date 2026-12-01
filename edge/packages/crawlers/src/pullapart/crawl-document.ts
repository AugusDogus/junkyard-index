import { Effect, Equal, Schema } from "effect";
import { isPullapartRequest, type PullapartRequest } from "./request.ts";

export class PullapartCrawlRejected extends Schema.TaggedError<PullapartCrawlRejected>()(
  "PullapartCrawlRejected",
  {
    kind: Schema.Literals(["blocked", "response", "manifest", "enrichment", "closure"]),
    message: Schema.String,
  },
) {}

export type PullapartRead<E, R> = (request: PullapartRequest) => Effect.Effect<
  {
    readonly request: PullapartRequest;
    readonly status: number;
    readonly body: string;
  },
  E,
  R
>;

export const reject = (kind: PullapartCrawlRejected["kind"], message: string) =>
  new PullapartCrawlRejected({ kind, message });

export function checkPullapartIds(ids: readonly number[]) {
  return (
    ids.length > 0 &&
    ids.every((id) => Number.isSafeInteger(id) && id > 0) &&
    new Set(ids).size === ids.length
  );
}

const document = Effect.fnUntraced(function* <E, R>(
  read: PullapartRead<E, R>,
  request: PullapartRequest,
) {
  if (!isPullapartRequest(request))
    return yield* reject(
      "manifest",
      "Pull-A-Part request has an invalid locator or transport identity.",
    );
  const reply = yield* read(request);

  if (!Equal.equals(reply.request, request))
    return yield* reject(
      "response",
      "The archived response does not match the requested Pull-A-Part method, URL, body and yard.",
    );

  if (
    reply.status === 429 ||
    reply.status === 403 ||
    /<title[^>]*>\s*(?:just a moment|access denied|attention required)/iu.test(
      reply.body.slice(0, 4096),
    )
  )
    return yield* reject(
      "blocked",
      "Pull-A-Part blocked this request. Stop dispatch and preserve the prior inventory.",
    );

  return reply;
});

export const requiredDocument = Effect.fnUntraced(function* <E, R>(
  read: PullapartRead<E, R>,
  request: PullapartRequest,
) {
  const reply = yield* document(read, request);

  if (reply.status !== 200)
    return yield* reject(
      "response",
      "Required Pull-A-Part document returned HTTP " + reply.status + ".",
    );

  return reply.body;
});

export const optionalDocument = Effect.fnUntraced(function* <E, R>(
  read: PullapartRead<E, R>,
  request: PullapartRequest,
) {
  const reply = yield* document(read, request);

  if (reply.status === 404) return null;

  if (reply.status !== 200)
    return yield* reject("response", "Pull-A-Part enrichment returned HTTP " + reply.status + ".");

  return reply.body;
});
