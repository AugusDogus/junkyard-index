import { createIsomorphicFn } from "@tanstack/react-start";
import { getRequestHeader } from "@tanstack/react-start/server";
import { Effect, Option, Result, Schema } from "effect";
import {
  SaveOnceResult,
  SavedSearchState,
  type SavedSearchCommand,
  type SaveSearchOnce,
} from "@junkyard-index/search/saved-search";
import { useEffect, useRef, useState } from "react";

const endpoint = "/api/dashboard/saved-searches";
const Message = Schema.Struct({ message: Schema.NonEmptyString.check(Schema.isMaxLength(1024)) });
const Changed = Schema.Struct({ id: Schema.NonEmptyString });
const CACHE_TTL_MS = 60_000;

type Failure = { readonly status: number; readonly message: string };

export type SavedSearchLoad =
  | { readonly kind: "loading" }
  | { readonly kind: "ready"; readonly value: SavedSearchState }
  | { readonly kind: "failure"; readonly failure: Failure };

let cachedSaved: { readonly value: SavedSearchState; readonly at: number } | null = null;
let inflightSaved: Promise<SavedSearchLoad> | null = null;
let cacheGeneration = 0;

function setCachedSaved(value: SavedSearchState, generation = cacheGeneration) {
  if (!("document" in globalThis)) return;

  if (generation !== cacheGeneration) return;
  cachedSaved = { value, at: Date.now() };
}

export function invalidateSavedSearchesCache() {
  cacheGeneration += 1;
  cachedSaved = null;
  inflightSaved = null;
}

export function readCachedSaved(): SavedSearchLoad | null {
  if (!("document" in globalThis)) return null;

  if (!cachedSaved || Date.now() - cachedSaved.at > CACHE_TTL_MS) return null;

  return { kind: "ready", value: cachedSaved.value };
}

function decodeEncodedSavedHeader(raw: string | undefined): SavedSearchLoad {
  if (!raw) return { kind: "loading" };

  try {
    const parsed: unknown = JSON.parse(decodeURIComponent(raw));
    const decoded = Schema.decodeUnknownOption(SavedSearchState)(parsed);

    return Option.isSome(decoded) ? { kind: "ready", value: decoded.value } : { kind: "loading" };
  } catch {
    return { kind: "loading" };
  }
}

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

export function saveSearchOnce(command: SaveSearchOnce) {
  const write = request({
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(command),
  }).pipe(
    Effect.flatMap((body) =>
      Schema.decodeUnknownEffect(SaveOnceResult)(body).pipe(
        // The search may have been saved, so this counts as no answer.
        Effect.mapError((): Failure => ({ status: 0, message: "The answer was not readable." })),
      ),
    ),
  );

  invalidateSavedSearchesCache();

  return Effect.runPromise(Effect.result(write));
}

export async function fetchSavedSearchesClient(force = false): Promise<SavedSearchLoad> {
  if (!force) {
    const warm = readCachedSaved();

    if (warm) return warm;

    if (inflightSaved) return inflightSaved;
  } else {
    cacheGeneration += 1;
  }

  const generation = cacheGeneration;
  let run: Promise<SavedSearchLoad> | null = null;

  run = (async (): Promise<SavedSearchLoad> => {
    const read = request({}).pipe(
      Effect.flatMap((body) =>
        Schema.decodeUnknownEffect(SavedSearchState)(body).pipe(
          Effect.mapError((): Failure => ({
            status: 502,
            message: "Saved searches returned an unexpected response. Try again.",
          })),
        ),
      ),
    );

    try {
      const result = await Effect.runPromise(Effect.result(read));

      if (Result.isSuccess(result)) {
        setCachedSaved(result.success, generation);

        return { kind: "ready", value: result.success };
      }

      if (result.failure.status === 401 && generation === cacheGeneration) {
        invalidateSavedSearchesCache();
      }

      return { kind: "failure", failure: result.failure };
    } finally {
      if (inflightSaved === run) inflightSaved = null;
    }
  })();

  inflightSaved = run;

  return run;
}

export const loadSavedSearches = createIsomorphicFn()
  .server((): SavedSearchLoad => decodeEncodedSavedHeader(getRequestHeader("x-jyi-saved-searches")))
  .client((): Promise<SavedSearchLoad> => fetchSavedSearchesClient(false));

export function useSavedSearches(enabled: boolean, initialLoad?: SavedSearchLoad) {
  const [load, setLoad] = useState<SavedSearchLoad>(() => {
    if (!enabled) return { kind: "loading" };

    if (initialLoad && initialLoad.kind !== "loading") return initialLoad;

    return readCachedSaved() ?? { kind: "loading" };
  });

  const [version, setVersion] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const lastErrorStatusRef = useRef<number | null>(null);
  const inFlight = useRef(false);

  useEffect(() => {
    if (!enabled) {
      setLoad({ kind: "loading" });

      return;
    }

    if (version === 0 && initialLoad?.kind === "ready") {
      setCachedSaved(initialLoad.value);
      setLoad(initialLoad);

      return;
    }

    if (version === 0) {
      const warm = readCachedSaved();

      if (warm) {
        setLoad(warm);

        return;
      }
    }

    const controller = new AbortController();
    const generation = cacheGeneration;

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

      if (Result.isSuccess(result)) {
        setCachedSaved(result.success, generation);
        setLoad({ kind: "ready", value: result.success });
      } else {
        if (result.failure.status === 401 && generation === cacheGeneration) {
          invalidateSavedSearchesCache();
        }

        setLoad({ kind: "failure", failure: result.failure });
      }
    });

    return () => controller.abort();
  }, [enabled, version, initialLoad]);

  function refresh() {
    invalidateSavedSearchesCache();
    setLoad((current) => (current.kind === "ready" ? current : { kind: "loading" }));
    setVersion((v) => v + 1);
  }

  async function change(command: SavedSearchCommand) {
    if (!enabled || inFlight.current || load.kind !== "ready" || load.value.owner !== "candidate")
      return null;
    inFlight.current = true;
    setBusy(true);
    setError("");
    lastErrorStatusRef.current = null;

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
        lastErrorStatusRef.current = result.failure.status;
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

  return {
    load,
    busy,
    error,
    lastErrorStatus: () => lastErrorStatusRef.current,
    change,
    refresh,
  };
}

export type SavedSearchClient = ReturnType<typeof useSavedSearches>;

export type Candidate = Extract<SavedSearchState, { owner: "candidate" }>;
