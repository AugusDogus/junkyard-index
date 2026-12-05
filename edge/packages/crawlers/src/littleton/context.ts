import { ordinarySha256 } from "../ordinary-document.ts";
import { Schema } from "effect";
import { parseVinplusAnalytics } from "../vinplus/protocol.ts";
import { parseLittletonOwner, parseLittletonInventory } from "./table.ts";
import { LITTLETON_YARD } from "./yard.ts";

const configSchema = Schema.Struct({
  success: Schema.Literal(true),
  yard_info: Schema.Struct({
    yard_id: Schema.Literal("littleton_u_pull_it"),
    yard_name: Schema.Literal(LITTLETON_YARD.name),
    business_name: Schema.Literal(LITTLETON_YARD.name),
    multi_location_enabled: Schema.Literal(false),
    per_location_mode_enabled: Schema.Literal(false),
    locations: Schema.Array(Schema.Json).check(Schema.isMaxLength(0)),
    photos_enabled: Schema.Literal(false),
    timezone: Schema.Literal("America/Denver"),
    features: Schema.Struct({
      demo_freshness_enabled: Schema.Literal(false),
      demo_synthesize_alert_matches: Schema.Literal(false),
      hide_vehicle_search: Schema.Literal(false),
      alert_only_mode: Schema.Literal(false),
      store_phone: Schema.Literal("(303) 791-1380"),
    }),
    url_settings: Schema.Struct({ custom_slug: Schema.Literal("littleton") }),
  }),
});

function parseLittletonConfig(raw: string) {
  return Schema.decodeUnknownSync(Schema.fromJsonString(configSchema))(raw);
}

export interface LittletonContextDocuments {
  readonly owner: string;
  readonly inventory: string;
  readonly config: string;
  readonly analytics: string;
}

export function bounded(raw: string) {
  if (raw.length > 4 * 1024 * 1024 || new TextEncoder().encode(raw).length > 4 * 1024 * 1024)
    throw new Error("Littleton document exceeds 4 MiB");

  return raw;
}

export function readContext(documents: LittletonContextDocuments) {
  parseLittletonOwner(bounded(documents.owner));
  const table = parseLittletonInventory(bounded(documents.inventory));
  const yard = parseLittletonConfig(bounded(documents.config));
  const counts = parseVinplusAnalytics(bounded(documents.analytics));
  const years = new Map<number, number>();

  for (const row of table.rows) years.set(row.year, (years.get(row.year) ?? 0) + 1);

  if (
    counts.count !== table.rows.length ||
    years.size !== counts.years.length ||
    counts.years.some((row) => years.get(row.year) !== row.count)
  )
    throw new Error("Littleton official table and API year distribution disagree");

  return {
    ...table,
    identity: ordinarySha256(
      JSON.stringify({ table: table.rows, pairs: table.pairs, counts, yard }),
    ),
  };
}
