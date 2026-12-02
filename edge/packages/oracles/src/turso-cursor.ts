import { Config, Effect, Redacted, Schema, Stream } from "effect";
import { CaptureFailed } from "./private-capture.ts";

// Each query returns one text column. The initial cursor header carries a
// bearer-like baton. Discard it without including the frame in diagnostics.
const Frame = Schema.fromJsonString(
  Schema.Union([
    Schema.Struct({ baton: Schema.NullOr(Schema.String) }),
    Schema.Struct({ type: Schema.Literal("step_begin"), step: Schema.Literal(0) }),
    Schema.Struct({
      type: Schema.Literal("row"),
      row: Schema.Tuple([Schema.Struct({ type: Schema.Literal("text"), value: Schema.String })]),
    }),
    Schema.Struct({ type: Schema.Literal("step_end"), affected_row_count: Schema.Literal(0) }),
  ]),
);

type CursorPhase = "header" | "begin" | "rows" | "end";

type ReadQuery = `SELECT ${string}`;

export function readCursor(
  bytes: ReadableStream<Uint8Array>,
  accept: (text: string) => void,
  operation: string,
) {
  const interrupted = () =>
    new CaptureFailed({
      message: `Incomplete or invalid Turso cursor during ${operation}. Repeat the capture.`,
    });

  return Effect.gen(function* () {
    const final = yield* Stream.fromReadableStream({
      evaluate: () => bytes,
      onError: interrupted,
    }).pipe(
      Stream.decodeText(),
      Stream.splitLines,
      Stream.runFoldEffect(
        (): CursorPhase => "header",
        (phase, line) =>
          Effect.gen(function* () {
            const frame = yield* Schema.decodeUnknownEffect(Frame)(line).pipe(
              Effect.mapError(interrupted),
            );

            if ("baton" in frame) {
              if (phase === "header") return "begin" as const;

              return yield* interrupted();
            }

            if (frame.type === "step_begin" && phase === "begin") return "rows" as const;

            if (frame.type === "step_end" && phase === "rows") return "end" as const;

            if (frame.type !== "row" || phase !== "rows") return yield* interrupted();

            yield* Effect.try({ try: () => accept(frame.row[0].value), catch: interrupted });

            return phase;
          }),
      ),
    );

    if (final !== "end") return yield* interrupted();
  });
}

export const tursoReader = Effect.gen(function* () {
  const address = yield* Config.String("TURSO_DATABASE_URL");
  const token = yield* Config.Redacted("TURSO_AUTH_TOKEN");

  const url = yield* Effect.try({
    try: () => new URL(address.replace(/^libsql:/u, "https:")),
    catch: () => new CaptureFailed({ message: "TURSO_DATABASE_URL is not a valid URL." }),
  });

  if (
    url.protocol !== "https:" ||
    !url.hostname.endsWith(".turso.io") ||
    url.username ||
    url.password
  ) {
    return yield* new CaptureFailed({
      message: "The production oracle needs an HTTPS Turso database origin.",
    });
  }

  return cursorReader(url, token);
});

export function cursorReader(url: URL, token: Redacted.Redacted<string>) {
  const cursor = new URL("/v3/cursor", url);

  return (sql: ReadQuery, operation: string, accept: (text: string) => void) =>
    Effect.gen(function* () {
      const response = yield* Effect.tryPromise({
        try: (signal) =>
          fetch(cursor, {
            method: "POST",
            redirect: "error",
            signal,
            headers: {
              "content-type": "application/json",
              authorization: `Bearer ${Redacted.value(token)}`,
            },
            body: JSON.stringify({ batch: { steps: [{ stmt: { sql, want_rows: true } }] } }),
          }),
        catch: () =>
          new CaptureFailed({ message: `Turso did not return a cursor for ${operation}.` }),
      });

      if (!response.ok || !response.body) {
        return yield* new CaptureFailed({
          message: `Turso returned HTTP ${response.status} for ${operation}.`,
        });
      }

      yield* readCursor(response.body, accept, operation);
    });
}
