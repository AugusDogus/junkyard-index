import { Option, Schema } from "effect";

const single = /^\s*\{\s*"hits"\s*:\s*\[\s*\{\s*"vin"\s*:\s*("(?:[^"\\]|\\.)*")\s*[,}]/u;

const batch =
  /^\s*\{\s*"results"\s*:\s*\[\s*\{\s*"hits"\s*:\s*\[\s*\{\s*"vin"\s*:\s*("(?:[^"\\]|\\.)*")\s*[,}]/u;

const decode = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.NonEmptyString));

// The production projector uses the VIN as objectID. Algolia's truncated logs
// often preserve this first field even when the rest of the first hit is lost.
export function recordedFirstHit(path: string, response: string) {
  const pattern = path === "/1/indexes/*/queries" ? batch : single;

  return Option.getOrNull(decode(pattern.exec(response)?.[1]));
}
