import { Schema } from "effect";
import { Slug } from "./slug.ts";
import { VehicleName } from "./vehicle-name.ts";
import type { MakeCapture, MakePages } from "./make-pages.ts";

const slug = Schema.String.check(Schema.isPattern(/^[a-z0-9]+(?:-[a-z0-9]+)*$/u));

export const MakeRoutes = Schema.Struct({
  live: Schema.Array(Schema.Struct({ key: Schema.NonEmptyString, slug })),
  retired: Schema.Record(
    Schema.String,
    Schema.String.check(Schema.isPattern(/^\/cars(?:\/[a-z0-9-]+)?$/u)),
  ),
});

const compact = (value: string) => value.replaceAll("-", "").toLowerCase();

function findLive(live: typeof MakeRoutes.Type.live, requested: string) {
  const key = VehicleName.makeKey(requested);

  return live.find((make) => key === make.key || compact(make.slug) === compact(requested));
}

export function makeRoutes(pages: typeof MakePages.Type, history: typeof MakeCapture.Type.history) {
  const live = pages.map(({ key, slug }) => ({ key, slug }));

  const retired = Object.fromEntries(
    history.map(([from, to]) => {
      const target = to.split("/")[2];
      const make = target ? findLive(live, target) : undefined;

      return [from, make ? "/cars/" + make.slug : "/cars"];
    }),
  );

  return { live, retired };
}

export function resolveMake(routes: typeof MakeRoutes.Type, requested: string) {
  const make = findLive(routes.live, requested);

  if (make) return { kind: "live" as const, slug: make.slug };
  const path = "/cars/" + Slug.from(VehicleName.makeName(requested));
  const destination = Object.hasOwn(routes.retired, path) ? routes.retired[path] : undefined;

  return destination ? { kind: "retired" as const, destination } : null;
}
