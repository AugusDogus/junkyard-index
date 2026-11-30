import { Effect, Schema } from "effect";
import { type ChesterfieldDirectory, ChesterfieldQuery, parseChesterfieldForm } from "./form.ts";
import { parseChesterfieldInventory } from "./inventory.ts";

class RejectedChesterfieldPage extends Schema.TaggedError<RejectedChesterfieldPage>()(
  "RejectedChesterfieldPage",
  { message: Schema.String },
) {}

export function readChesterfieldQuery(
  query: ChesterfieldQuery,
  body: string,
  directory?: typeof ChesterfieldDirectory.Type,
) {
  return Effect.gen(function* () {
    const selected = yield* Schema.decodeUnknownEffect(ChesterfieldQuery)(query, {
      onExcessProperty: "error",
    });

    return yield* Effect.try({
      try: () => {
        const page = parseChesterfieldForm(body, selected);

        if (
          directory &&
          (page.lower !== directory.lower ||
            page.upper !== directory.upper ||
            page.makes.length !== directory.makes.length ||
            page.makes.some(
              (make) => !directory.makes.some((m) => m.id === make.id && m.label === make.label),
            ))
        )
          throw new Error(
            "Chesterfield native make directory or year range changed since enumeration.",
          );

        return parseChesterfieldInventory(body);
      },
      catch: (reason) =>
        new RejectedChesterfieldPage({
          message:
            reason instanceof Error
              ? reason.message
              : "Could not parse the Chesterfield inventory form.",
        }),
    });
  });
}
