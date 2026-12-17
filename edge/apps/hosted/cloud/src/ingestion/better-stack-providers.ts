import {
  IngestionSource,
  sourceDisplayNames,
  type IngestionSource as IngestionSourceType,
} from "@junkyard-index/inventory/source";
import { Effect, Schema } from "effect";

const BETTER_STACK_API_URL = "https://uptime.betterstack.com/api/v2";
const PING_TIMEOUT_MS = 5_000;
const API_TIMEOUT_MS = 10_000;
const MAX_REPORT_PAGES = 20;

export const DEFAULT_BETTER_STACK_STATUS_PAGE_ID = 239393;

const HeartbeatUrl = Schema.String.check(
  Schema.makeFilter((value) => {
    try {
      const parsed = new URL(value);

      return parsed.protocol === "https:" || parsed.protocol === "http:";
    } catch {
      return false;
    }
  }),
);

const ProviderConfig = Schema.Struct({
  resourceId: Schema.Int.check(Schema.isGreaterThan(0)),
  heartbeatUrl: Schema.optionalKey(HeartbeatUrl),
});

const ProvidersRecord = Schema.Record(Schema.String, ProviderConfig);

type BetterStackProviderConfig = typeof ProviderConfig.Type;

export type BetterStackProvidersMap = Partial<
  Record<IngestionSourceType, BetterStackProviderConfig>
>;

export type BetterStackFetch = (url: string, init?: RequestInit) => Promise<Response>;

export type ProviderReportState = "published" | "retrying";

const StringOrNumberId = Schema.Union([Schema.String, Schema.Number]);

const StatusReport = Schema.Struct({
  id: StringOrNumberId,
  attributes: Schema.Struct({
    affected_resources: Schema.Array(
      Schema.Struct({
        status_page_resource_id: StringOrNumberId,
        status: Schema.Literals(["resolved", "degraded", "downtime", "maintenance"]),
      }),
    ),
  }),
});

const ReportList = Schema.Struct({
  data: Schema.Array(StatusReport),
  pagination: Schema.optionalKey(
    Schema.Struct({
      next: Schema.NullOr(Schema.String),
    }),
  ),
});

function nextReportPagePath(nextUrl: string | null | undefined): string | null {
  if (!nextUrl) return null;

  try {
    const parsed = new URL(nextUrl);
    const base = new URL(BETTER_STACK_API_URL);

    if (parsed.origin !== base.origin || !parsed.pathname.startsWith(base.pathname)) return null;

    return `${parsed.pathname.slice(base.pathname.length)}${parsed.search}`;
  } catch {
    return null;
  }
}

export class BetterStackReportError extends Schema.TaggedError<BetterStackReportError>()(
  "BetterStackReportError",
  { message: Schema.String },
) {}

export function parseBetterStackProviders(
  raw: string | undefined,
): Effect.Effect<BetterStackProvidersMap, BetterStackReportError> {
  if (raw === undefined || raw.trim() === "") return Effect.succeed({});

  return Effect.gen(function* () {
    let parsedJson: unknown;

    try {
      parsedJson = JSON.parse(raw);
    } catch (error) {
      return yield* new BetterStackReportError({
        message: `BETTERSTACK_PROVIDERS is not valid JSON (${error instanceof Error ? error.message : String(error)}).`,
      });
    }

    const decoded = yield* Schema.decodeUnknownEffect(ProvidersRecord)(parsedJson).pipe(
      Effect.mapError(
        (error) =>
          new BetterStackReportError({
            message: `BETTERSTACK_PROVIDERS must map ingestion sources to { resourceId, heartbeatUrl? }: ${String(error)}`,
          }),
      ),
    );

    const providers: BetterStackProvidersMap = {};

    for (const [rawSource, config] of Object.entries(decoded)) {
      const source = yield* Schema.decodeUnknownEffect(IngestionSource)(rawSource).pipe(
        Effect.mapError(
          (error) =>
            new BetterStackReportError({
              message: `BETTERSTACK_PROVIDERS must map ingestion sources to { resourceId, heartbeatUrl? }: unknown source "${rawSource}" (${String(error)})`,
            }),
        ),
      );

      providers[source] = config;
    }

    return providers;
  });
}

