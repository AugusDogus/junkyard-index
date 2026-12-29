import assert from "node:assert/strict";
import { userInfo } from "node:os";
import { PgClient } from "@effect/sql-pg";
import { Effect, Redacted } from "effect";
import { HttpServerResponse } from "effect/http";
import { SqlClient } from "effect/sql";
import { readDirectorySitemap } from "../src/directory-sitemap.ts";
import { readLegacyInventory } from "../src/legacy-inventory.ts";
import { memorySnapshotStore } from "../src/yard-snapshots/memory-store.ts";
import { syncYardSnapshots } from "../src/yard-snapshots/sync.ts";

const socket = process.env.TEST_PG_SOCKET;

if (!socket || !/^\/tmp\/jyi-postgres\.[A-Za-z0-9]+$/u.test(socket))
  throw Error("Run the disposable yard-context check.");

const url = Redacted.make(`postgresql://${userInfo().username}@localhost/postgres?host=${socket}`);

await Effect.runPromise(
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    const { store } = memorySnapshotStore();

    const read = Effect.fnUntraced(function* (kind: "hubs" | "makes" | "chains") {
      yield* syncYardSnapshots(store);

      const response = HttpServerResponse.toWeb(yield* readDirectorySitemap(store, kind));

      assert.equal(response.status, 200);

      return yield* Effect.promise(() => response.text());
    });

    assert.match(yield* read("hubs"), /fixture-yard-madison/u);
    yield* sql`INSERT INTO inventory.native_yard_directory(singleton,inputs) VALUES(true,'[]')`;
    assert.match(yield* read("hubs"), /fixture-yard-madison/u);

    const path = "/junkyards/wisconsin/native-madison";

    const catalog = {
      hubs: [{ path, modified: 2000 }],
      makes: [{ path: path + "/make/ford", modified: 2000 }],
      chains: [],
      legacyPypPaths: { "17": path },
    };

    yield* sql`UPDATE inventory.native_yard_directory SET committed_at=2000,taxonomy='[]',catalog=${JSON.stringify(catalog)}::jsonb WHERE singleton`;
    const hubs = yield* read("hubs");
    assert.match(hubs, /native-madison<\/loc>/u);
    assert.match(hubs, /1970-01-01T00:00:02.000Z/u);
    assert.doesNotMatch(hubs, /fixture-yard/u);
    assert.match(yield* read("makes"), /native-madison\/make\/ford/u);
    assert.doesNotMatch(yield* read("chains"), /<loc>/u);

    const moved = HttpServerResponse.toWeb(yield* readLegacyInventory(store, "yard-17"));

    assert.equal(moved.status, 308);
    assert.equal(moved.headers.get("location"), path);
  }).pipe(Effect.provide(PgClient.layer({ url, maxConnections: 1, prepare: false }))),
);
