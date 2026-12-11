import { Effect } from "effect";
import {
  assessHollanderYard,
  preservedReason,
  type StagedHollanderYard,
} from "./census-admission.ts";
import { hollanderDrift } from "./census-drift.ts";
import {
  hollanderPageFingerprint,
  InvalidHollanderCensus,
  validateHollanderPage,
} from "./census-page.ts";
import type { HollanderPage } from "./roster.ts";
import { hollanderIdentity } from "./vehicle.ts";
import { hollanderVin } from "./vin.ts";
import { HOLLANDER_YARDS, hollanderPageCount, type HollanderYard } from "./yards.ts";

interface Inputs {
  startedAt?: number;
  // Immutable capture replay checks the original closing time. Live sources use the clock.
  closedAt?: number;
  nowYear: number;
  previousAcceptedCount: number | null;
  previousLiveCount: (publishing: readonly string[]) => Promise<number>;
  readOpening: (yard: HollanderYard) => Promise<HollanderPage>;
  readClosing: (yard: HollanderYard) => Promise<HollanderPage>;
  prepareMakes?: (missing: readonly string[], native: readonly string[]) => Promise<void>;
  decodedMake: (vin: string) => string | null | undefined;
  // Stage in the caller's private run transaction. Only a successful source
  // result authorizes committing the staged yards or updating their presence.
  stageYard: (stage: StagedHollanderYard) => Promise<void>;
}

function capture<A>(read: () => Promise<A>) {
  return Effect.tryPromise({
    try: read,
    catch: (cause) =>
      new InvalidHollanderCensus({
        kind: "capture",
        message:
          cause instanceof Error ? cause.message : "Unable to read or stage Hollander census",
      }),
  });
}

async function load(yard: HollanderYard, read: Inputs["readOpening"]) {
  const page = await read(yard);
  validateHollanderPage(yard, page);

  return page;
}

function checkLifetime(startedAt: number, closedAt = Date.now()) {
  const age = closedAt - startedAt;

  if (
    !Number.isSafeInteger(startedAt) ||
    !Number.isSafeInteger(closedAt) ||
    closedAt > Date.now() ||
    age < 0 ||
    age > 2 * 60 * 60 * 1000
  )
    throw new Error(
      "Two-hour census lifetime expired; preserve inventory and restart after inspecting freshness",
    );
}

function indexOpenings(options: Inputs, startedAt: number) {
  return capture(async () => {
    const hashes = new Map<string, string>();
    const seen = new Set<string>();
    const conflicts = new Set<string>();
    const needed = new Set<string>();
    const native = new Set<string>();

    let total = 0,
      opening = 0,
      bytes = 0;

    for (const yard of HOLLANDER_YARDS) {
      checkLifetime(startedAt, options.closedAt);
      const page = await load(yard, options.readOpening);
      total += page.total;
      opening += hollanderPageCount(yard, page.total);
      const fingerprint = hollanderPageFingerprint(page);
      bytes += fingerprint.bytes;

      if (total > 100_000 || opening > 5_000 || bytes > 32 * 1024 * 1024)
        throw new Error("Hollander Stores census exceeds request, row or serialized roster bounds");
      hashes.set(yard.code, fingerprint.digest);

      for (const row of page.rows) {
        const id = hollanderIdentity(row.vin);

        // Each yard has unique destinations. Two observations of an identity
        // therefore always describe distinct [yard, row] claims.
        if (id !== null) {
          if (seen.has(id)) conflicts.add(id);
          seen.add(id);
        }

        const vin = hollanderVin(row.vin);

        if (vin) (row.make?.trim() ? native : needed).add(vin);
      }
    }

    const lookupBatches = Math.ceil(needed.size / 50);

    if (opening + lookupBatches > 5_000)
      throw new Error("Hollander Stores census exceeds request bounds");

    if (options.prepareMakes) await options.prepareMakes([...needed], [...native]);
    let decodedBytes = 0;

    for (const vin of needed) {
      const lookup = options.decodedMake(vin);

      if (lookup === undefined || (lookup !== null && (!lookup.trim() || lookup.length > 100)))
        throw new Error("VIN cache/decode returned missing or invalid makes");
      decodedBytes += Buffer.byteLength(JSON.stringify([vin, lookup])) - 2;
    }

    return {
      hashes,
      conflicts,
      opening,
      lookupBatches,
      serializedEntries:
        bytes + HOLLANDER_YARDS.length - 1 + decodedBytes + Math.max(0, needed.size - 1),
    };
  });
}

