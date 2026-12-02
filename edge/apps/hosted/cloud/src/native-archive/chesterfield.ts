import { parseChesterfieldInventory } from "@junkyard-index/crawlers/chesterfield-inventory";
import { chesterfieldPhotoIdentity } from "@junkyard-index/crawlers/chesterfield-photo";
import { Effect, Option, Schema } from "effect";
import { sha256, type NativeArchive } from "./body.ts";
import { type NativeAttempt, uuid } from "./contract.ts";
import { donor, observedPath, redirectStatus, type ObservationStore } from "./observation.ts";

const catalog = sha256("https://chesterfieldauto.com/search-our-inventory-by-location");

const allowed = (url: URL | null) =>
  !!url &&
  !url.username &&
  !url.password &&
  !url.hash &&
  (url.origin === "https://api.yardsmartapp.com" ||
    url.origin === "https://cap-uploads-production.s3.amazonaws.com");

export function resolvedLocation(value: string | undefined, previous: string) {
  const url = value?.trim() ? URL.parse(value, previous) : null;

  return url && allowed(url) ? sha256(url.href) : null;
}

export function observedPhoto<E, F>(
  a: NativeAttempt,
  rawDonor: string,
  previous: string | undefined,
  sentAt: number,
  store: ObservationStore<E>,
  archive: Pick<NativeArchive<F>, "readIfSize">,
) {
  return Effect.gen(function* () {
    const parsed = Schema.decodeUnknownOption(Schema.fromJsonString(donor), {
      onExcessProperty: "error",
    })(rawDonor);

    if (
      Option.isNone(parsed) ||
      a.source !== "chesterfield" ||
      a.method !== "GET" ||
      !allowed(URL.parse(a.url))
    )
      return null;
    const info = parsed.value;

    if (a.localYards.length !== 1 || a.localYards[0] !== info.yard) return null;
    const predecessor = previous ?? info.catalogAttemptId;

    if (!Schema.is(uuid)(predecessor) || predecessor === a.attemptId) return null;
    const parent = yield* store.find(predecessor);

    if (
      !parent ||
      parent.identity.stack !== a.stack ||
      parent.identity.source !== a.source ||
      parent.identity.runId !== a.runId ||
      parent.witness.finishedAt > sentAt
    )
      return null;
    const receipt = parent.witness.outcome;

    if (previous !== undefined) {
      if (
        receipt.kind !== "redirect" ||
        !Schema.is(redirectStatus)(receipt.status) ||
        receipt.hop >= 4 ||
        receipt.locationSha256 !== sha256(a.url) ||
        !Schema.toEquivalence(donor)(info, receipt.donor)
      )
        return null;

      return { donor: info, redirectFrom: previous, hop: receipt.hop + 1 };
    }

    if (
      receipt.kind !== "document" ||
      receipt.contentType !== "text/html" ||
      receipt.sha256 !== info.catalogSha256 ||
      parent.identity.method !== "POST" ||
      parent.identity.targetSha256 !== catalog ||
      parent.identity.localYards.length ||
      info.originalTargetSha256 !== sha256(a.url) ||
      !chesterfieldPhotoIdentity(a.url)
    )
      return null;
    const bytes = yield* archive.readIfSize(observedPath(parent.identity), receipt.size);

    if (!bytes || bytes.length !== receipt.size || sha256(bytes) !== receipt.sha256) return null;

    const matches = yield* Effect.try(() => {
      const rows = parseChesterfieldInventory(
        new TextDecoder("utf-8", { fatal: true }).decode(bytes),
      );

      const donors = rows.filter((row) => row.stock === info.stock && row.yard === info.yard);

      return (
        donors.length === 1 &&
        donors[0]?.images.find((url) => chesterfieldPhotoIdentity(url) !== null) === a.url
      );
    }).pipe(Effect.orElseSucceed(() => false));

    return matches ? { donor: info, redirectFrom: null, hop: 1 } : null;
  });
}

// The authenticated ordinary producer supplies its full pixel-decode witness.
// Check the original byte boundaries and format again before immutable storage.
export function matchesPhoto(bytes: Uint8Array, type: string) {
  const b = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);

  if (type === "image/jpeg")
    return (
      b.length > 4 && b.readUIntBE(0, 3) === 0xffd8ff && b.readUInt16BE(b.length - 2) === 0xffd9
    );

  return (
    type === "image/png" &&
    b.length >= 45 &&
    b.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])) &&
    b.readUInt32BE(8) === 13 &&
    b.toString("ascii", 12, 16) === "IHDR" &&
    b.readUInt32BE(16) > 0 &&
    b.readUInt32BE(20) > 0 &&
    b.readUInt32BE(16) * b.readUInt32BE(20) <= 16_000_000 &&
    b.subarray(-12).equals(Buffer.from("0000000049454e44ae426082", "hex"))
  );
}
