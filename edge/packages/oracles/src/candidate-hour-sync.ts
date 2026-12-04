import { join } from "node:path";
import { Effect, Schema } from "effect";
import { validateBuyer } from "./boat-window-buyer.ts";
import { candidateCaps, type candidateArchive } from "./candidate-archive.ts";
import { inspectCandidateHour } from "./candidate-witness-hour.ts";
import { sealedCandidatePlan, digest } from "./candidate-slot.ts";
import { requirePrivateDirectory, readPrivate, writeImmutable } from "./observation-files.ts";
import { decodeReceipt, slotName } from "./observation-transport.ts";
import { EXPIRES, HOUR_MS, WINDOW_START } from "./hourly-shadow-inputs.ts";
import { CaptureFailed } from "./private-capture.ts";

type Archive = ReturnType<typeof candidateArchive>;

type Measure = (body: string, sha256: string, index: number, version: string) => Promise<string>;

const fail = (message: string) => new CaptureFailed({ message });

const ledger = Schema.fromJsonString(
  Schema.Array(Schema.NullOr(Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u)))).check(
    Schema.makeFilter((a) => a.length === 16),
  ),
);

const asText = (b: Uint8Array) =>
  new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(b);

export async function syncCandidateHour(
  directory: string,
  index: number,
  version: string,
  archive: Archive,
  preflight: () => Promise<void>,
  measure: Measure,
  clock = Date.now,
  expectedBuyer?: string,
) {
  await requirePrivateDirectory(directory);

  const key = slotName(index),
    now = clock();

  if (now < WINDOW_START + (index + 1) * HOUR_MS + 720000 || now >= EXPIRES)
    throw fail("Candidate hour is outside its closed source collection window.");
  const buyer = await archive.get("buyer", index);

  if (buyer === null) throw fail("The primary collector has not sealed this buyer hour.");
  validateBuyer(decodeReceipt(Buffer.from(buyer)), index);
  const hash = digest(buyer);

  if (expectedBuyer !== undefined && expectedBuyer !== hash)
    throw fail("The archived buyer bytes differ from the caller's expected SHA-256.");
  await writeImmutable(directory, "buyer-" + key + ".json", Buffer.from(buyer));
  const output = "candidate-" + key + ".json";
  const local = await readPrivate(join(directory, output), candidateCaps.candidate);
  const existing = await archive.get("candidate", index);
  const proof = await readPrivate(join(directory, "candidate-" + key + ".verified"), 64);

  if (proof && (!existing || proof.toString("ascii") !== digest(existing)))
    throw fail("Previously verified candidate supplement is missing or changed at its owner.");

  if (local && existing !== null && asText(local) !== existing)
    throw fail("The project candidate supplement conflicts with the private local receipt.");
  let body = existing ?? (local ? asText(local) : null);

  if (body === null) {
    const { plan } = await Effect.runPromise(
      sealedCandidatePlan(buyer, hash, index, clock(), version),
    );

    if (plan.requests.length) {
      const intent = await readPrivate(join(directory, "candidate-" + key + ".intent"), 64);

      if (intent)
        throw fail(
          "A prior candidate scan may already have run. This hour needs its preserved supplement.",
        );
      await preflight();
      // A lost acknowledgement cannot trigger another independent SQL scan.
      await writeImmutable(directory, "candidate-" + key + ".intent", Buffer.from(hash));
      await archive.admit(index, hash);
    }

    body = await measure(buyer, hash, index, version);

    if (Buffer.byteLength(body) > candidateCaps.candidate)
      throw fail("Measured candidate supplement exceeded the archive cap.");
    await writeImmutable(directory, output, Buffer.from(body));
  }

  const receipts = await archive.get("slots", index);

  if (receipts === null) throw fail("The candidate relay has not published the fixed slot ledger.");
  const slotDigests = Schema.decodeUnknownSync(ledger)(receipts);

  const checked = await Effect.runPromise(
    inspectCandidateHour({ buyer, supplement: body, slotDigests }, index, new Set([version])),
  );

  if (!checked || checked.measured !== checked.corroboratedSlots)
    throw fail("Candidate supplement is waiting for its measured slot digests.");

  if (existing === null) await archive.publish(index, body);
  await writeImmutable(directory, output, Buffer.from(body));
  await writeImmutable(directory, "slots-" + key + ".json", Buffer.from(receipts));
  await writeImmutable(directory, "candidate-" + key + ".verified", Buffer.from(digest(body)));

  return {
    index,
    status: checked.candidate.status,
    measuredSlots: checked.measured,
    corroboratedSlots: checked.corroboratedSlots,
    gateDays: 0,
  };
}
