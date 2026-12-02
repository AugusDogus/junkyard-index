import { Effect, Option, Result, Schema, Stream } from "effect";
import { HttpServerResponse, type HttpServerRequest } from "effect/http";
import { archiveNativeBytes, readNativeBody, sha256, type NativeArchive } from "./body.ts";
import { nativeUpload, provenance, type NativeSource } from "./contract.ts";
import { matchesPhoto, observedPhoto, resolvedLocation } from "./chesterfield.ts";
import {
  interval,
  observedPath,
  redirectStatus,
  type ObservationStore,
  type Witness,
} from "./observation.ts";
import { archivePolicy, isChesterfieldCatalog } from "./policy.ts";

const emptyHash = sha256("");

const timestamp = (header: string | undefined) =>
  header && /^\d{1,16}$/.test(header) ? Number(header) : null;

const headers = { "cache-control": "private, no-store" };

const reply = (status: number, hash?: string) =>
  HttpServerResponse.empty({
    status,
    headers: hash ? { ...headers, etag: '"' + hash + '"' } : headers,
  });

function emptyUpload(request: HttpServerRequest.HttpServerRequest) {
  const length = request.headers["content-length"];

  if (length !== undefined && length !== "0") return Effect.succeed(false);

  return request.stream.pipe(
    Stream.filter((bytes) => bytes.length > 0),
    Stream.runHead,
    Effect.map(Option.isNone),
  );
}

export function receiveObservedAttempt<E, F>(
  request: HttpServerRequest.HttpServerRequest,
  source: typeof NativeSource.Type,
  id: string,
  store: ObservationStore<E>,
  archive: NativeArchive<F>,
) {
  return Effect.gen(function* () {
    const claim = nativeUpload(request, source, id);

    if (!claim) return reply(400);

    const { attempt, response } = claim,
      h = request.headers;

    const parsed = Schema.decodeUnknownOption(interval)({
      sentAt: timestamp(h["x-native-sent-at"]),
      receivedAt: timestamp(h["x-native-received-at"]),
      finishedAt: timestamp(h["x-native-finished-at"]),
    });

    if (Option.isNone(parsed)) return reply(400);
    const times = parsed.value;

    if (
      times.finishedAt < times.receivedAt ||
      times.receivedAt < times.sentAt ||
      new Date(times.sentAt).toISOString().slice(0, 10) !== attempt.day
    )
      return reply(400);
    const identity = provenance(attempt);
    const rawDonor = h["x-native-donor"];

    const photo =
      rawDonor === undefined
        ? null
        : yield* observedPhoto(
            attempt,
            rawDonor,
            h["x-native-redirect-from"],
            times.sentAt,
            store,
            archive,
          );

    const policy = archivePolicy(attempt, "observe");

    if (rawDonor !== undefined ? !photo : !policy || h["x-native-redirect-from"] !== undefined)
      return reply(415);

    const record = (outcome: Witness["outcome"]) =>
      store.save({ identity, witness: { ...times, outcome } });

    const save = (outcome: Witness["outcome"]) =>
      record(outcome).pipe(Effect.map((ok) => (ok ? reply(204, response.sha256) : reply(409))));

    if (response.status !== 200) {
      const redirect = Schema.decodeUnknownOption(redirectStatus)(response.status);
      const location = resolvedLocation(h["x-native-location"], attempt.url);

      const outcome =
        photo && Option.isSome(redirect) && location
          ? {
              kind: "redirect" as const,
              status: redirect.value,
              locationSha256: location,
              ...photo,
            }
          : policy?.optional404 && response.status === 404 && !h["x-native-location"]
            ? { kind: "negative" as const, status: 404 as const }
            : null;

      if (
        !outcome ||
        response.sha256 !== emptyHash ||
        response.contentType !== "application/octet-stream"
      )
        return reply(400);

      if (!(yield* emptyUpload(request))) return reply(400);

      return yield* save(outcome);
    }

    if (h["x-native-location"] !== undefined) return reply(400);

    if (
      photo
        ? !["image/png", "image/jpeg"].includes(response.contentType) ||
          h["x-native-decoded-sha256"] !== response.sha256
        : !policy?.media.includes(response.contentType)
    )
      return reply(415);

    if (policy && !policy.retain) {
      const size = timestamp(h["x-native-size"]);

      if (
        !size ||
        size > policy.limit ||
        response.sha256 === emptyHash ||
        !(yield* emptyUpload(request))
      )
        return reply(400);

      return yield* save({ kind: "observation", ...response, status: 200, size });
    }

    const body = yield* readNativeBody(request, photo ? 4_000_000 : (policy?.limit ?? 0)).pipe(
      Effect.result,
    );

    if (Result.isFailure(body)) return reply(body.failure);
    const bytes = body.success;

    if (sha256(bytes) !== response.sha256 || (photo && !matchesPhoto(bytes, response.contentType)))
      return reply(400);

    // The receipt identifies the catalog POST even after its private URL is discarded.
    const catalog =
      attempt.method === "POST" && isChesterfieldCatalog(attempt)
        ? { chesterfieldCatalogTargetSha256: identity.targetSha256 }
        : {};

    const fields = {
      status: 200 as const,
      contentType: response.contentType,
      sha256: response.sha256,
      size: bytes.length,
    };

    // Claim the immutable observation before creating its object. An interrupted
    // upload stays unreadable until an identical retry verifies the stored bytes.
    const outcome = photo
      ? { kind: "photo" as const, ...fields, ...photo }
      : { kind: "document" as const, ...fields, ...catalog };

    if (!(yield* record(outcome))) return reply(409);

    if (!(yield* archiveNativeBytes(archive, observedPath(identity), bytes, response.sha256)))
      return reply(409);

    return reply(204, response.sha256);
  }).pipe(Effect.catch(() => Effect.succeed(reply(503))));
}
