import { Effect } from "effect";
import { SqlClient } from "effect/sql";

/** Whether an offer ships the part or hands it over. Only a buyer who takes either leaves it open. */
export const addOfferDeliveryMethod = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE bounties.offer
    ADD COLUMN IF NOT EXISTS delivery_method text
      CHECK (delivery_method IS NULL OR delivery_method IN ('ship', 'pickup'))`;
});
