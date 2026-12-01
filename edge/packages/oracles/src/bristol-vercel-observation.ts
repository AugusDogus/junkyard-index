import { getVercelOidcTokenSync, verifyVercelOidcToken } from "@vercel/oidc";
import { Clock, Config, Effect, Redacted, Schema } from "effect";
import { CaptureFailed } from "./private-capture.ts";

const Source = Schema.Struct({
  team: Schema.String.check(Schema.isPattern(/^team_[A-Za-z0-9]+$/u)),
  project: Schema.String.check(Schema.isPattern(/^prj_[A-Za-z0-9]+$/u)),
  token: Schema.Redacted(Schema.NonEmptyString),
});

type Source = typeof Source.Type;

type Fetch = (request: Request) => Promise<Response>;

const fail = (message: string) => new CaptureFailed({ message });

const Page = Schema.Struct({
  events: Schema.Array(
    Schema.Struct({
      projectId: Schema.String,
      environment: Schema.Literal("production"),
      message: Schema.String,
      truncated: Schema.Literal(false),
      timestamp: Schema.String,
    }),
  ).check(Schema.isMaxLength(100)),
  pagination: Schema.Struct({
    hasMore: Schema.Boolean,
    nextCursor: Schema.NullOr(Schema.NonEmptyString.check(Schema.isMaxLength(4096))),
  }),
  meta: Schema.optional(
    Schema.Struct({
      excludedIntervals: Schema.optional(
        Schema.Array(Schema.Struct({ start: Schema.String, end: Schema.String })),
      ),
    }),
  ),
});

const windows = {
  probe: { start: "2026-11-30T09:00:00.000Z", end: "2026-11-30T09:00:01.000Z" },
  december: { start: "2026-12-01T00:00:00.000Z", end: "2026-12-02T00:13:20.000Z" },
} as const;

type Slot = keyof typeof windows;

const machine = Effect.gen(function* () {
  if (
    (yield* Config.String("VERCEL")) !== "1" ||
    (yield* Config.String("VERCEL_ENV")) !== "production"
  )
    return yield* fail(
      "Run the observation inside the project's trusted production Vercel Function.",
    );

  const team = yield* Config.String("BRISTOL_EXPECTED_TEAM_ID"),
    project = yield* Config.String("BRISTOL_EXPECTED_PROJECT_ID");

  const token = yield* Effect.tryPromise({
    try: async () => {
      const token = getVercelOidcTokenSync();
      await verifyVercelOidcToken(token, {
        projectId: project,
        ownerId: team,
        environment: "production",
        subject: "owner:augies-projects:project:junkyard-index:environment:production",
        issuer: ["https://oidc.vercel.com", "https://oidc.vercel.com/augies-projects"],
      });

      return Redacted.make(token);
    },
    catch: () =>
      fail(
        "Could not verify the Junkyard Index production workload identity against Vercel's signing keys.",
      ),
  });

  return yield* Schema.decodeUnknownEffect(Source)({ team, project, token });
});

const prefix = "Crawl evidence delivery failed for alshned,";

