import { SearchCard } from "@junkyard-index/inventory/search-card";
import { Atom } from "effect/reactivity";
import { Effect, Schema } from "effect";

const BadQuery = Schema.Struct({ message: Schema.NonEmptyString.check(Schema.isMaxLength(512)) });

const Viewer = Schema.Literals(["guest", "unconfirmed", "free", "lite", "full"]);

const BuyerPage = Schema.Struct({
  viewer: Schema.optionalKey(Viewer),
  nbHits: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  extraFullServiceCount: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  hits: Schema.Array(SearchCard).check(Schema.isMaxLength(24)),
});

export type BuyerPage = Omit<typeof BuyerPage.Type, "viewer"> & {
  readonly viewer: typeof Viewer.Type;
};

class GuestSearchUnavailable extends Schema.TaggedError<GuestSearchUnavailable>()(
  "GuestSearchUnavailable",
  {
    reason: Schema.Literals(["request", "parameters", "response"]),
    detail: Schema.optionalKey(Schema.String),
  },
) {}

export const guestPageAtom = Atom.family((search: string) =>
  Atom.make(
    Effect.gen(function* () {
      const response = yield* Effect.tryPromise({
        try: (signal) => fetch("/api/dashboard/search" + search, { signal }),
        catch: () => new GuestSearchUnavailable({ reason: "request" }),
      });

      if (response.status === 400) {
        const text = yield* Effect.tryPromise({
          try: () => response.text(),
          catch: () => new GuestSearchUnavailable({ reason: "parameters" }),
        });

        const parsed = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(BadQuery))(
          text,
        ).pipe(Effect.mapError(() => new GuestSearchUnavailable({ reason: "parameters" })));

        return yield* new GuestSearchUnavailable({ reason: "parameters", detail: parsed.message });
      }

      if (!response.ok) return yield* new GuestSearchUnavailable({ reason: "request" });

      const data: unknown = yield* Effect.tryPromise({
        try: () => response.json(),
        catch: () => new GuestSearchUnavailable({ reason: "response" }),
      });

      const result = yield* Schema.decodeUnknownEffect(BuyerPage)(data).pipe(
        Effect.mapError(() => new GuestSearchUnavailable({ reason: "response" })),
      );

      const page = Number(new URLSearchParams(search).get("page") ?? 0);
      // Archived guest responses predate the viewer field. Only page zero can be a guest response.
      const viewer = result.viewer ?? "guest";

      if (
        (page && viewer !== "lite" && viewer !== "full") ||
        result.hits.length !== Math.min(24, Math.max(0, result.nbHits - 24 * page))
      )
        return yield* new GuestSearchUnavailable({ reason: "response" });

      return { ...result, viewer };
    }),
  ),
);
