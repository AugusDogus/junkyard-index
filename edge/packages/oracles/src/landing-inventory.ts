import { load } from "cheerio";
import { Predicate, Schema } from "effect";
import { MapYard, LandingArrival } from "@junkyard-index/inventory/landing-page";

const Yards = Schema.NonEmptyArray(MapYard);

const Inventory = Schema.Struct({
  yards: Yards,
  vehicles: Schema.Array(LandingArrival),
});

const decode = Schema.decodeUnknownSync(Inventory, { onExcessProperty: "error" });
const decodeYards = Schema.decodeUnknownSync(Yards, { onExcessProperty: "error" });

const json = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Json));

const object = (value: Schema.Json | undefined): value is Schema.JsonObject =>
  Predicate.isObject(value) && !Array.isArray(value);

const array = (value: Schema.Json | undefined): value is readonly Schema.Json[] =>
  Array.isArray(value);

function findArrays(tree: Schema.Json, name: string): (readonly Schema.Json[])[] {
  if (array(tree)) return tree.flatMap((node) => findArrays(node, name));

  if (!object(tree)) return [];
  const children = Object.values(tree).flatMap((node) => findArrays(node, name));
  const field = tree[name];

  return array(field) ? [field, ...children] : children;
}

function single(arrays: (readonly Schema.Json[])[], key: string) {
  const [list] = arrays;

  if (!list || arrays.length !== 1)
    throw new Error("Expected one archived " + key + " collection.");

  return list;
}

export function recordedLandingInventory(body: string, home: boolean) {
  const document = load(body);
  const prefix = "self.__next_f.push(";

  const flight = document("script")
    .toArray()
    .map((node) => document(node).text())
    .filter((script) => script.startsWith(prefix + "[1,"))
    .map(
      (script) =>
        Schema.decodeUnknownSync(Schema.Tuple([Schema.Literal(1), Schema.String]))(
          JSON.parse(script.slice(prefix.length, -1)),
        )[1],
    )
    .join("");

  // Component model records start with a hexadecimal ID and a JSON array.
  const models = flight
    .split("\n")
    .filter((line) => /^[a-f0-9]+:\[/u.test(line))
    .map((line) => json(line.slice(line.indexOf(":") + 1)));

  return decode({
    yards: single(
      findArrays(models, "yards").filter((items) => object(items[0]) && "vehicleCount" in items[0]),
      "yards",
    ),
    vehicles: home ? single(findArrays(models, "vehicles"), "arrivals") : [],
  });
}

function astroProp(wire: Schema.Json | undefined): Schema.Json {
  if (!array(wire) || wire.length !== 2) throw new Error("Malformed island prop.");
  const [tag, value] = wire;

  if (value === undefined) throw new Error("Missing serialized prop.");

  if (tag === 1 && array(value)) return value.map(astroProp);

  if (tag !== 0) throw new Error("Unexpected island prop type.");

  if (!object(value)) return value;

  return Object.fromEntries(Object.entries(value).map(([name, field]) => [name, astroProp(field)]));
}

/** The home page's map names a file for its yards; `/map` carries them in its props. */
export async function builtLandingYards(
  body: string,
  home: boolean,
  read: (path: string) => Promise<string>,
) {
  const document = load(body);

  const get = (component: string, field: string) => {
    const island = document(`astro-island[component-export="${component}"]`);

    if (island.length !== 1) throw new Error("Expected one built " + component + " island.");
    const props = json(island.attr("props") ?? "");

    if (!object(props)) throw new Error("Missing island props.");

    return astroProp(props[field]);
  };

  return decodeYards(
    home
      ? json(await read(Schema.decodeUnknownSync(Schema.String)(get("HomeYardMap", "yardsPath"))))
      : get("YardMap", "yards"),
  );
}