export function hollanderCensus(options: Inputs) {
  return Effect.gen(function* () {
    if (
      !Number.isSafeInteger(options.nowYear) ||
      options.nowYear < 1886 ||
      options.nowYear > 9999 ||
      (options.previousAcceptedCount !== null &&
        (!Number.isSafeInteger(options.previousAcceptedCount) || options.previousAcceptedCount < 0))
    ) {
      return yield* new InvalidHollanderCensus({
        kind: "capture",
        message: "Invalid Hollander census year or previous accepted baseline",
      });
    }

    const startedAt = options.startedAt ?? Date.now();
    const index = yield* indexOpenings(options, startedAt);

    const requests = {
      opening: index.opening,
      lookupBatches: index.lookupBatches,
      closing: 0,
      total: index.opening + index.lookupBatches,
    };

    const observed = new Set<string>();
    const acceptedYards: string[] = [];
    const preserved: { code: string; reason: string }[] = [];
    const perYard: ReturnType<typeof assessHollanderYard>["tally"][] = [];
    const warnings: string[] = [];

    const accounting = {
      recordsProcessed: 0,
      recordsRejected: 0,
      recordsExcluded: 0,
      duplicateVehicles: 0,
    };

    let count = 0,
      drifted = 0;

    for (const yard of HOLLANDER_YARDS) {
      // Only one yard's native rows and staged publication live here at once.
      const admission = yield* capture(async () => {
        checkLifetime(startedAt, options.closedAt);
        const opening = await load(yard, options.readOpening);

        if (hollanderPageFingerprint(opening).digest !== index.hashes.get(yard.code))
          throw new Error("Saved Hollander opening changed before closing for " + yard.code);
        const closing = await load(yard, options.readClosing);
        const pages = hollanderPageCount(yard, closing.total);
        requests.closing += pages;
        requests.total += pages;

        if (requests.total > 5_000)
          throw new Error("Hollander Stores census exceeds request bounds");
        accounting.recordsProcessed += opening.total;
        const drift = hollanderDrift(opening, closing);

        if (drift !== null)
          return { kind: "drift" as const, reason: preservedReason(drift), total: opening.total };

        return assessHollanderYard(
          yard,
          opening,
          options.decodedMake,
          options.nowYear,
          index.conflicts,
        );
      });

      if (admission.kind === "drift") {
        drifted++;
        preserved.push({ code: yard.code, reason: admission.reason });
        accounting.recordsExcluded += admission.total;
        continue;
      }

      perYard.push(admission.tally);

      if (admission.kind === "preserved") {
        preserved.push({ code: yard.code, reason: admission.reason });
        accounting.recordsExcluded += admission.tally.total;
        continue;
      }

      yield* capture(() => options.stageYard(admission.stage));

      for (const vin of admission.stage.observedVins) observed.add(vin);

      for (const warning of admission.stage.warnings) warnings.push(warning);
      accounting.recordsRejected += admission.tally.rejected;
      accounting.duplicateVehicles += admission.tally.duplicates;
      count += admission.tally.accepted;
      acceptedYards.push(yard.code);
    }

    // Empty placeholders supply the wire punctuation. The large array/object
    // entries were measured individually while scanning immutable receipts.
    const wire = {
      source: "hollanderstores",
      version: 1,
      scope: "00000000",
      startedAt,
      previousAcceptedCount: options.previousAcceptedCount,
      pages: [],
      pending: null,
      decoded: {},
      requests: requests.total,
      phase: "complete",
      closed: HOLLANDER_YARDS.length,
      checksum: "00000000",
    };

    const terminalBytes =
      Buffer.byteLength(JSON.stringify(preserved.length ? { ...wire, preserved } : wire)) +
      index.serializedEntries;

    if (terminalBytes > 32 * 1024 * 1024)
      return yield* new InvalidHollanderCensus({
        kind: "capture",
        message: "Hollander Stores census exceeds the 32 MiB serialized checkpoint bound",
      });
    yield* capture(async () => checkLifetime(startedAt, options.closedAt));

    if (drifted === HOLLANDER_YARDS.length)
      return yield* new InvalidHollanderCensus({
        kind: "all-drift",
        message: `Hollander Stores closing census drifted in all ${preserved.length} yards, so nothing publishes and all previously published inventory is preserved; a fresh crawl later today retries. First reasons follow. ${preserved
          .slice(0, 3)
          .map((y) => y.reason)
          .join(" | ")}`,
      });

    if (!acceptedYards.length)
      return yield* new InvalidHollanderCensus({
        kind: "admission",
        message:
          "every yard failed its census or quality guard, so nothing publishes and all previously published inventory is preserved. Inspect the parser and the first reasons before the next crawl: " +
          preserved
            .slice(0, 3)
            .map((y) => y.reason)
            .join(" | "),
      });

    if (
      !preserved.length &&
      options.previousAcceptedCount !== null &&
      count < Math.floor(options.previousAcceptedCount * 0.5)
    )
      return yield* new InvalidHollanderCensus({
        kind: "admission",
        message: "Hollander Stores inventory fell below the previous-run 50% drift limit",
      });
    const previous = yield* capture(() => options.previousLiveCount(acceptedYards));

    if (!Number.isSafeInteger(previous) || previous < 0)
      return yield* new InvalidHollanderCensus({
        kind: "capture",
        message: "Invalid previous live inventory count for publishing Hollander yards",
      });

    if (count < Math.floor(previous * 0.5))
      return yield* new InvalidHollanderCensus({
        kind: "admission",
        message: `hollanderstores inventory fell from ${previous} to ${count}, below the 50% drift limit`,
      });

    if (accounting.recordsRejected)
      warnings.push(
        `Hollander Stores rejected ${accounting.recordsRejected} rows; valid rejected VIN identities protect previous inventory.`,
      );

    return {
      count,
      acceptedYards,
      preserved,
      observedVins: [...observed].sort(),
      warnings,
      accounting,
      perYard,
      requests,
    };
  });
}
