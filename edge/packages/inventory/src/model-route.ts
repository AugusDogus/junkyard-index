import { Schema } from "effect";
import { MakePages } from "./make-pages.ts";
import { Slug } from "./slug.ts";
import { VehicleName } from "./vehicle-name.ts";

const slug = MakePages.value.fields.slug;

const historicalPath = Schema.String.check(
  Schema.isPattern(/^\/cars\/[a-z0-9-]+(?:\/[a-z0-9-]*)?$/u),
);

export const UrlHistory = Schema.NonEmptyArray(
  Schema.Tuple([
    historicalPath,
    Schema.String.check(Schema.isPattern(/^(?:|\/cars(?:\/[a-z0-9-]+){0,2})$/u)),
  ]),
);

const routeMake = Schema.Struct({
  key: Schema.String,
  slug,
  name: Schema.String,
  models: Schema.Array(Schema.Struct({ key: Schema.String, slug })),
});

export const ModelRoutes = Schema.Struct({
  makes: Schema.Array(routeMake),
  retired: Schema.Record(Schema.String, Schema.String),
});

type Make = typeof routeMake.Type;

type Catalog = typeof ModelRoutes.Type;

const sameSlug = (left: string, right: string) =>
  left.toLowerCase().replaceAll("-", "") === right.toLowerCase().replaceAll("-", "");

function makeAt(makes: readonly Make[], name: string) {
  const key = VehicleName.makeKey(name);

  return makes.find((make) => make.key === key || sameSlug(make.slug, name));
}

function modelAt(make: Make, segment: string) {
  const key = VehicleName.modelKey(make.name, segment.replaceAll("-", " "));

  return (
    make.models.find((model) => model.key === key) ??
    make.models.find((model) => sameSlug(model.slug, segment))
  );
}

function destination(makes: readonly Make[], path: string) {
  const [, , makeSlug, modelSlug] = path.split("/");
  const make = makeSlug && makeAt(makes, makeSlug);

  if (!make) return "/cars";
  const model = modelSlug && modelAt(make, modelSlug);

  return "/cars/" + make.slug + (model ? "/" + model.slug : "");
}

export function modelRoutes(
  pages: typeof MakePages.Type,
  history: typeof UrlHistory.Type,
): Catalog {
  return modelRoutesFromRetired(
    pages,
    Object.fromEntries(history.filter(([from]) => from.split("/").length === 4)),
  );
}

export function modelRoutesFromRetired(
  pages: typeof MakePages.Type,
  retired: Catalog["retired"],
): Catalog {
  const makes = pages.map((make) => ({
    key: make.key,
    name: make.name,
    slug: make.slug,
    models: make.models.flatMap((m) => {
      const key = VehicleName.modelKey(make.name, m.name);

      return key ? [{ key, slug: m.slug }] : [];
    }),
  }));

  return { makes, retired };
}

export function resolveModel(routes: Catalog, makeSlug: string, modelSlug: string) {
  const make = makeAt(routes.makes, makeSlug);
  const model = make && modelAt(make, modelSlug);

  if (make && model)
    return { kind: "live" as const, href: "/cars/" + make.slug + "/" + model.slug };

  const name = VehicleName.makeName(makeSlug);
  const normalized = modelSlug.replaceAll("-", " ");
  const prefix = "/cars/" + Slug.from(name);
  const path = prefix + "/" + Slug.from(VehicleName.modelName(name, normalized));

  if (Object.hasOwn(routes.retired, path))
    return {
      kind: "retired" as const,
      href: destination(routes.makes, routes.retired[path] || prefix),
    };

  const wanted = VehicleName.modelKey(name, normalized);

  const matches = new Set(
    Object.entries(routes.retired)
      .filter(
        ([from]) =>
          from.startsWith(prefix + "/") &&
          VehicleName.modelKey(name, from.slice(prefix.length + 1).replaceAll("-", " ")) === wanted,
      )
      .map(([, to]) => to),
  );

  if (!matches.size) return null;
  const [only] = matches;

  return {
    kind: "retired" as const,
    href: destination(routes.makes, matches.size === 1 && only ? only : prefix),
  };
}
