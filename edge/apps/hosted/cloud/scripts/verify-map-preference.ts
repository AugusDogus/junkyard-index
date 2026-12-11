import type { AccountMapPreference } from "@junkyard-index/inventory/map-location";
import assert from "node:assert/strict";
import { Effect } from "effect";
import { SqlClient } from "effect/sql";

export const verifyMapPreference = Effect.fnUntraced(function* (
  port: string,
  key: string,
  cookie: string,
  userId: string,
) {
  const sql = yield* SqlClient.SqlClient;
  const url = "http://127.0.0.1:" + port + "/api/map/location-preference";

  const read = (session: string, expected: typeof AccountMapPreference.Type) =>
    Effect.promise(async () => {
      const response = await fetch(url, {
        headers: { authorization: "Bearer " + key, cookie: session, "x-user-id": userId },
      });

      assert.equal(response.status, 200);
      assert.equal(response.headers.get("cache-control"), "private, no-store");
      assert.deepEqual(await response.json(), expected);
    });

  yield* read(cookie, null);
  yield* sql`UPDATE auth."user" SET location_preference_mode='zip', location_zip_code='48201',
    location_lat=42.34, location_lng=-83.06 WHERE id=${userId}`;
  yield* read(cookie, { origin: { lat: 42.34, lng: -83.06 } });
  yield* read("", null);
  yield* read(cookie + "invalid", null);
  yield* read(cookie + "; " + cookie, null);
  yield* sql`UPDATE auth."user" SET location_preference_mode='auto' WHERE id=${userId}`;
  yield* read(cookie, { origin: null });
  yield* sql`UPDATE auth."user" SET location_preference_mode='zip', location_lat=91 WHERE id=${userId}`;
  yield* read(cookie, { origin: null });
  yield* sql`UPDATE auth."user" SET location_preference_mode='old-mode' WHERE id=${userId}`;
  yield* read(cookie, null);
});
