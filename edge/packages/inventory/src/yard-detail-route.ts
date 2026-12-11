import { VehicleName } from "./vehicle-name.ts";

type Filter =
  | { kind: "yard" }
  | { kind: "make"; make: string }
  | { kind: "model"; make: string; model: string };

type Route = { page: number; yard: string; filter: Filter };

type Taxon = { name: string; slug: string };

type Make = Taxon & { key: string; models: readonly Taxon[] };

const sameSlug = (a: string, b: string) =>
  a.replaceAll("-", "").toLowerCase() === b.replaceAll("-", "").toLowerCase();

function parsePage(value: string | undefined) {
  if (value === undefined) return 1;

  if (!/^[1-9]\d{0,3}$/u.test(value)) return null;

  return Number(value);
}

function parse(path: string): Route | null {
  const matched =
    /^\/junkyards\/([a-z0-9-]+\/[a-z0-9-]+)(?:\/make\/([^/]+)(?:\/model\/([^/]+))?)?(?:\/page\/([^/]+))?$/u.exec(
      path,
    );

  if (!matched?.[1]) return null;
  const [, yard, make, model, number] = matched;

  if (model && number) return null;
  const page = parsePage(number);

  if (page === null) return null;

  const filter: Filter = !make
    ? { kind: "yard" }
    : model
      ? { kind: "model", make, model }
      : { kind: "make", make };

  return { yard: "/junkyards/" + yard, filter, page };
}

function resolve(route: Route, catalog: readonly Make[]) {
  const { filter, yard, page } = route;
  const suffix = page === 1 ? "" : "/page/" + page;

  if (filter.kind === "yard")
    return { canonical: yard + suffix, scope: { kind: "yard" as const }, name: null };

  const requested = VehicleName.makeKey(filter.make);
  const make = catalog.find((row) => row.key === requested || sameSlug(row.slug, filter.make));

  if (!make) return null;
  const base = yard + "/make/" + make.slug;

  if (filter.kind === "make")
    return {
      canonical: base + suffix,
      scope: { kind: "make" as const, makeKey: make.key },
      name: make.name,
    };

  const key = VehicleName.modelKey(make.name, filter.model.replaceAll("-", " "));

  const model = make.models.find(
    (row) =>
      (key !== null && VehicleName.modelKey(make.name, row.name) === key) ||
      sameSlug(row.slug, filter.model),
  );

  if (!model) return null;
  const modelKey = VehicleName.modelKey(make.name, model.name);

  if (!modelKey) return null;

  return {
    canonical: base + "/model/" + model.slug,
    scope: { kind: "model" as const, makeKey: make.key, modelKey },
    name: VehicleName.title(make.name, model.name),
  };
}

export const YardDetailRoute = { parse, resolve } as const;