const failureId =
  /^ report ([0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}) \(/u;

// The op reads only this origin, project, environment and failure class.
// The permission probe is a fixed one-second window and cannot certify a day.
export function readBristolLogWindow(slot: Slot, source: Source, send: Fetch) {
  return Effect.gen(function* () {
    const timeRange = windows[slot],
      start = Date.parse(timeRange.start),
      end = Date.parse(timeRange.end);

    if ((yield* Clock.currentTimeMillis) < end)
      return yield* fail("The fixed Vercel observation window has not closed.");

    const ids = new Set<string>(),
      cursors = new Set<string>();

    let cursor: string | null = null,
      seen = 0,
      pages = 0;

    do {
      pages++;

      const body = {
        event: "vercel.log",
        scope: { ownerId: source.team, projectIds: [source.project] },
        timeRange,
        filter: '(environment:"production") AND (evidence AND delivery AND failed AND alshned)',
        select: ["projectId", "environment", "message", "truncated"],
        order: "desc",
        limit: 100,
        cursor: cursor ?? undefined,
      };

      const url = new URL("https://api.vercel.com/v1/observability/events");
      url.searchParams.set("teamId", source.team);

      const response = yield* Effect.tryPromise({
        try: (signal) =>
          send(
            new Request(url, {
              method: "POST",
              redirect: "error",
              signal: AbortSignal.any([signal, AbortSignal.timeout(15000)]),
              headers: {
                authorization: "Bearer " + Redacted.value(source.token),
                "content-type": "application/json",
                "x-vercel-observability-query-reason": "cli/logs-runtime",
              },
              body: JSON.stringify(body),
            }),
          ),
        catch: () => fail("The trusted Vercel log read failed before a response arrived."),
      });

      if (!response.ok) {
        yield* Effect.promise(() => response.body?.cancel() ?? Promise.resolve());

        return yield* fail(
          `The project workload received HTTP ${response.status} from the Vercel historical runtime-log API. Confirm project-granted log-read access.`,
        );
      }

      const page = yield* Effect.tryPromise({
        try: async () => {
          const reader = response.body?.getReader();

          if (!reader) throw new Error("empty");
          const chunks: Uint8Array[] = [];
          let bytes = 0;

          try {
            for (;;) {
              const part = await reader.read();

              if (part.done) break;
              bytes += part.value.byteLength;

              if (bytes > 1024 * 1024) {
                await reader.cancel();
                throw new Error("oversized");
              }

              chunks.push(part.value);
            }

            return Buffer.concat(chunks).toString("utf8");
          } finally {
            reader.releaseLock();
          }
        },
        catch: () =>
          fail(
            "The fixed Vercel log read exceeded its bounded page or returned an incomplete response.",
          ),
      }).pipe(
        Effect.flatMap(Schema.decodeUnknownEffect(Schema.fromJsonString(Page))),
        Effect.mapError(() => fail("The Vercel log response could not be verified as complete.")),
      );

      if (page.meta?.excludedIntervals?.length)
        return yield* fail("The Vercel log read excluded observation intervals.");
      seen += page.events.length;

      if (seen >= 1000 || pages > 10)
        return yield* fail("The Vercel log scan reached its fixed observation limit.");

      for (const event of page.events) {
        const at = Date.parse(event.timestamp);

        if (event.projectId !== source.project || !Number.isFinite(at) || at < start || at >= end)
          return yield* fail(
            "A Vercel log record was outside the fixed project or observation interval.",
          );

        for (const occurrence of event.message.split(prefix).slice(1)) {
          const id = failureId.exec(occurrence)?.[1];

          if (!id)
            return yield* fail(
              "The Vercel log contains a Bristol delivery failure without its report identity.",
            );
          ids.add(id);
        }
      }

      cursor = page.pagination.nextCursor;

      if (
        page.pagination.hasMore !== Boolean(cursor) ||
        (cursor && (cursors.has(cursor) || page.events.length === 0 || pages >= 10))
      )
        return yield* fail("Vercel returned a repeated or incomplete log cursor.");

      if (cursor) cursors.add(cursor);
    } while (cursor);

    return { pages, failedReportIds: [...ids] };
  });
}

// The trusted origin can persist this numeric response after a real API read.
export const probeBristolVercelAccess = Effect.gen(function* () {
  const result = yield* readBristolLogWindow("probe", yield* machine, fetch);

  return {
    slot: "bristol-project-read-probe-v1",
    verifiedPages: result.pages,
    matchedFailures: result.failedReportIds.length,
  };
});

export const readDecemberDeliveryFailures = Effect.gen(function* () {
  const result = yield* readBristolLogWindow("december", yield* machine, fetch);

  return result.failedReportIds;
});

export const verifyBristolProject = Effect.asVoid(machine);
