import { Schema } from "effect";

const key = Schema.NonEmptyString;
const count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));

const record = Schema.fromJsonString(
  Schema.Union([
    Schema.Tuple([Schema.Literal("yard"), key, key]),
    Schema.Tuple([
      Schema.Literal("vehicles"),
      key,
      key,
      Schema.NonEmptyArray(Schema.Tuple([key, Schema.Literals([0, 1])])),
    ]),
    Schema.Tuple([Schema.Literal("totals"), count, count, count]),
  ]),
);

const decode = Schema.decodeUnknownSync(record);

type Yard = {
  source: string;
  code: string;
  registered: boolean;
  vehicles: number;
  active: Set<string>;
};

type Snapshot = { yards: Map<string, Yard>; owners: Map<string, Yard> };

function getYard(yards: Snapshot["yards"], source: string, code: string) {
  const id = JSON.stringify([source, code]);
  const existing = yards.get(id);

  if (existing) return existing;
  const yard: Yard = { source, code, registered: false, vehicles: 0, active: new Set() };
  yards.set(id, yard);

  return yard;
}

export function readMemberships(contents: string): Snapshot {
  const yards: Snapshot["yards"] = new Map();
  const owners: Snapshot["owners"] = new Map();
  let expected: readonly number[] | undefined;
  let registered = 0;
  let active = 0;

  for (const line of contents.trimEnd().split("\n")) {
    const row = decode(line);

    if (row[0] === "totals") {
      if (expected) throw new Error("Repeated inventory totals. Repeat the capture.");
      expected = [row[1], row[2], row[3]];
      continue;
    }

    const yard = getYard(yards, row[1], row[2]);

    if (row[0] === "yard") {
      if (yard.registered) throw new Error("Repeated catalog yard. Repeat the capture.");
      yard.registered = true;
      registered++;
      continue;
    }

    if (yard.vehicles) throw new Error("Repeated yard membership group. Repeat the capture.");
    yard.vehicles = row[3].length;

    for (const [vin, present] of row[3]) {
      if (owners.has(vin)) throw new Error("Multiple records claim a VIN. Repeat the capture.");
      owners.set(vin, yard);

      if (present === 1) {
        yard.active.add(vin);
        active++;
      }
    }
  }

  if (
    !expected ||
    registered !== expected[0] ||
    owners.size !== expected[1] ||
    active !== expected[2]
  )
    throw new Error(
      "Catalog, vehicle or active VIN totals differ from the database counts. Repeat the capture.",
    );

  return { yards, owners };
}

// Classify an active VIN at this yard against the other database's complete vehicle table.
function differences(yard: Yard | undefined, other: Snapshot, counterpart: Yard | undefined) {
  let absent = 0;
  let markedMissing = 0;
  let activeElsewhere = 0;

  for (const vin of yard?.active ?? []) {
    if (counterpart?.active.has(vin)) continue;
    const owner = other.owners.get(vin);

    if (!owner) absent++;
    else if (owner.active.has(vin)) activeElsewhere++;
    else markedMissing++;
  }

  return {
    absent,
    markedMissing,
    activeElsewhere,
    total: absent + markedMissing + activeElsewhere,
  };
}

function counts(yard: Yard | undefined) {
  return yard
    ? { registered: yard.registered, vehicles: yard.vehicles, active: yard.active.size }
    : null;
}

export function compareMemberships(turso: Snapshot, postgres: Snapshot) {
  return [...new Set([...turso.yards.keys(), ...postgres.yards.keys()])].sort().map((id) => {
    const left = turso.yards.get(id);
    const right = postgres.yards.get(id);
    const yard = left ?? right;

    if (!yard) throw new Error("The yard key is missing from both input snapshots.");

    const from = left?.active.size ?? 0;
    const to = right?.active.size ?? 0;
    const onlyTurso = differences(left, postgres, right);
    const onlyPostgres = differences(right, turso, left);

    return {
      source: yard.source,
      code: yard.code,
      turso: counts(left),
      postgres: counts(right),
      onlyTurso,
      onlyPostgres,
      shared: from - onlyTurso.total,
      aboveOnePercent: Math.abs(from - to) * 100 > from,
      equalCountDifferentVins: from === to && onlyTurso.total > 0,
    };
  });
}
