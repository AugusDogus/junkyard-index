import { Effect, Option, Schema } from "effect";
import { CaptureFailed } from "./private-capture.ts";

const HeaderEntry = Schema.Struct({
  timestamp: Schema.NonEmptyString,
  sha1: Schema.NonEmptyString,
  method: Schema.String,
  answer_code: Schema.String,
  url: Schema.String,
  ip: Schema.NonEmptyString,
  query_headers: Schema.String,
  query_body: Schema.String,
  query_params: Schema.optionalKey(Schema.String),
});

const CorpusEntry = Schema.Struct({
  timestamp: Schema.NonEmptyString,
  signature: Schema.NonEmptyString,
  method: Schema.String,
  status: Schema.String,
  pathname: Schema.String,
  requestBody: Schema.String,
  disposition: Schema.String,
});

const Request = Schema.Struct({
  page: Schema.Natural,
  hitsPerPage: Schema.Literal(1000),
  params: Schema.Literal(""),
  filters: Schema.NonEmptyString,
});

const parseRequest = Schema.decodeUnknownOption(Schema.fromJsonString(Request), {
  onExcessProperty: "error",
});

const primaryQuery = "/1/indexes/vehicles/query";
const browserBatch = "/1/indexes/*/queries";
const site = "https://junkyardindex.com";
const fail = (message: string) => new CaptureFailed({ message });

function client(raw: typeof HeaderEntry.Type) {
  const url = URL.parse(raw.url, site);
  const lines = raw.query_headers.split(/\r?\n/u);

  const values = (name: string) =>
    lines
      .filter((line) => line.toLowerCase().startsWith(name + ":"))
      .map((line) => line.slice(name.length + 1).trim());

  const origins = values("origin");
  const agents = values("user-agent");

  const sdk = [
    ...(url?.searchParams.getAll("x-algolia-agent") ?? []),
    ...values("x-algolia-agent"),
  ];

  return {
    path: url?.origin === site && raw.url.startsWith("/") ? url.pathname : undefined,
    sdk: sdk.some((value) => /instantsearch|\bLite\b/iu.test(value)),
    siteBrowser:
      origins.length === 1 &&
      origins[0] === site &&
      agents.length === 1 &&
      agents[0]?.includes("Mozilla/"),
    direct:
      agents.length === 1 &&
      agents[0] !== "" &&
      origins.length === 0 &&
      values("referer").length === 0 &&
      sdk.length === 0,
  };
}

function recordedParamsMatch(params: string | undefined, request: typeof Request.Type) {
  const logged = new URLSearchParams(params);

  return (
    logged.size === 3 &&
    logged.get("page") === String(request.page) &&
    logged.get("hitsPerPage") === String(request.hitsPerPage) &&
    logged.get("filters") === request.filters
  );
}

// This tests one four-page walk in the historical corpus. Missing rows and
// ambiguous joins fail, so a partial archive cannot produce a provenance verdict.
function judge(
  corpus: readonly (typeof CorpusEntry.Type)[],
  headers: readonly (typeof HeaderEntry.Type)[],
  day: string,
) {
  return Effect.gen(function* () {
    if (
      !/^\d{4}-\d{2}-\d{2}$/u.test(day) ||
      headers.some((row) => !row.timestamp.startsWith(day + "T"))
    )
      return yield* fail("Supply the header archive for the target UTC day.");
    const siteBrowsers = headers.filter((row) => client(row).siteBrowser);

    const sdkBatches = siteBrowsers.filter((row) => {
      const markers = client(row);

      return (
        markers.path === browserBatch &&
        markers.sdk &&
        row.method === "POST" &&
        row.answer_code === "200"
      );
    });

    if (!siteBrowsers.length || sdkBatches.length !== siteBrowsers.length)
      return yield* fail(
        "Same-site browser requests did not corroborate the recorded batch route and SDK.",
      );

    const pages = new Set<number>();
    const addresses = new Set<string>();
    const filters = new Set<string>();
    const seconds: number[] = [];

    for (const row of corpus) {
      if (
        !row.timestamp.startsWith(day + "T") ||
        row.disposition !== "replayable" ||
        row.pathname !== primaryQuery
      )
        continue;
      const request = Option.getOrNull(parseRequest(row.requestBody));

      if (!request) continue;

      const matches = headers.filter(
        (item) => item.timestamp === row.timestamp && item.sha1 === row.signature,
      );

      const raw = matches[0];

      if (
        matches.length !== 1 ||
        !raw ||
        row.method !== "POST" ||
        row.status !== "200" ||
        raw.method !== row.method ||
        raw.answer_code !== row.status ||
        raw.query_body !== row.requestBody
      )
        return yield* fail(
          "Each deep request needs one matching successful header record with the same body.",
        );

      const markers = client(raw);

      if (
        raw.url !== row.pathname ||
        !markers.direct ||
        !recordedParamsMatch(raw.query_params, request)
      )
        return yield* fail(
          "The recorded endpoint, client markers or logged query parameters differ from the direct request.",
        );

      if (request.page > 3 || pages.has(request.page))
        return yield* fail("The recorded page walk is ambiguous.");
      pages.add(request.page);
      addresses.add(raw.ip);
      filters.add(request.filters);
      seconds.push(Date.parse(row.timestamp));
    }

    if (
      pages.size !== 4 ||
      filters.size !== 1 ||
      seconds.some((value) => !Number.isFinite(value)) ||
      Math.max(...seconds) - Math.min(...seconds) > 2000
    )
      return yield* fail(
        "The day lacks a complete corroborated four-page walk with one filter in two seconds.",
      );

    return {
      directPages: pages.size,
      distinctRecordedAddresses: addresses.size,
      sameSiteBrowsers: siteBrowsers.length,
      sdkBatchRequests: sdkBatches.length,
    };
  });
}

export const DeepSearchTraffic = { HeaderEntry, CorpusEntry, judge } as const;
