import { SearchFilterOptions } from "@junkyard-index/search/filter-options";
import { Effect, Schema } from "effect";
import { Atom } from "effect/reactivity";

export const paidFilterOptions = Atom.make(
  Effect.gen(function* () {
    const response = yield* Effect.tryPromise((signal) =>
      fetch("/api/dashboard/search-filters", {
        signal,
        redirect: "error",
        credentials: "same-origin",
      }),
    );

    if (!response.ok)
      return yield* Effect.fail("Filter suggestions returned HTTP " + response.status);
    const text = yield* Effect.tryPromise(() => response.text());

    return yield* Schema.decodeUnknownEffect(Schema.fromJsonString(SearchFilterOptions))(text);
  }),
);
