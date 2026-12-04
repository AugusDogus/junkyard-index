import { Effect, Schema } from "effect";

export class InvalidPublicVinplusCensus extends Schema.TaggedError<InvalidPublicVinplusCensus>()(
  "InvalidPublicVinplusCensus",
  { message: Schema.String },
) {}

export type Control =
  | { target: string; method: "GET" }
  | { target: string; method: "POST"; body: string };

export type ReadControl<E = InvalidPublicVinplusCensus, R = never> = (
  control: Control,
) => Effect.Effect<string, E, R>;

export function check<A>(parse: () => A) {
  return Effect.try({
    try: parse,
    catch: (cause) =>
      new InvalidPublicVinplusCensus({
        message: cause instanceof Error ? cause.message : String(cause),
      }),
  });
}

export const get = (target: string): Control => ({ target, method: "GET" });
export const post = (target: string, body: string): Control => ({ target, method: "POST", body });

export type ReplayMembership = {
  vehicles: readonly { vin: string; locationCode: string }[];
  observedVins: readonly string[];
};

export type ReadCheckpoint = {
  pages: number;
  read: ReadControl;
  verify: (result: ReplayMembership) => Effect.Effect<void, InvalidPublicVinplusCensus>;
};

export function orderJson(value: Schema.Json): Schema.Json {
  if (Array.isArray(value)) return value.map(orderJson);

  if (Schema.is(Schema.JsonObject)(value))
    return Object.fromEntries(
      Object.entries(value)
        .toSorted(([a], [b]) => a.localeCompare(b))
        .map(([key, child]) => [key, orderJson(child)]),
    );

  return value;
}
