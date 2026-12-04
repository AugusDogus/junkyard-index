import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { Schema } from "effect";

const file = new URL(
  "../../../../../src/server/ingestion/sandw-test-fixtures/native.json.gz",
  import.meta.url,
);

export const sandwFixture = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      owner: Schema.String,
      scope: Schema.String,
      opening: Schema.String,
      closing: Schema.String,
    }),
  ),
)(gunzipSync(readFileSync(file)).toString("utf8"));
