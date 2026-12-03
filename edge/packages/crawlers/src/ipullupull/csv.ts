import { parse } from "csv-parse/sync";
import { Schema } from "effect";
import { IPULLUPULL_MAX_CATALOG_RECORDS } from "./controls.ts";

const IPULLUPULL_MAX_CATALOG_BYTES = 4 * 1024 * 1024;

const IPullUPullRecordSchema = Schema.Struct({
  "Stock Number": Schema.String,
  Status: Schema.String,
  "Yard Date": Schema.String,
  "Yard City": Schema.String,
  Year: Schema.String,
  Make: Schema.String,
  Model: Schema.String,
  "Vehicle Row": Schema.String,
  Color: Schema.String,
  Vin: Schema.String,
  Transmission: Schema.String,
  Engine: Schema.String,
});

export type IPullUPullRecord = typeof IPullUPullRecordSchema.Type;

export function parseIPullUPullCsv(text: string) {
  // The exporter terminates every record. A missing final newline can mean
  // a cut-off last field even when that prefix is otherwise valid CSV.
  if (!text.endsWith("\n") || Buffer.byteLength(text) > IPULLUPULL_MAX_CATALOG_BYTES)
    throw new Error(
      "CSV is unterminated or exceeds the 4 MiB checkpoint bound; inspect the export before retrying.",
    );

  const records: unknown = parse(text, {
    bom: true,
    max_record_size: 64 * 1024,
    columns: (headers: string[]) => {
      for (const key of Object.keys(IPullUPullRecordSchema.fields)) {
        if (headers.filter((header) => header === key).length !== 1)
          throw new Error(`CSV requires exactly one ${key} column; inspect the export schema.`);
      }
      // Extra part-description columns can legitimately repeat. Only the
      // consumed vehicle fields above must have unique headings.

      return headers;
    },
  });

  return Schema.decodeUnknownSync(
    Schema.Array(IPullUPullRecordSchema).check(
      Schema.isMinLength(1),
      Schema.isMaxLength(IPULLUPULL_MAX_CATALOG_RECORDS),
    ),
  )(records);
}
