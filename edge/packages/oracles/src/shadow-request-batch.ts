import { Option, Schema } from "effect";
import { createScanner } from "jsonc-parser";

const wire = Schema.Record(Schema.String, Schema.Json);

export type ArchivedRequest = typeof wire.Type;

const decode = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ requests: Schema.Array(wire) })),
);

const locationOptions = ["aroundLatLngViaIP", "getRankingInfo"] as const;

function hasLocationOptions(request: ArchivedRequest) {
  const params = Schema.is(Schema.String)(request.params)
    ? new URLSearchParams(request.params)
    : null;

  return locationOptions.some((key) => Object.hasOwn(request, key) || params?.has(key));
}

// JSON decoding uses the last value for repeated names. Normalizing a disabled
// option is safe only when its enclosing request and batch have one meaning.
function hasUniqueProperties(body: string) {
  const scanner = createScanner(body, true);
  const objects: Set<string>[] = [];
  let name = "";

  while (scanner.getPosition() < body.length) {
    scanner.scan();
    const token = body[scanner.getTokenOffset()];

    if (token === "{") objects.push(new Set());

    if (token === "}") objects.pop();

    if (token === '"') name = scanner.getTokenValue();

    if (token === ":") {
      const current = objects.at(-1);

      if (!current || current.has(name)) return false;
      current.add(name);
    }
  }

  return true;
}

export function archivedRequests(body: string) {
  return Option.filter(
    decode(body),
    (batch) => !batch.requests.some(hasLocationOptions) || hasUniqueProperties(body),
  );
}
