import { createHash } from "node:crypto";
import { Effect, Schema } from "effect";
import { FenixDonor, transformFenixDonor } from "./donor.ts";
import { fenixPhotoUrl } from "./photo.ts";
import { FenixTerminal } from "./wire.ts";
import { FENIX_YARD_CODES, FENIX_YARDS } from "./yards.ts";

class InvalidFenixCensus extends Schema.TaggedError<InvalidFenixCensus>()("InvalidFenixCensus", {
  message: Schema.String,
}) {}

export const FENIX_TERMINAL_LIMIT = 32 * 1024 * 1024;
const invalid = (message: string) => new InvalidFenixCensus({ message });
const hash = (value: string | Uint8Array) => createHash("sha256").update(value).digest("hex");

type Terminal = typeof FenixTerminal.Type;

type Entry = Terminal["entries"][number];

function verifyYardPages(
  terminal: Terminal,
  owners: ReadonlyMap<string, Entry>,
  yard: Entry["yard"],
  donorCount: number,
  offset: number,
  checkOffset: number,
) {
  let duplicates = 0;
  let raw = 0;

  for (const order of ["DESC", "ASC"] as const) {
    const first = terminal.pages[offset];

    if (!first || first.yard !== yard || first.order !== order)
      return invalid("Fenix is missing a physical yard or date traversal.");
    let last = first;
    const seen = new Set<string>();
    let total = 0;

    for (let page = 1; page <= first.lastPage; page++) {
      const current = terminal.pages[offset++];

      if (
        !current ||
        current.yard !== yard ||
        current.order !== order ||
        current.page !== page ||
        current.lastPage !== first.lastPage ||
        (page < first.lastPage && current.ids.length !== 50)
      )
        return invalid("Fenix page sequence or page length changed.");
      const records = [];

      for (const id of current.ids) {
        const owned = owners.get(id);

        if (!owned || owned.yard !== yard)
          return invalid("Fenix page refers to a detail outside its physical yard.");
        records.push(owned.record);
        seen.add(id);
      }

      if (hash(JSON.stringify(records)) !== current.hash)
        return invalid("Fenix page does not reproduce its recorded donor hash.");
      total += records.length;
      last = current;
    }

    for (const page of [first, last]) {
      const check = terminal.checks[checkOffset++];

      if (
        !check ||
        check.yard !== yard ||
        check.order !== order ||
        check.page !== page.page ||
        check.hash !== page.hash
      )
        return invalid("Fenix opening and closing page checks disagree.");
    }

    if (total !== donorCount || (total - seen.size) / total > 0.25)
      return invalid(
        "Fenix date traversal differs from its recorded yard census or duplicate limit.",
      );
    duplicates += total - seen.size;
    raw += total;
  }

  return { duplicates, raw, offset, checkOffset };
}

// The digest comes from the accepted ordinary ledger. The terminal includes both
// traversals and their control reads. It contains no session or supplier credentials.
export const replayFenixTerminal = Effect.fnUntraced(function* (
  bytes: Uint8Array,
  terminalSha256: string,
  observedAt: number,
  completedAt = observedAt,
) {
  if (
    !Number.isSafeInteger(observedAt) ||
    !Number.isSafeInteger(completedAt) ||
    observedAt < 0 ||
    completedAt < observedAt ||
    completedAt > 8_640_000_000_000_000
  )
    return yield* invalid("Fenix observation timestamps fall outside the accepted run window.");

  if (bytes.byteLength > FENIX_TERMINAL_LIMIT || hash(bytes) !== terminalSha256)
    return yield* invalid("Fenix terminal bytes differ from the accepted run digest.");

  const text = yield* Effect.try({
    try: () => new TextDecoder("utf-8", { fatal: true }).decode(bytes),
    catch: () => invalid("Fenix terminal is not valid UTF-8."),
  });

  const terminal = yield* Schema.decodeUnknownEffect(FenixTerminal)(text, {
    onExcessProperty: "error",
  }).pipe(
    Effect.mapError(() =>
      invalid("The Fenix terminal does not match the complete native cursor schema."),
    ),
  );

  const owners = new Map(terminal.entries.map((entry) => [entry.record.id, entry]));
  const refs = new Set(terminal.pages.flatMap((page) => page.ids));

  if (owners.size !== terminal.entries.length || refs.size !== owners.size)
    return yield* invalid("Fenix terminal repeats a detail or omits its page reference.");
  const vins = new Set<string>();
  const vehicles = [];
  const presence = [];

  let offset = 0,
    checkOffset = 0,
    raw = 0,
    duplicates = 0,
    rejected = 0;

  for (const [i, code] of FENIX_YARD_CODES.entries()) {
    if (terminal.verified[i] !== code)
      return yield* invalid("Fenix did not verify all four yards in native order.");
    const yard = FENIX_YARDS[code];
    const entries = terminal.entries.filter((entry) => entry.yard === code);
    let yardRejected = 0;

    for (const { record } of entries) {
      if (
        record.location !== yard.city + ", " + yard.state ||
        ((/^[1-9]\d{8}$/.test(record.stock) || record.id.startsWith("STK")) &&
          record.stock !== record.id) ||
        (record.photoUrl !== null && fenixPhotoUrl(record.photoUrl, record.id) !== record.photoUrl)
      )
        return yield* invalid("Fenix donor location, stock identity or photo provenance changed.");
      const result = FenixDonor.parse(record, observedAt);

      if (
        result.status === "available" &&
        result.donor.availableDate === null &&
        FenixDonor.arrivalDate(record.datePlacedInYard, completedAt) !== null
      )
        return yield* invalid(
          "A Fenix arrival crossed UTC midnight during acquisition. Recover its winning chunk timestamp before publication.",
        );
      const vin = result.status === "available" ? result.donor.vin : result.vin;

      if (vin) {
        if (vins.has(vin))
          return yield* invalid("Fenix assigned a VIN to more than one native detail.");
        vins.add(vin);
      }

      if (result.status === "available")
        vehicles.push(transformFenixDonor(result.donor, code, record.id));
      else {
        yardRejected++;

        if (result.vin) presence.push({ vin: result.vin, locationCode: code });
      }
    }

    if (!entries.length || yardRejected / entries.length > 0.1)
      return yield* invalid("Fenix yard census exceeds its native rejection limit.");
    const verified = verifyYardPages(terminal, owners, code, entries.length, offset, checkOffset);

    if (verified instanceof InvalidFenixCensus) return yield* verified;
    offset = verified.offset;
    checkOffset = verified.checkOffset;
    raw += verified.raw;
    duplicates += verified.duplicates;
    rejected += yardRejected;
  }

  if (offset !== terminal.pages.length)
    return yield* invalid("Fenix terminal contains trailing pages.");

  return { vehicles, presence, yards: Object.values(FENIX_YARDS), raw, rejected, duplicates };
});
