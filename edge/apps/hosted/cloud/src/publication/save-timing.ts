import { Clock, Duration, Effect, Exit, Option, Schema, Tracer } from "effect";

interface Query {
  /** The statement and its table, such as `INSERT search.vehicle`. Never a value. */
  readonly statement: string;
  readonly startedAt: number;
  readonly endedAt: number;
}

const sqlStatement =
  /^\W*(?:WITH\b[\s\S]*?\b(SELECT|INSERT|UPDATE|DELETE)\b|(?=(\w+)))(?:[\s\S]*?\b(?:FROM|JOIN|INTO|UPDATE|TABLE)\s+([a-z_]+\.[a-z_]+))?/iu;

export function statementOf(text: string) {
  if (/pg_advisory_xact_lock/iu.test(text) || /^\s*LOCK\b/iu.test(text)) return "LOCK";
  const [, afterWith, first, table] = sqlStatement.exec(text) ?? [];

  return [(afterWith ?? first ?? "?").toUpperCase(), table].filter(Boolean).join(" ");
}

const readText = Schema.decodeUnknownOption(Schema.String);
const round = (ms: number) => Math.round(ms * 10) / 10;

/** Milliseconds covered by at least one query. */
function covered(queries: readonly Query[]) {
  let total = 0;
  let until = Number.NEGATIVE_INFINITY;

  for (const { startedAt, endedAt } of queries.toSorted((a, b) => a.startedAt - b.startedAt)) {
    total += Math.max(0, endedAt - Math.max(startedAt, until));
    until = Math.max(until, endedAt);
  }

  return total;
}

export function summarize(queries: readonly Query[], totalMs: number) {
  const lengths = queries.map((q) => q.endedAt - q.startedAt).sort((a, b) => a - b);
  const at = (share: number) => round(lengths[Math.floor(share * (lengths.length - 1))] ?? 0);
  const byStatement = new Map<string, { n: number; ms: number }>();

  for (const { statement, startedAt, endedAt } of queries) {
    const known = byStatement.get(statement) ?? { n: 0, ms: 0 };
    byStatement.set(statement, { n: known.n + 1, ms: known.ms + endedAt - startedAt });
  }

  const queryMs = covered(queries);

  return {
    totalMs: round(totalMs),
    lockWaitMs: round(byStatement.get("LOCK")?.ms ?? 0),
    queries: queries.length,
    queryMs: round(queryMs),
    betweenMs: round(totalMs - queryMs),
    // Close to one trip to the database and back, because some queries do next to nothing.
    quickMs: at(0.1),
    medianMs: at(0.5),
    slowest: [...byStatement]
      .sort((a, b) => b[1].ms - a[1].ms)
      .slice(0, 6)
      .map(([statement, { n, ms }]) => `${statement} x${n} ${Math.round(ms)}ms`),
  };
}

/** The Cloudflare location this runs in. A scheduled run can start in any of them. */
export const readColo = Effect.tryPromise(async (signal) => {
  if (globalThis.navigator?.userAgent !== "Cloudflare-Workers") return null;
  const response = await fetch("https://www.cloudflare.com/cdn-cgi/trace", { signal });

  return /^colo=([A-Z]{3})$/mu.exec(await response.text())?.[1] ?? null;
}).pipe(
  Effect.timeout(Duration.millis(500)),
  Effect.orElseSucceed(() => null),
);

/**
 * Logs where the time of one crawl save went. It only watches the spans that queries already make,
 * so the save runs exactly as it would without it, and it cannot fail the save.
 *
 * A Worker's clock stands still while its own code runs. Time spent computing therefore shows in
 * the query after it, not in `betweenMs`: compare with the invocation's own CPU time.
 */
export const withSaveTiming = <A, E, R>(source: string, save: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const outer = yield* Effect.tracer;
    const { context } = outer;
    const queries: Query[] = [];

    const watching = Tracer.make({
      ...(context ? { context } : undefined),
      span: (options) => {
        const span = outer.span(options);

        if (options.kind !== "client") return span;
        const end = span.end.bind(span);

        return Object.assign(span, {
          end: (endTime: bigint, exit: Exit.Exit<unknown, unknown>) => {
            const query = Option.orElse(readText(span.attributes.get("db.query.text")), () =>
              readText(span.attributes.get("db.operation.name")),
            );

            if (Option.isSome(query))
              queries.push({
                statement: statementOf(query.value),
                startedAt: Number(options.startTime) / 1e6,
                endedAt: Number(endTime) / 1e6,
              });

            end(endTime, exit);
          },
        });
      },
    });

    const startedAt = yield* Clock.currentTimeMillis;

    return yield* save.pipe(
      Effect.withTracer(watching),
      Effect.onExit((exit) =>
        Effect.gen(function* () {
          const totalMs = (yield* Clock.currentTimeMillis) - startedAt;

          yield* Effect.logInfo("Crawl save timing", {
            source,
            outcome: Exit.isSuccess(exit) ? "saved" : "not saved",
            // A save that was told to stop does not wait for this.
            colo: Exit.hasInterrupts(exit) ? null : yield* readColo,
            ...summarize(queries, totalMs),
          });
        }).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("Crawl save timing could not be logged", cause),
          ),
        ),
      ),
    );
  });