export function reportBetterStackProvider(params: {
  readonly providers: BetterStackProvidersMap;
  readonly apiToken?: string | undefined;
  readonly statusPageId?: number | undefined;
  readonly source: IngestionSourceType;
  readonly state: ProviderReportState;
  readonly fetchImpl?: BetterStackFetch | undefined;
}): Effect.Effect<void, BetterStackReportError> {
  return Effect.gen(function* () {
    const provider = params.providers[params.source];

    if (!provider) return;

    const fetchImpl: BetterStackFetch = params.fetchImpl ?? ((url, init) => fetch(url, init));
    const name = sourceDisplayNames[params.source];
    const statusPageId = params.statusPageId ?? DEFAULT_BETTER_STACK_STATUS_PAGE_ID;
    const heartbeatUrl = provider.heartbeatUrl;

    if (params.state === "published" && heartbeatUrl) {
      const response = yield* Effect.tryPromise({
        try: () =>
          fetchImpl(heartbeatUrl, {
            method: "HEAD",
            signal: AbortSignal.timeout(PING_TIMEOUT_MS),
          }),
        catch: (cause) =>
          new BetterStackReportError({
            message: `Pinging the ${name} Better Stack heartbeat failed: ${cause instanceof Error ? cause.message : String(cause)}`,
          }),
      });

      if (!response.ok) {
        return yield* new BetterStackReportError({
          message: `Pinging the ${name} Better Stack heartbeat returned HTTP ${response.status}; its status row turns red once pings stay missing past the heartbeat's period and grace.`,
        });
      }
    }

    const apiToken = params.apiToken?.trim();

    if (!apiToken) return;

    const apiFetch = (path: string, init?: RequestInit) =>
      Effect.gen(function* () {
        const response = yield* Effect.tryPromise({
          try: () =>
            fetchImpl(`${BETTER_STACK_API_URL}${path}`, {
              ...init,
              signal: AbortSignal.timeout(API_TIMEOUT_MS),
              headers: {
                Authorization: `Bearer ${apiToken}`,
                "Content-Type": "application/json",
              },
            }),
          catch: (cause) =>
            new BetterStackReportError({
              message: `Better Stack ${init?.method ?? "GET"} ${path} failed while reporting ${name}: ${cause instanceof Error ? cause.message : String(cause)}`,
            }),
        });

        if (!response.ok) {
          return yield* new BetterStackReportError({
            message: `Better Stack ${init?.method ?? "GET"} ${path} returned HTTP ${response.status} while reporting ${name}. The ingestion result is unaffected.`,
          });
        }

        return response;
      });

    const reportsPath = `/status-pages/${statusPageId}/status-reports`;
    const resourceId = String(provider.resourceId);

    const allReports: (typeof StatusReport.Type)[] = [];
    let nextPath: string | null = `${reportsPath}?per_page=50`;

    for (let page = 0; page < MAX_REPORT_PAGES && nextPath !== null; page += 1) {
      const currentPath: string = nextPath;
      const listResponse = yield* apiFetch(currentPath);

      const rawReportsText = yield* Effect.tryPromise({
        try: () => listResponse.text(),
        catch: (cause) =>
          new BetterStackReportError({
            message: `Better Stack GET ${currentPath} failed to read body while reporting ${name}: ${cause instanceof Error ? cause.message : String(cause)}`,
          }),
      });

      const reports = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(ReportList))(
        rawReportsText,
      ).pipe(
        Effect.mapError(
          (error) =>
            new BetterStackReportError({
              message: `Better Stack status reports payload invalid while reporting ${name}: ${String(error)}`,
            }),
        ),
      );

      allReports.push(...reports.data);
      const candidateNext = nextReportPagePath(reports.pagination?.next);
      nextPath = candidateNext && candidateNext !== currentPath ? candidateNext : null;
    }

    const openReports = allReports.filter((report) =>
      report.attributes.affected_resources.some(
        (resource) =>
          String(resource.status_page_resource_id) === resourceId && resource.status === "degraded",
      ),
    );

    if (params.state === "retrying") {
      if (openReports.length > 0) return;

      const createResponse = yield* apiFetch(reportsPath, {
        method: "POST",
        body: JSON.stringify({
          title: `${name} update delayed`,
          message: `The latest ${name} inventory update did not complete. Junkyard Index still shows its last successful update and retries automatically.`,
          report_type: "manual",
          notify_subscribers: false,
          affected_resources: [{ status_page_resource_id: resourceId, status: "degraded" }],
        }),
      });

      yield* Effect.promise(() => createResponse.text());

      return;
    }

    for (const open of openReports) {
      const resolveResponse = yield* apiFetch(`${reportsPath}/${String(open.id)}/status-updates`, {
        method: "POST",
        body: JSON.stringify({
          message: `${name} inventory updated successfully.`,
          notify_subscribers: false,
          affected_resources: [{ status_page_resource_id: resourceId, status: "resolved" }],
        }),
      });

      yield* Effect.promise(() => resolveResponse.text());
    }
  });
}
