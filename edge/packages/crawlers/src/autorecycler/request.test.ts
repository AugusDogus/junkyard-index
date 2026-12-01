import { expect, test } from "bun:test";
import { createDecipheriv, pbkdf2Sync } from "node:crypto";
import { Schema } from "effect";
import { nativeAutoRecyclerRequest, discoverArioPublicKey } from "./request.ts";
import { ARIO_CUSTOMER_YARDS, arioLocationCode } from "./yards.ts";

test("one native POST accounts for every physical yard in its payload", () => {
  const input = { kind: "ranks", phase: "closing", offset: 0, yards: ARIO_CUSTOMER_YARDS } as const;
  const post = nativeAutoRecyclerRequest(input, "sb_publishable_fixture", 1);
  expect(post.scope.kind).toBe("ario-ranks");

  if (post.scope.kind !== "ario-ranks") throw new Error("Expected an Ario group scope");
  expect(post.scope.yards).toEqual(ARIO_CUSTOMER_YARDS.map(arioLocationCode));
  expect(post.init.body).toBe(
    JSON.stringify({
      yard_list: ARIO_CUSTOMER_YARDS.map((yard) => yard.slug),
      per_yard_limit: 100,
      item_rank_offset: 0,
      start_year: null,
      end_year: null,
      input_make: null,
      input_model: null,
    }),
  );
  expect(post.scope.quota.maximum).toBe(48);
  expect(post.scope.quota.intervalMs).toBe(3601000);
});

test("includes both public bootstrap requests in the same Ario quota", async () => {
  const urls: string[] = [];
  expect(
    await discoverArioPublicKey(async (request) => {
      expect(request.scope.kind).toBe("ario-bootstrap");
      urls.push(request.url);

      return urls.length === 1
        ? '<script src="/assets/index-public.js">'
        : 'const key="sb_publishable_fixture"';
    }),
  ).toBe("sb_publishable_fixture");
  expect(urls).toEqual([
    "https://ario.autorecycler.io/",
    "https://ario.autorecycler.io/assets/index-public.js",
  ]);
});

test("uses the native visibility, bounded freshness and strict legacy ID query", () => {
  const time = 1800000000000;

  const request = nativeAutoRecyclerRequest(
    { kind: "freshness", before: "123x45", asOf: time },
    null,
    time,
  );

  const body = Schema.decodeUnknownSync(
    Schema.fromJsonString(Schema.Struct({ z: Schema.String, x: Schema.String, y: Schema.String })),
  )(request.init.body);

  function decrypt(key: string, iv: string, raw: string) {
    const decipher = createDecipheriv(
      "aes-256-cbc",
      pbkdf2Sync(key, "autoscrapzen", 7, 32, "md5"),
      pbkdf2Sync(iv, "autoscrapzen", 7, 16, "md5"),
    );

    return Buffer.concat([
      decipher.update(Buffer.from(raw, "base64")),
      decipher.final(),
    ]).toString();
  }

  const stamp = decrypt("autoscrapzen", "po9", body.y);
  expect(stamp).toBe(String(time) + "_1");

  const data = JSON.parse(
    decrypt("autoscrapzen" + time, decrypt("autoscrapzen", "fl1", body.x), body.z),
  );

  expect(data.searches[0]).toMatchObject({
    type: "custom.inventorysearch",
    from: 0,
    n: 400,
    sorts_list: [{ sort_field: "_id", descending: true }],
    constraints: [
      { key: "deleted_boolean", value: true, constraint_type: "not equal" },
      { key: "visible_boolean", value: true, constraint_type: "equals" },
      { key: "_id", value: "123x45", constraint_type: "less than" },
      { key: "added_date_date", value: time - 60 * 86400000 - 1, constraint_type: "greater than" },
      { key: "added_date_date", value: time + 1, constraint_type: "less than" },
    ],
  });
});
