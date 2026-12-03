import type { runHollanderSource } from "@junkyard-index/crawlers/hollander-source";
import { HOLLANDER_YARDS } from "@junkyard-index/crawlers/hollander-yards";
import { type Effect, Schema } from "effect";
import { CensusPart, CensusPlan, CensusYard } from "../publication/contracts.ts";
import { censusPartDigest } from "../publication/digest.ts";
import { hollanderPartBytes, hollanderYardParts } from "./publication-parts.ts";
import type { HollanderWinner } from "./handoff.ts";

type Source = Parameters<typeof runHollanderSource>[0];

type Verdict = Effect.Success<ReturnType<typeof runHollanderSource>>;

interface Archive {
  putIfAbsent(key: string, bytes: Uint8Array): Promise<void>;
  read(key: string, maxBytes: number): Promise<Uint8Array>;
}

const strict = { onExcessProperty: "error" } as const;

const registry = new Map<string, CensusYard>(
  HOLLANDER_YARDS.map((yard) => [yard.code, Schema.decodeUnknownSync(CensusYard)(yard)]),
);

function partKey(winner: HollanderWinner, ordinal: number, sha: string) {
  if (!Number.isSafeInteger(ordinal) || ordinal < 0 || !/^[a-f0-9]{64}$/.test(sha))
    throw new Error("Invalid Hollander publication part ordinal or digest.");

  return `archive/hollanderstores/${winner.day}/${winner.runId}/publication/${winner.manifestSha256}/${ordinal}/${sha}`;
}

export async function readHollanderPart(
  winner: HollanderWinner,
  archive: Archive,
  ordinal: number,
  sha: string,
) {
  const bytes = await archive.read(partKey(winner, ordinal, sha), hollanderPartBytes);

  if (!bytes.length || bytes.length > hollanderPartBytes)
    throw new Error("Hollander publication part is missing or exceeds the source size bound.");

  const value = Schema.decodeUnknownSync(Schema.fromJsonString(CensusPart))(
    new TextDecoder("utf-8", { fatal: true }).decode(bytes),
    strict,
  );

  if (value.ordinal !== ordinal || censusPartDigest(value) !== sha)
    throw new Error("The staged Hollander publication part differs from its closure.");

  return value;
}

export function hollanderPublication(winner: HollanderWinner, archive: Archive) {
  const parts: string[] = [];
  const staged = new Map<string, number>();
  const protectedVins = new Set<string>();

  async function write(part: CensusPart) {
    const sha = censusPartDigest(part);
    const bytes = new TextEncoder().encode(JSON.stringify(part));

    if (bytes.length > hollanderPartBytes)
      throw new Error("Hollander staged publication exceeds its source size bound.");
    await archive.putIfAbsent(partKey(winner, part.ordinal, sha), bytes);

    return sha;
  }

  const stageYard: Source["stageYard"] = async (batch) => {
    const yard = registry.get(batch.code);

    if (
      !yard ||
      staged.has(yard.code) ||
      !batch.vehicles.length ||
      batch.vehicles.some((v) => v.locationCode !== yard.code || v.source !== yard.source)
    )
      throw new Error(
        "The staged Hollander yard is unknown, empty, repeated or contains a foreign listing.",
      );

    const pending: string[] = [];

    for (const part of hollanderYardParts(batch, yard, parts.length))
      pending.push(await write(part));
    // A failed R2 write leaves no partial yard in the returned closure.
    parts.push(...pending);
    staged.set(yard.code, batch.vehicles.length);

    for (const vin of batch.observedVins) protectedVins.add(vin);
  };

  async function close(
    verdict: Verdict,
    startedAt: number,
    scopedPriorAccepted: number,
    ordinaryClock?: CensusPlan["ordinaryClock"],
  ) {
    const accepted = [...staged.keys()];
    const preserved = new Set(verdict.preserved.map((y) => y.code));

    if (
      !accepted.length ||
      accepted.length !== verdict.acceptedYards.length ||
      accepted.some(
        (code, index) => verdict.acceptedYards[index] !== code || preserved.has(code),
      ) ||
      preserved.size !== verdict.preserved.length ||
      accepted.length + preserved.size !== registry.size ||
      [...preserved].some((code) => !registry.has(code))
    )
      throw new Error(
        "The Hollander verdict disagrees with its staged and preserved yard dispositions.",
      );

    const claimed = new Set(verdict.observedVins);

    if (
      claimed.size !== verdict.observedVins.length ||
      claimed.size !== protectedVins.size ||
      verdict.observedVins.some((vin) => !protectedVins.has(vin))
    )
      throw new Error("Protected Hollander identities differ from the staged yard observations.");

    const tallies = new Map(verdict.perYard.map((tally) => [tally.code, tally]));

    if (
      tallies.size !== verdict.perYard.length ||
      verdict.perYard.some((tally) => !registry.has(tally.code))
    )
      throw new Error("The Hollander verdict repeats or introduces an unknown yard tally.");

    let unique = 0,
      rejected = 0,
      duplicates = 0;

    for (const [code, count] of staged) {
      const tally = tallies.get(code);

      if (
        !tally ||
        tally.accepted !== count ||
        count + tally.rejected + tally.duplicates !== tally.total
      )
        throw new Error("Hollander yard accounting differs from its privately staged vehicles.");
      unique += count;
      rejected += tally.rejected;
      duplicates += tally.duplicates;
    }

    const { recordsProcessed: raw, recordsExcluded: excluded } = verdict.accounting;
    const processed = raw - excluded;

    if (
      unique !== verdict.count ||
      rejected !== verdict.accounting.recordsRejected ||
      duplicates !== verdict.accounting.duplicateVehicles ||
      processed !== unique + rejected + duplicates
    )
      throw new Error(
        "The terminal Hollander record counts disagree with its accepted per-yard accounting.",
      );

    // The generic publisher counts accepted VINs in their data parts. The last
    // part carries all remaining source records, including excluded preserved yards.
    const remainder = await write({
      ordinal: parts.length,
      yards: [],
      vehicles: [],
      observed: [],
      raw: raw - unique,
      processed: processed - unique,
      reportedDuplicates: duplicates,
      rejected,
    });

    return Schema.decodeUnknownSync(CensusPlan)(
      {
        source: winner.source,
        day: winner.day,
        runId: winner.runId,
        closureSha256: winner.manifestSha256,
        startedAt,
        ...(ordinaryClock && { ordinaryClock }),
        priorAccepted: scopedPriorAccepted,
        parts: [...parts, remainder],
        yards: [...registry.keys()].map((code) => ({
          code,
          disposition: preserved.has(code) ? "preserved" : "accepted",
        })),
        expected: { raw, processed, rejected, unique, reportedDuplicates: duplicates },
      },
      strict,
    );
  }

  return { stageYard, close };
}
