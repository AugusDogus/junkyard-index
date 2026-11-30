import { Effect, Schema } from "effect";
import { ChesterfieldQuery, parseChesterfieldForm } from "./form.ts";
import { parseChesterfieldInventory } from "./inventory.ts";

class RejectedChesterfieldPage extends Schema.TaggedError<RejectedChesterfieldPage>()(
  "RejectedChesterfieldPage",
  { message: Schema.String },
) {}

export function readChesterfieldQuery(query: ChesterfieldQuery, body: string) {
  return Effect.gen(function* () {
    const selected = yield* Schema.decodeUnknownEffect(ChesterfieldQuery)(query, {
      onExcessProperty: "error",
    });

    return yield* Effect.try({
      try: () => {
        parseChesterfieldForm(body, selected);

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
