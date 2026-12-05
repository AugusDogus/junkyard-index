import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { Effect, Schema } from "effect";
import { AlsautoRejected, readAlsautoCensus } from "./census.ts";
import { ALSAUTO_CATALOG, alsautoPageUrl } from "./yard.ts";

const fixture = new URL(
  "../../../../../src/server/ingestion/alsauto-test-fixtures/evidence.json.gz",
  import.meta.url,
);

const bodies = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Array(Schema.String)))(
  gunzipSync(readFileSync(fixture)).toString("utf8"),
);

const pages = Array.from({ length: 30 }, (_, i) => alsautoPageUrl(i + 1));
const urls = [ALSAUTO_CATALOG, ...pages, ...pages, ALSAUTO_CATALOG];
const startedAt = new Date("2026-11-17T12:00:00Z");

function replay(input: readonly string[], authority: "ajax" | "owner" = "ajax") {
  let i = 0;

  return Effect.runPromise(
    readAlsautoCensus(
      (url) => {
        const body = input[i];

        if (url !== urls[i++] || body === undefined)
          return Effect.fail(new AlsautoRejected({ message: "Unexpected archived request" }));

        return Effect.succeed(body);
      },
      693,
      startedAt,
      authority,
    ),
  );
}

test("reads both complete traversals when the live AJAX directory differs from the cached owner", async () => {
  const evidence = bodies.map((raw, i) =>
    i === 0 || i === bodies.length - 1
      ? raw.replace(/(<option\b[^>]*value=")(ACURA)(")/i, "$1OLD_MAKE$3")
      : raw,
  );

  expect(evidence[0]).not.toEqual(bodies[0]);
  const result = await replay(evidence);
  expect(result.vehicles).toHaveLength(693);
  expect(result.accounting).toEqual({
    recordsProcessed: 703,
    recordsRejected: 10,
    recordsExcluded: 0,
    duplicateVehicles: 0,
  });
  await expect(replay(evidence, "owner")).rejects.toThrow("make directory changed");
});

test("requires a matching closing page and a closing owner", async () => {
  const changed = [...bodies];
  const last = pages.length * 2;
  changed[last] = bodies[1] ?? "";
  await expect(replay(changed)).rejects.toThrow("wrong current page");
  await expect(replay(bodies.slice(0, -1))).rejects.toThrow("Unexpected archived request");
});
