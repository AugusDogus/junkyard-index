import { constants as bufferLimits } from "node:buffer";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { Schema } from "effect";
import type { CandidateHourInput } from "./candidate-witness-hour.ts";
import { readPrivate, requirePrivateDirectory } from "./observation-files.ts";
import { CaptureFailed } from "./private-capture.ts";
import type { CorpusFile, SearchReleaseCorpusInput } from "./search-release-corpus-data.ts";
import {
  custodyHash,
  ReleaseCustody,
  type ReleaseFilePin,
  slotRoster,
} from "./search-release-files-schema.ts";
import type { SearchReleaseDayInput } from "./search-release-window.ts";

const strict = { onExcessProperty: "error" } as const;
const fail = (message: string) => new CaptureFailed({ message });

type Custody = typeof ReleaseCustody.Type;

type Day = Custody["days"][number];

async function pinnedFile(
  dir: string,
  pin: ReleaseFilePin,
  limit = bufferLimits.MAX_STRING_LENGTH,
): Promise<CorpusFile> {
  const bytes = await readPrivate(join(dir, pin.file), limit);

  if (!bytes)
    throw fail(
      "Missing pinned search release artifact " +
        pin.file +
        ". Restore the original private archive.",
    );

  if (createHash("sha256").update(bytes).digest("hex") !== pin.sha256)
    throw fail(
      "Search release SHA-256 mismatch for " + pin.file + ". Verify its original custody record.",
    );

  return {
    sha256: pin.sha256,
    bytes: new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes),
  };
}

async function loadHour(
  dir: string,
  index: number,
  pin: Custody["hours"][number],
): Promise<CandidateHourInput | null> {
  const id = String(index).padStart(2, "0");

  if (pin === null) return null;

  const buyer = await pinnedFile(
    dir,
    { file: "buyer-" + id + ".json", sha256: pin.buyer },
    3 * 1024 * 1024,
  );

  const supplement =
    pin.supplement === null
      ? undefined
      : await pinnedFile(
          dir,
          { file: "candidate-" + id + ".json", sha256: pin.supplement },
          3584 * 1024,
        );

  const ledger =
    pin.slots === null
      ? undefined
      : await pinnedFile(dir, { file: "slots-" + id + ".json", sha256: pin.slots }, 2048);

  const rows = ledger
    ? Schema.decodeUnknownSync(Schema.fromJsonString(slotRoster))(ledger.bytes)
    : undefined;

  return { buyer: buyer.bytes, supplement: supplement?.bytes, slotDigests: rows };
}

async function loadCorpus(
  dir: string,
  c: NonNullable<Day["corpus"]>,
): Promise<SearchReleaseCorpusInput> {
  const read = (pin: ReleaseFilePin | undefined) => (pin ? pinnedFile(dir, pin) : undefined);
  const rosters = [];

  for (const r of c.rosters ?? [])
    rosters.push({
      roster: await pinnedFile(dir, r.roster),
      receipt: await pinnedFile(dir, r.receipt),
    });

  return {
    corpus: await pinnedFile(dir, c.corpus),
    replay: await pinnedFile(dir, c.replay),
    leads: await read(c.leads),
    ranks: await read(c.ranks),
    history: await read(c.history),
    pairs: await read(c.pairs),
    rosters,
  };
}

async function loadDay(dir: string, entry: Day): Promise<SearchReleaseDayInput> {
  return {
    corpus: entry.corpus ? await loadCorpus(dir, entry.corpus) : undefined,
    corpusRun: entry.corpusRun ? await pinnedFile(dir, entry.corpusRun) : undefined,
    goldens: entry.goldens
      ? {
          legacy: await pinnedFile(dir, entry.goldens.legacy),
          candidate: entry.goldens.candidate
            ? await pinnedFile(dir, entry.goldens.candidate)
            : undefined,
        }
      : undefined,
  };
}

export async function readSearchRelease(dir: string, manifestSha256: string) {
  await requirePrivateDirectory(dir);

  if (!Schema.is(custodyHash)(manifestSha256))
    throw fail("Supply the pre-recorded SHA-256 of the custody manifest.");

  const manifest = await pinnedFile(dir, {
    file: "search-release-custody.json",
    sha256: manifestSha256,
  });

  const custody = Schema.decodeUnknownSync(Schema.fromJsonString(ReleaseCustody))(
    manifest.bytes,
    strict,
  );

  const hours = [];

  for (const [index, pin] of custody.hours.entries()) hours.push(await loadHour(dir, index, pin));
  const scopes = [];

  for (const pin of custody.scopes ?? []) scopes.push(await pinnedFile(dir, pin));
  const days = [await loadDay(dir, custody.days[0]), await loadDay(dir, custody.days[1])] as const;

  return { hours, approvedVersions: custody.approvedVersions, scopes, days };
}
