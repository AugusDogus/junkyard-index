import { createHash } from "node:crypto";
import { Effect, Stream } from "effect";
import { HttpServerResponse, type HttpServerRequest } from "effect/http";
import { nativeUpload, provenance, type NativeAttempt } from "./contract.ts";
import { hollanderCardPolicy } from "./hollander.ts";
import { observedTimes, type interval } from "./observation.ts";

// The archived maxima at these Basic placements were 19.7, 24.9, 21.2, 27.7,
// 22.7, 45.7 and 14.0 MiB. Keep each below its ordinary source cap.
const limits = new Map<string, number>([
  ["aabcoautoparts", 24],
  ["autorecycling", 32],
  ["flap", 26],
  ["nwaupiautoparts", 32],
  ["pascoauto", 27],
  ["strickerauto", 50],
  ["vatchers", 24],
]);

const MiB = 1024 * 1024;
const headers = { "cache-control": "private, no-store" };

const reply = (status: number, sha?: string) =>
  HttpServerResponse.empty({
    status,
    headers: sha ? { ...headers, etag: '"' + sha + '"' } : headers,
  });

function largeCardKey(attemptId: string) {
  return "archive/observed-large/hollanderstores/" + attemptId + "/body";
}

interface ObjectProof {
  key: string;
  size: number;
  checksums: { sha256?: ArrayBuffer };
  customMetadata?: Record<string, string>;
}

interface LargeArchive<E> {
  head(key: string): Effect.Effect<ObjectProof | null, E>;
  create(
    key: string,
    body: Stream.Stream<Uint8Array, Error>,
    size: number,
    sha: string,
    receipt: string,
  ): Effect.Effect<boolean, E>;
}

function receiptFor(
  attempt: NativeAttempt,
  times: typeof interval.Type,
  size: number,
  sha256: string,
) {
  return JSON.stringify({ identity: provenance(attempt), ...times, size, sha256 });
}

function matchesLargeCard(
  object: ObjectProof | null,
  key: string,
  receipt: string,
  size: number,
  sha: string,
) {
  return (
    object?.key === key &&
    object.size === size &&
    object.customMetadata?.receipt === receipt &&
    object.checksums.sha256 !== undefined &&
    Buffer.from(object.checksums.sha256).toString("hex") === sha
  );
}

export function receiveLargeCard<E>(
  request: HttpServerRequest.HttpServerRequest,
  id: string,
  archive: LargeArchive<E>,
) {
  return Effect.gen(function* () {
    const claim = nativeUpload(request, "hollanderstores", id);

    if (!claim) return reply(400);
    const { attempt, response } = claim;
    const h = request.headers;
    const limit = limits.get(attempt.localYards[0] ?? "");

    if (
      !limit ||
      !hollanderCardPolicy(attempt) ||
      response.status !== 200 ||
      response.contentType !== "text/html"
    )
      return reply(415);

    if (
      h["content-encoding"] ||
      h["x-native-location"] ||
      h["x-native-donor"] ||
      h["x-native-redirect-from"]
    )
      return reply(400);
    const size = Number(h["content-length"]);

    if (
      !/^[1-9]\d*$/.test(h["content-length"] ?? "") ||
      !Number.isSafeInteger(size) ||
      size <= 16 * MiB
    )
      return reply(400);

    if (size > limit * MiB) return reply(413);
    const times = observedTimes(h, attempt.day);

    if (!times) return reply(400);
    const sha = response.sha256;
    const key = largeCardKey(attempt.attemptId);
    const receipt = receiptFor(attempt, times, size, sha);
    const existing = yield* archive.head(key);

    if (existing && !matchesLargeCard(existing, key, receipt, size, sha)) return reply(409);

    let count = 0;
    const digest = createHash("sha256");

    const checked = request.stream.pipe(
      Stream.mapError(() => new Error("Interrupted Hollander upload.")),
      Stream.tap((part) =>
        Effect.gen(function* () {
          count += part.length;

          if (count > size)
            return yield* Effect.fail(new Error("Hollander upload exceeds its declared length."));
          digest.update(part);
        }),
      ),
      Stream.concat(
        Stream.drain(
          Stream.fromEffect(
            Effect.suspend(() =>
              count === size && digest.digest("hex") === sha
                ? Effect.void
                : Effect.fail(new Error("Hollander upload size or digest differs.")),
            ),
          ),
        ),
      ),
    );

    if (existing) {
      const valid = yield* Stream.runDrain(checked).pipe(Effect.isSuccess);

      return valid ? reply(204, sha) : reply(400);
    }

    // A single conditional, checksum-verified R2 put commits bytes and witness
    // together. An interrupted stream cannot leave a readable object or multipart upload.
    if (!(yield* archive.create(key, checked, size, sha, receipt))) return reply(409);

    return matchesLargeCard(yield* archive.head(key), key, receipt, size, sha)
      ? reply(204, sha)
      : reply(409);
  }).pipe(Effect.catch(() => Effect.succeed(reply(503))));
}
