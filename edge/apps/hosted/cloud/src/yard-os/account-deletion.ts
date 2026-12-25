import { Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";

/** Stands in for people who deleted their account but whose yard records remain.
 * It has no credentials, and Better Auth rejects its email as malformed. */
export const deletedUserId = "deleted-user";

const YardNames = Schema.Array(Schema.Struct({ name: Schema.String }));

/** Locks the user's yards, then names the ones nobody else could operate.
 * `revokeYardMember` takes the same lock, so two departures cannot empty a yard. */
export const lockYardsLeftEmpty = Effect.fnUntraced(function* (userId: string) {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`SELECT id FROM yard_os.yard_profile
    WHERE id IN (
      SELECT yard_id FROM yard_os.yard_membership WHERE user_id = ${userId} AND status = 'active'
    )
    ORDER BY id FOR NO KEY UPDATE`;

  // A separate statement sees members removed while the lock was awaited.
  const yards = yield* Schema.decodeUnknownEffect(YardNames)(
    yield* sql`SELECT y.name FROM yard_os.yard_profile y
      JOIN yard_os.yard_membership m ON m.yard_id = y.id
      WHERE m.user_id = ${userId} AND m.status = 'active'
        AND NOT EXISTS (
          SELECT 1 FROM yard_os.yard_membership other
          WHERE other.yard_id = y.id AND other.user_id <> ${userId} AND other.status = 'active'
        )
      ORDER BY y.name`,
  );

  return yards.map((yard) => yard.name);
});

export const detachYardRecords = Effect.fnUntraced(function* (userId: string) {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`INSERT INTO auth."user"(id, name, email)
    SELECT ${deletedUserId}, 'Deleted user', ${deletedUserId}
    WHERE EXISTS (SELECT 1 FROM yard_os.yard_invite WHERE ${userId} IN (invited_by, accepted_by))
      OR EXISTS (SELECT 1 FROM yard_os.intake_vehicle WHERE created_by = ${userId})
      OR EXISTS (SELECT 1 FROM yard_os.intake_photo WHERE created_by = ${userId})
      OR EXISTS (SELECT 1 FROM yard_os.intake_event WHERE actor_user_id = ${userId})
    ON CONFLICT (id) DO NOTHING`;

  yield* sql`UPDATE yard_os.yard_invite SET invited_by = ${deletedUserId} WHERE invited_by = ${userId}`;
  yield* sql`UPDATE yard_os.yard_invite SET accepted_by = ${deletedUserId} WHERE accepted_by = ${userId}`;
  yield* sql`UPDATE yard_os.intake_vehicle SET created_by = ${deletedUserId} WHERE created_by = ${userId}`;
  yield* sql`UPDATE yard_os.intake_photo SET created_by = ${deletedUserId} WHERE created_by = ${userId}`;
  yield* sql`UPDATE yard_os.intake_event SET actor_user_id = ${deletedUserId} WHERE actor_user_id = ${userId}`;
});
