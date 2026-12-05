import { createHash } from "node:crypto";
import { Effect, Schema } from "effect";
import {
  AlsautoPublication,
  alsautoPublicationIdentity,
  alsautoRunId,
  prepareAlsautoPublication,
} from "./publication.ts";
import { conflict } from "../publication/source-policy.ts";

export const AlsautoRelease = Schema.Struct({
  source: Schema.Literal("alsauto"),
  day: AlsautoPublication.fields.day,
  legacyRunId: AlsautoPublication.fields.legacyRunId,
  candidateRunId: AlsautoPublication.fields.runId,
  manifestSha256: AlsautoPublication.fields.archiveDigest,
});

type Release = typeof AlsautoRelease.Type;

type Prior =
  | { kind: "first"; accepted: number; publishedAt: number; runId: string }
  | { kind: "retry"; accepted: number };

export const readAlsautoPublication = Effect.fnUntraced(function* <E, R>(
  pointer: Release,
  prior: Prior,
  read: (key: string, maxBytes: number) => Effect.Effect<Uint8Array, E, R>,
) {
  const prefix = "archive/alsauto/" + pointer.day + "/" + pointer.legacyRunId + "/";
  const bytes = yield* read(prefix + "manifest/" + pointer.manifestSha256, 16384);

  if (createHash("sha256").update(bytes).digest("hex") !== pointer.manifestSha256)
    return yield* conflict("Franklin ordinary manifest differs from its immutable address.");

  const utf8 = (raw: Uint8Array) =>
    Effect.try({
      try: () => new TextDecoder("utf-8", { fatal: true }).decode(raw),
      catch: () => conflict("Franklin archive contains invalid UTF-8."),
    });

  const release = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(AlsautoPublication))(
    yield* utf8(bytes),
    { onExcessProperty: "error" },
  );

  const id = alsautoPublicationIdentity(release);

  if (
    id.closureSha256 !== pointer.manifestSha256 ||
    release.day !== pointer.day ||
    release.legacyRunId !== pointer.legacyRunId ||
    release.runId !== pointer.candidateRunId ||
    release.runId !== alsautoRunId(release.legacyRunId + ":alsauto") ||
    release.predecessor.accepted !== prior.accepted ||
    (prior.kind === "first" && prior.publishedAt !== release.predecessor.publishedAt) ||
    (prior.kind === "first" &&
      prior.runId !== release.predecessor.sourceRun &&
      prior.runId !== alsautoRunId(release.predecessor.sourceRun))
  )
    return yield* conflict(
      "The sealed Franklin run, day or predecessor differs from the requested publication.",
    );
  const raw = yield* read(prefix + "cursor/" + release.archiveDigest, 16 * 1024 * 1024);
  const prepared = yield* prepareAlsautoPublication(release, yield* utf8(raw));

  return {
    ...prepared,
    previousPublishedAt: release.predecessor.publishedAt,
    evidence: {
      archiveSha256: release.archiveDigest,
      controls: release.controls,
      accepted: release.accepted,
    },
  };
});
