import { Schema } from "effect";
import { hasUrgiisReadBudget, URGIIS_DOCUMENT_BYTES } from "../../src/urgiis/limits.ts";

// This single-process fixture service is independent of the workerd isolate.
// Reservations in different yards share the source's run-wide counters.
const objects = new Map<string, string>();
const runs = new Map<string, { requests: number; bytes: number }>();

const Keys =
  /^\/urgiis-storage\/(?:lambert|norbs)\/([\da-f-]{36})\/(reservation|receipt|checkpoint|seal)-(\d+)$/;

const Size = Schema.Struct({
  bytes: Schema.Natural.check(Schema.isLessThanOrEqualTo(URGIIS_DOCUMENT_BYTES)),
});

export async function urgiisStorageOrigin(request: Request) {
  const path = new URL(request.url).pathname;
  const [, run, kind, ordinal] = Keys.exec(path) ?? [];

  if (!run || !kind || !ordinal) return new Response(null, { status: 400 });
  const scope = runs.get(run) ?? { requests: 0, bytes: 0 };

  if (kind === "reservation") {
    if (request.method !== "POST") return new Response(null, { status: 405 });

    if (objects.has(path)) return new Response(null, { status: 409 });

    if (!hasUrgiisReadBudget(scope.requests, scope.bytes))
      return new Response(null, { status: 429 });
    scope.requests++;
    scope.bytes += URGIIS_DOCUMENT_BYTES;
    runs.set(run, scope);
    objects.set(path, "reserved");

    return new Response(null, { status: 201 });
  }

  if (request.method === "GET") {
    const saved = objects.get(path);

    return saved === undefined ? new Response(null, { status: 404 }) : new Response(saved);
  }

  if (request.method !== "PUT") return new Response(null, { status: 405 });
  const text = await request.text();
  const existing = objects.get(path);

  if (existing !== undefined) return new Response(null, { status: existing === text ? 204 : 409 });

  if (kind !== "checkpoint") {
    const key = path.slice(0, path.lastIndexOf("/") + 1) + "reservation-" + ordinal;

    if (objects.get(key) !== "reserved") return new Response(null, { status: 409 });
    const actual = kind === "seal" ? 0 : Schema.decodeUnknownSync(Size)(JSON.parse(text)).bytes;
    objects.set(key, "confirmed");
    scope.bytes += actual - URGIIS_DOCUMENT_BYTES;
  }

  objects.set(path, text);

  return new Response(null, { status: 201 });
}
