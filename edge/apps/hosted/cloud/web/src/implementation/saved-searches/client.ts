import { Effect, Result, Schema } from "effect";
import { SavedSearchState, type SavedSearchCommand } from "@junkyard-index/search/saved-search";
import { useEffect, useRef, useState } from "react";

const endpoint = "/api/dashboard/saved-searches";
const Message = Schema.Struct({ message: Schema.NonEmptyString.check(Schema.isMaxLength(1024)) });
const Changed = Schema.Struct({ id: Schema.NonEmptyString });

type Failure = { readonly status: number; readonly message: string };

type Load =
  | { readonly kind: "loading" }
  | { readonly kind: "ready"; readonly value: SavedSearchState }
  | { readonly kind: "failure"; readonly failure: Failure };

function request(init: RequestInit) {
  return Effect.gen(function* () {
    const response = yield* Effect.tryPromise({
      try: () =>
        fetch(endpoint, {
          ...init,
          credentials: "same-origin",
          cache: "no-store",
          redirect: "error",
        }),
      catch: (): Failure => ({
        status: 0,
        message: "The request could not be confirmed. Refresh your saved searches before retrying.",
      }),
    });

    const body: unknown = yield* Effect.tryPromise({
      try: () => response.json(),
      catch: (): Failure => ({
        status: response.status,
        message: "The saved search service returned an unreadable response.",
      }),
    });

    if (!response.ok) {
      const detail = Schema.decodeUnknownResult(Message)(body);

      return yield* Effect.fail({
        status: response.status,
        message: Result.isSuccess(detail)
          ? detail.success.message
          : "Saved searches are temporarily unavailable.",
      });
    }

    return body;
  });
}

export function useSavedSearches(enabled: boolean) {
  const [load, setLoad] = useState<Load>({ kind: "loading" });
  const [version, setVersion] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const inFlight = useRef(false);
  useEffect(() => {
    if (!enabled) {
      setLoad({ kind: "loading" });

      return;
    }

    const controller = new AbortController();

    const read = request({ signal: controller.signal }).pipe(
      Effect.flatMap((body) =>
        Schema.decodeUnknownEffect(SavedSearchState)(body).pipe(
          Effect.mapError((): Failure => ({
            status: 502,
            message: "Saved searches returned an unexpected response. Try again.",
          })),
        ),
      ),
    );

    void Effect.runPromise(Effect.result(read)).then((result) => {
      if (controller.signal.aborted) return;
      setLoad(
        Result.isSuccess(result)
          ? { kind: "ready", value: result.success }
          : { kind: "failure", failure: result.failure },
      );
    });

    return () => controller.abort();
  }, [enabled, version]);

  function refresh() {
    setLoad({ kind: "loading" });
    setVersion((v) => v + 1);
  }

  async function change(command: SavedSearchCommand) {
    if (!enabled || inFlight.current || load.kind !== "ready" || load.value.owner !== "candidate")
      return null;
    inFlight.current = true;
    setBusy(true);
    setError("");

    try {
      const write = request({
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(command),
      }).pipe(
        Effect.flatMap((body) =>
          Schema.decodeUnknownEffect(Changed)(body).pipe(
            Effect.mapError((): Failure => ({
              status: 502,
              message:
                "The saved search change could not be confirmed. Refresh the list before retrying.",
            })),
          ),
        ),
      );

      const result = await Effect.runPromise(Effect.result(write));

      if (Result.isFailure(result)) {
        setError(result.failure.message);

        return null;
      }

      refresh();

      return result.success.id;
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  }

  return { load, busy, error, change, refresh };
}

export type SavedSearchClient = ReturnType<typeof useSavedSearches>;

export type Candidate = Extract<SavedSearchState, { owner: "candidate" }>;
