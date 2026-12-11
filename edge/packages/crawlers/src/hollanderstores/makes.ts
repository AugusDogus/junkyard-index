import { Schema } from "effect";
import { hollanderVin } from "./vin.ts";

export interface HollanderMakeStore {
  // The same ordered positive catalog includes the pinned NHTSA seed and
  // persistent decodes. A cache miss is explicitly null.
  read: (vins: readonly string[]) => Promise<readonly (string | null)[]>;
  write: (positive: ReadonlyMap<string, string>) => Promise<void>;
}

const validMake = (candidate: string) =>
  candidate.length > 0 && !/^(?:unknown|none|other|n\/?a|null|0+)$/i.test(candidate);

const cacheValue = Schema.NullOr(Schema.String);

const response = Schema.Struct({
  Count: Schema.Int,
  Results: Schema.Array(
    Schema.Struct({
      VIN: Schema.String,
      Make: Schema.NullOr(Schema.String),
      ErrorCode: Schema.String,
    }),
  ).check(Schema.isMaxLength(50)),
});

function checkedBatch(vins: readonly string[]) {
  if (
    !vins.length ||
    vins.length > 50 ||
    new Set(vins).size !== vins.length ||
    vins.some((vin) => hollanderVin(vin) !== vin)
  )
    throw new Error("Hollander make lookup requires 1 through 50 distinct check-digit-valid VINs.");
}

function checkedPositive(raw: string) {
  const make = raw.trim();

  if (make.length > 100 || !validMake(make))
    throw new Error("Invalid positive Hollander make in VIN catalog.");

  return make;
}

function decodedBatch(vins: readonly string[], body: string) {
  const result = Schema.decodeUnknownSync(Schema.fromJsonString(response))(body);
  const rows = new Map(result.Results.map((row) => [row.VIN, row]));

  if (
    result.Count !== vins.length ||
    result.Results.length !== vins.length ||
    rows.size !== vins.length ||
    vins.some((vin) => !rows.has(vin))
  )
    throw new Error("NHTSA response contains missing, duplicate or foreign VIN identities.");

  return vins.map((vin) => {
    const candidate = rows.get(vin)?.Make?.trim();

    return candidate && validMake(candidate) ? checkedPositive(candidate) : null;
  });
}

type Purpose = "missing" | "native";

type Lookup = (vins: readonly string[]) => Promise<string>;

type Values = readonly (string | null)[];

type BatchStep = (
  purpose: Purpose,
  vins: readonly string[],
  load: () => Promise<Values>,
) => Promise<Values>;

function validateValues(input: Values, batch: readonly string[]) {
  const values = Schema.decodeUnknownSync(Schema.Array(cacheValue))(input);

  if (values.length !== batch.length)
    throw new Error("Hollander make catalog response length changed.");

  return values.map((value) => (value === null ? null : checkedPositive(value)));
}

async function resolveBatch(
  batch: readonly string[],
  purpose: Purpose,
  store: HollanderMakeStore,
  postBatch: Lookup,
) {
  const values = validateValues(await store.read(batch), batch);

  if (purpose === "native") return values;
  const pending = batch.filter((_vin, index) => values[index] === null);

  if (!pending.length) return values;
  const decoded = decodedBatch(pending, await postBatch(pending));
  const positive = new Map<string, string>();

  for (const [index, vin] of pending.entries()) {
    const value = decoded[index];

    if (value != null) positive.set(vin, value);
  }

  if (positive.size) await store.write(positive);

  return batch.map((vin, index) => values[index] ?? positive.get(vin) ?? null);
}

// Only blanks trigger an upstream decode. An audited miss is private to this
// run, while a positive result enters the persistent catalog across runs.
export async function prepareHollanderMakes(
  missing: readonly string[],
  native: readonly string[],
  store: HollanderMakeStore,
  postBatch: Lookup,
  step: BatchStep = (_purpose, _vins, load) => load(),
) {
  const resolved = new Map<string, string | null>();

  async function resolve(vins: readonly string[], purpose: Purpose) {
    for (let offset = 0; offset < vins.length; offset += 50) {
      const batch = vins.slice(offset, offset + 50);
      checkedBatch(batch);

      const values = validateValues(
        await step(purpose, batch, () => resolveBatch(batch, purpose, store, postBatch)),
        batch,
      );

      for (const [index, vin] of batch.entries()) {
        const value = values[index] ?? null;

        if (purpose === "missing" || value !== null) resolved.set(vin, value);
      }
    }
  }

  await resolve(missing, "missing");
  await resolve(
    native.filter((vin) => !resolved.has(vin)),
    "native",
  );

  return resolved;
}
