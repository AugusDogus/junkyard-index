import { Effect } from "effect";
import {
  IPULLUPULL_DIRECTORY_URL,
  IPULLUPULL_EXPORT_URL,
  IPULLUPULL_MEDIA_PAGE_SIZE,
  IPULLUPULL_YARD_CODES,
  ipullUPullMediaUrl,
} from "./controls.ts";
import { parseIPullUPullCsv, type IPullUPullRecord } from "./csv.ts";
import { ipullUPullMediaKey, parseIPullUPullMediaPage, type IPullUPullMedia } from "./media.ts";
import {
  ipullUPullVin,
  isUsableIPullUPullRecord,
  transformIPullUPullVehicle,
} from "./transform.ts";
import { parseIPullUPullDirectory, parseIPullUPullYard, type IPullUPullYard } from "./yard.ts";
import {
  InvalidMultiYardCensus,
  parseDocument,
  type ReadMultiYardDocument,
} from "../multi-yard/read.ts";

const cityOf = (record: IPullUPullRecord) => record["Yard City"].trim().toUpperCase();

function classifyRecords(
  records: readonly IPullUPullRecord[],
  directory: ReadonlyMap<string, URL>,
) {
  const reported = new Set(
    records.flatMap((record) => (isUsableIPullUPullRecord(record) ? [cityOf(record)] : [])),
  );

  if ([...directory.keys()].some((city) => !reported.has(city)))
    throw Error("iPull-uPull CSV lacks usable observations for a currently listed yard.");

  const accepted = [];
  const observedVins = new Map<string, string>();
  let excluded = 0;
  let rejected = 0;

  for (const record of records) {
    const status = record.Status.trim();

    if (!directory.has(cityOf(record)) || /^Sold(?: \(\d+ unsold parts?\))?$/.test(status)) {
      excluded++;
      continue;
    }

    const vin = ipullUPullVin(record);

    if (status !== "Available") {
      excluded++;

      if (vin) observedVins.set(vin, cityOf(record));

      continue;
    }

    if (record["Vehicle Row"].trim() === "300") {
      excluded++;
      continue;
    }

    if (!isUsableIPullUPullRecord(record)) {
      rejected++;

      if (vin) observedVins.set(vin, cityOf(record));

      continue;
    }

    accepted.push(record);
  }

  return { accepted, observedVins, excluded, rejected };
}

export const replayIPullUPull = Effect.fnUntraced(function* (read: ReadMultiYardDocument) {
  const directoryBody = yield* read(IPULLUPULL_DIRECTORY_URL);
  const directory = yield* parseDocument(() => parseIPullUPullDirectory(directoryBody));
  const roster = new Set(IPULLUPULL_YARD_CODES.map(String));

  if (
    directory.size !== roster.size ||
    [...directory.values()].some(
      (url) => !roster.has("IPULLUPULL-" + url.pathname.split("/")[2]?.toUpperCase()),
    )
  )
    return yield* new InvalidMultiYardCensus({
      message: "iPull-uPull native directory differs from the four qualified yards.",
    });

  const csv = yield* read(IPULLUPULL_EXPORT_URL);
  const records = yield* parseDocument(() => parseIPullUPullCsv(csv));
  const classified = yield* parseDocument(() => classifyRecords(records, directory));
  const yards = new Map<string, IPullUPullYard>();

  for (const city of new Set(classified.accepted.map(cityOf))) {
    const url = directory.get(city);
    const slug = url?.pathname.split("/")[2];

    if (!url || !slug)
      return yield* new InvalidMultiYardCensus({
        message: "iPull-uPull eligible yard lacks its native page.",
      });

    const code = "IPULLUPULL-" + slug.toUpperCase();
    const body = yield* read(url.href, code);
    const yard = yield* parseDocument(() => parseIPullUPullYard(body, url, city));

    if (!yard || yard.code !== code)
      return yield* new InvalidMultiYardCensus({
        message: "iPull-uPull yard page lacks its required native geographic identity.",
      });

    yards.set(city, yard);
  }

  if (yards.size !== roster.size)
    return yield* new InvalidMultiYardCensus({
      message: "iPull-uPull lacks a complete four-yard available census.",
    });

  const media = new Map<string, IPullUPullMedia>();
  let total = 0;

  for (let page = 1; page === 1 || (page - 1) * IPULLUPULL_MEDIA_PAGE_SIZE < total; page++) {
    const body = yield* read(ipullUPullMediaUrl(page));
    const parsed = yield* parseDocument(() => parseIPullUPullMediaPage(body, page));

    if (page > 1 && parsed.total !== total)
      return yield* new InvalidMultiYardCensus({
        message: "iPull-uPull media total changed between pages.",
      });

    total = parsed.total;

    for (const item of parsed.items) {
      const key = ipullUPullMediaKey(item.stock, item.vin, item.city);

      if (media.has(key))
        return yield* new InvalidMultiYardCensus({
          message: "iPull-uPull media repeats a native donor identity.",
        });

      media.set(key, item);
    }
  }

  const ordered = classified.accepted.toSorted(
    (a, b) =>
      b["Yard Date"].localeCompare(a["Yard Date"]) ||
      a["Stock Number"].localeCompare(b["Stock Number"]) ||
      a["Yard City"].localeCompare(b["Yard City"]),
  );

  const projected = [];
  const seen = new Set<string>();
  let duplicates = 0;

  for (const record of ordered) {
    const city = cityOf(record);
    const yard = yards.get(city);
    const vehicle = yard ? transformIPullUPullVehicle(record, yard) : null;

    if (!vehicle)
      return yield* new InvalidMultiYardCensus({
        message: "iPull-uPull eligible record has no qualified geographic projection.",
      });

    if (seen.has(vehicle.vin)) {
      duplicates++;
      continue;
    }

    const photo = media.get(ipullUPullMediaKey(record["Stock Number"], record.Vin, city));

    if (!photo)
      return yield* new InvalidMultiYardCensus({
        message: "iPull-uPull CSV and media identities disagree.",
      });

    seen.add(vehicle.vin);
    projected.push({ ...vehicle, imageUrl: photo.imageUrl });
  }

  return {
    yards: [...yards.values()],
    vehicles: projected,
    observedVins: [...classified.observedVins.keys()],
    observedYards: [...classified.observedVins].flatMap(([vin, city]) => {
      const locationCode = yards.get(city)?.code;

      return locationCode ? [{ vin, locationCode }] : [];
    }),
    accounting: {
      raw: records.length,
      excluded: classified.excluded,
      rejected: classified.rejected,
      duplicates,
    },
  };
});
