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

export function openChesterfieldDirectory(documents: Pick<Documents, "session" | "newest">) {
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

    return { yards, directory, controls };
  });
}

export function readChesterfieldModelQueries(
  directory: typeof ChesterfieldDirectory.Type,
  makeId: string,
  body: string,
) {
  return Effect.gen(function* () {
    const form = yield* read(() => parseChesterfieldForm(body));

    if (form.selectedMake !== makeId || !hasDirectory(form, directory))
      return yield* new ChesterfieldEvidenceError({
        message: "Chesterfield returned a different native make or directory.",
      });

    return form.models.map((model) => ({ makeId, modelId: model.id }));
  });
}

export function discoverChesterfield(documents: Documents) {
  return Effect.gen(function* () {
    const opened = yield* openChesterfieldDirectory(documents);
    const queries = [];

    for (const make of opened.directory.makes) {
      const body = yield* documents.models(make.id);
      queries.push(...(yield* readChesterfieldModelQueries(opened.directory, make.id, body)));
    }

    return { ...opened, queries };
  });
}
