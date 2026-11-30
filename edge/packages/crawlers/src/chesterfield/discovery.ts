import { Effect } from "effect";
import { ChesterfieldEvidenceError, chesterfieldIdentity } from "./census.ts";
import { ChesterfieldDirectory, hasDirectory, parseChesterfieldForm } from "./form.ts";
import { parseChesterfieldInventory } from "./inventory.ts";
import { parseChesterfieldYards } from "./yard.ts";

type Documents = {
  session: Effect.Effect<string, ChesterfieldEvidenceError>;
  newest: Effect.Effect<string, ChesterfieldEvidenceError>;
  models: (make: string) => Effect.Effect<string, ChesterfieldEvidenceError>;
};

const read = <A>(f: () => A) =>
  Effect.try({
    try: f,
    catch: (error) =>
      new ChesterfieldEvidenceError({
        message:
          error instanceof Error ? error.message : "Invalid Chesterfield discovery document.",
      }),
  });

export function discoverChesterfield(documents: Documents) {
  return Effect.gen(function* () {
    const session = yield* documents.session;
    const { lower, upper, makes } = yield* read(() => parseChesterfieldForm(session));
    const directory: typeof ChesterfieldDirectory.Type = { lower, upper, makes };
    const yards = yield* read(() => parseChesterfieldYards(session));
    const newest = yield* documents.newest;
    const records = yield* read(() => parseChesterfieldInventory(newest, 3));
    const searchable = new Set(makes.map((m) => m.label.toUpperCase()));
    const controls = [];

    for (const row of records) {
      if (
        !/^\d{4}$/.test(row.year) ||
        Number(row.year) < Number(lower) ||
        Number(row.year) > Number(upper)
      )
        return yield* new ChesterfieldEvidenceError({
          message: "Newest car year falls outside the native directory bounds.",
        });

      if (!searchable.has(row.make.toUpperCase())) {
        // The ordinary connector verified AMC is absent from the native make selector.
        if (row.make.toUpperCase() === "AMC") continue;

        return yield* new ChesterfieldEvidenceError({
          message: "Newest car belongs to an unverified off-directory make.",
        });
      }

      controls.push({ yard: row.yard, stock: row.stock, identity: chesterfieldIdentity(row) });
    }

    const queries = [];

    for (const make of makes) {
      const body = yield* documents.models(make.id);
      const form = yield* read(() => parseChesterfieldForm(body));

      if (form.selectedMake !== make.id || !hasDirectory(form, directory))
        return yield* new ChesterfieldEvidenceError({
          message: "Chesterfield returned a different native make or directory.",
        });

      for (const model of form.models) queries.push({ makeId: make.id, modelId: model.id });
    }

    return { yards, directory, controls, queries };
  });
}
