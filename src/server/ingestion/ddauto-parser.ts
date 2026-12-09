import { z } from "zod";
import type { DdautoRecord } from "./ddauto-transform";
import {
  DDAUTO_APP_ID,
  DDAUTO_TABLE,
  DDAUTO_TABLE_ID,
} from "./ddauto-yard-metadata";

export const DDAUTO_MAX_NATIVE_ROWS = 500;
const DDAUTO_QUERY_ID = "ddauto-inventory";
/** The Glide player's unfiltered, unsorted Big Tables query for the table. */
export const DDAUTO_QUERY_BODY = JSON.stringify({
  appID: DDAUTO_APP_ID,
  savedID: { kind: "native-table", value: DDAUTO_TABLE_ID },
  requests: [
    {
      queryID: DDAUTO_QUERY_ID,
      conditions: [],
      sort: [],
      limit: DDAUTO_MAX_NATIVE_ROWS + 1,
      deviceTzMinutesOffset: 0,
    },
  ],
});
const scalarSchema = z.union([
  z.string().max(10_000),
  z
    .number()
    .finite()
    .transform((v) => String(v)),
]);
const scalar = (fields: Record<string, unknown>, key: string) => {
  const parsed = scalarSchema.safeParse(fields[key]);
  return parsed.success ? parsed.data.replace(/\\n|\s+/g, " ").trim() : "";
};
const statusSchema = z.enum([
  "Parts",
  "Premium Lot",
  "NOT AVAILABLE",
  "Killed",
]);
interface Counts {
  total: number;
  parts: number;
  premium: number;
  allParts: number;
  inactive: number;
}
const emptyCounts = (): Counts => ({
  total: 0,
  parts: 0,
  premium: 0,
  allParts: 0,
  inactive: 0,
});
function increment(counts: Counts, status: DdautoRecord["status"]) {
  counts.total++;
  if (status === "Parts") counts.parts++;
  if (status === "Premium Lot") counts.premium++;
  if (status === "Parts" || status === "Premium Lot") counts.allParts++;
  else counts.inactive++;
}
const equalCounts = (a: Counts, b: Counts) =>
  a.total === b.total &&
  a.parts === b.parts &&
  a.premium === b.premium &&
  a.allParts === b.allParts &&
  a.inactive === b.inactive;

/** One Glide executeQuery response is the whole table only when it carries no
 * continuation and returns exactly `numRowsInTable` rows. Request one over the
 * supported bound so a capped response cannot look terminal.
 * Native make/status totals independently reconcile every nonblank donor row.
 */
export function parseDdautoRows(
  raw: string,
  colorColumn: "FYX7j" | null = null,
) {
  const [response] = z
    .object({
      responses: z.tuple([
        z
          .object({
            kind: z.literal("success"),
            queryID: z.literal(DDAUTO_QUERY_ID),
            table: z.object({
              name: z
                .object({
                  name: z.literal(DDAUTO_TABLE),
                  isSpecial: z.literal(false),
                })
                .strict(),
              rowIDColumn: z.literal("$rowID"),
            }),
            rows: z
              .array(z.record(z.unknown()))
              .min(1)
              .max(DDAUTO_MAX_NATIVE_ROWS + 1),
            numRowsInTable: z.number().int().min(1),
            version: z.number().int(),
            tableVersions: z.record(z.number().int()).optional(),
          })
          .strict(),
      ]),
    })
    .strict()
    .parse(JSON.parse(raw)).responses;
  const entries = response.rows;
  if (
    entries.length > DDAUTO_MAX_NATIVE_ROWS ||
    entries.length !== response.numRowsInTable
  )
    throw new Error(
      "DD Auto native table reached the query bound or returned a partial page; complete enumeration is unproven",
    );
  const records: DdautoRecord[] = [];
  const rowIds = new Set<string>();
  const rowIndexes = new Set<string>();
  const controls = new Map<string, Counts>();
  const actual = new Map<string, Counts>();
  const totals = emptyCounts();
  for (const fields of entries) {
    const rowId = scalar(fields, "$rowID");
    const rowIndex = scalar(fields, "$rowIndex");
    if (
      typeof fields.$rowID !== "string" ||
      !/^[a-zA-Z0-9_.-]{1,100}$/.test(rowId) ||
      rowIds.has(rowId) ||
      typeof fields.$rowIndex !== "string" ||
      !/^[a-zA-Z0-9]{1,100}$/.test(rowIndex) ||
      rowIndexes.has(rowIndex) ||
      "$deleted" in fields
    )
      throw new Error("DD Auto query row identity or deletion state changed");
    rowIds.add(rowId);
    rowIndexes.add(rowIndex);
    const label = scalar(fields, "jWUbL");
    const countFields = ["nWiGd", "0i78o", "O7OdI", "3mHdV", "M0XG2"];
    if (label || countFields.some((key) => key in fields)) {
      const values = countFields.map((key) => scalar(fields, key));
      if (
        !label ||
        controls.has(label) ||
        values.some(
          (v) => !/^\d+$/.test(v) || Number(v) > DDAUTO_MAX_NATIVE_ROWS,
        )
      )
        throw new Error(
          "DD Auto native make/status count directory is incomplete or ambiguous",
        );
      controls.set(label, {
        total: Number(values[0]),
        parts: Number(values[1]),
        premium: Number(values[2]),
        allParts: Number(values[3]),
        inactive: Number(values[4]),
      });
    }
    const year = scalar(fields, "Mp2MG"),
      make = scalar(fields, "hWp9i"),
      model = scalar(fields, "JlJgo");
    const vin = scalar(fields, "cnfEv"),
      rawColor = scalar(fields, "FYX7j"),
      color = colorColumn === "FYX7j" ? rawColor : "",
      nativeStatus = scalar(fields, "3cf4t");
    if (
      ![
        year,
        make,
        model,
        vin,
        rawColor,
        nativeStatus,
        scalar(fields, "Sflni"),
      ].some(Boolean)
    )
      continue;
    const status = statusSchema.parse(nativeStatus);
    records.push({ rowId, year, make, model, vin, color, status });
    const counts = actual.get(make) ?? emptyCounts();
    increment(counts, status);
    actual.set(make, counts);
    increment(totals, status);
  }
  const total = controls.get("Total");
  if (
    !total ||
    records.length === 0 ||
    records.length > 300 ||
    !equalCounts(total, totals) ||
    [...actual].some(
      ([make, counts]) =>
        !equalCounts(controls.get(make) ?? emptyCounts(), counts),
    ) ||
    [...controls].some(
      ([make, counts]) =>
        make !== "Total" &&
        !equalCounts(actual.get(make) ?? emptyCounts(), counts),
    )
  )
    throw new Error(
      "DD Auto full inventory does not reconcile with every native make/status total or exceeds the verified public view",
    );
  return {
    records,
    nativeRows: entries.length,
    blankRows: entries.length - records.length,
  };
}
