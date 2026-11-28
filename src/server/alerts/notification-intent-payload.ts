import { ArrivalDate } from "~/lib/arrival-date";
import { z } from "zod";
import { INGESTION_SOURCES } from "~/lib/ingestion-source";
import {
  SearchAlertMatch,
  type SearchAlertData,
} from "~/lib/search-alert-data";
import type { SearchVehicle } from "~/lib/types";

// The alert check stores SearchVehicle objects as written, and .strict()
// rejects any key not listed here. The mapped type requires a field for
// every SearchVehicle key (arrivalDate is handled below), so a field added
// to the producer fails typecheck here instead of cancelling every alert.
type SearchVehicleFieldSchemas = {
  [Key in Exclude<keyof SearchVehicle, "arrivalDate">]-?: z.ZodType<
    SearchVehicle[Key]
  >;
};

const SearchVehicleFields = z
  .object({
    id: z.string(),
    year: z.number(),
    make: z.string(),
    model: z.string(),
    sourceModel: z.string().optional(),
    color: z.string(),
    vin: z.string(),
    stockNumber: z.string(),
    source: z.enum(INGESTION_SOURCES),
    locationCode: z.string(),
    locationName: z.string(),
    locationCity: z.string(),
    state: z.string(),
    stateAbbr: z.string(),
    lat: z.number(),
    lng: z.number(),
    distance: z.number().nullable(),
    section: z.string(),
    row: z.string(),
    space: z.string(),
    imageUrl: z.string().nullable(),
    detailsUrl: z.string().nullable(),
    partsUrl: z.string(),
    pricesUrl: z.string(),
    engine: z.string().optional(),
    trim: z.string().optional(),
    transmission: z.string().optional(),
    isMissing: z.boolean().optional(),
    missingSinceAt: z.string().optional(),
    missingRunCount: z.number().optional(),
  } satisfies SearchVehicleFieldSchemas)
  .strict();

// Pending intents created before arrival provenance was added still carry a raw date.
const SearchVehicleSchema = z.union([
  SearchVehicleFields.extend({ arrivalDate: ArrivalDate.schema }),
  SearchVehicleFields.extend({ availableDate: z.string() }).transform(
    ({ availableDate, ...vehicle }) => ({
      ...vehicle,
      arrivalDate: ArrivalDate.from(availableDate, null),
    }),
  ),
]);

/**
 * Returns the schema unchanged, and fails typecheck at the call unless the
 * schema accepts every value of Written. z.ZodType<T> and the satisfies
 * checks bound only what a schema returns, so a schema narrower than the
 * producer (z.number() for number | null, or a required key the producer may
 * omit) would otherwise typecheck and reject stored payloads at delivery.
 */
function acceptingEvery<Written>() {
  return <Schema extends z.ZodTypeAny>(
    schema: Schema &
      ([Written] extends [z.input<Schema>]
        ? unknown
        : { schemaRejectsAValueTheProducerWrites: never }),
  ): Schema => schema;
}

const IntentPayloadSchema = acceptingEvery<SearchAlertData>()(
  z
    .object({
      searchName: z.string(),
      query: z.string(),
      searchUrl: z.string(),
      searchId: z.string(),
      match: z.object({
        count: z.number().int().positive(),
        previewVehicles: z.array(SearchVehicleSchema).readonly(),
      } satisfies Record<
        Exclude<keyof SearchAlertMatch, symbol>,
        z.ZodTypeAny
      >),
    } satisfies Record<keyof SearchAlertData, z.ZodTypeAny>)
    .strict(),
);

// A payload holds up to 10 vehicles; enough lines to name the failing fields.
const MAX_REPORTED_ISSUES = 20;

function issueLines(issues: readonly z.ZodIssue[]): string[] {
  return issues.flatMap((issue) => {
    const path = issue.path.length > 0 ? issue.path.join(".") : "(payload)";
    if (issue.code === "unrecognized_keys") {
      return [`${path} ${issue.code} (${issue.keys.join(", ")})`];
    }
    if (issue.code === "invalid_union") {
      return [
        `${path} ${issue.code}`,
        ...issue.unionErrors.flatMap((error) => issueLines(error.issues)),
      ];
    }
    return [`${path} ${issue.code}`];
  });
}

/**
 * Why a stored payload was rejected, as schema paths, issue codes and field
 * names only. Zod messages and JSON errors can quote stored values, which
 * may include a saved search's query, so they are never included.
 */
export function notificationIntentPayloadIssues(error: unknown): string[] {
  if (error instanceof z.ZodError) {
    return [...new Set(issueLines(error.issues))].slice(0, MAX_REPORTED_ISSUES);
  }
  if (error instanceof SyntaxError) return ["(payload) invalid_json"];
  return ["(payload) unknown_parse_error"];
}

export function parseNotificationIntentPayload(value: string): SearchAlertData {
  const parsed = IntentPayloadSchema.parse(JSON.parse(value));
  return {
    searchName: parsed.searchName,
    query: parsed.query,
    searchUrl: parsed.searchUrl,
    searchId: parsed.searchId,
    match: SearchAlertMatch.create(parsed.match.count, [
      ...parsed.match.previewVehicles,
    ]),
  };
}
