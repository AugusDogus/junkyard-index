import { createHash } from "node:crypto";
import { expect, test } from "bun:test";
import { Effect, Stream } from "effect";
import { HttpServerRequest } from "effect/http";
import { sha256 } from "./body.ts";
import { receiveLargeCard } from "./hollander-large.ts";

const MiB = 1024 * 1024;
const block = new Uint8Array(MiB).fill(51);
const hash = createHash("sha256");

for (let i = 0; i < 17; i++) hash.update(block);

const sha = hash.digest("hex");
const target = "https://strickerauto.hollanderstores.com/VehicleDealerSearch";
const id = crypto.randomUUID();
const now = Date.now();

const headers = {
  "content-type": "text/html",
  "content-length": String(17 * MiB),
  "x-native-method": "POST",
  "x-native-target": target,
  "x-native-target-sha256": sha256(target),
  "x-native-day": new Date(now).toISOString().slice(0, 10),
  "x-native-run": crypto.randomUUID(),
  "x-native-logical-sha256": sha256(
    JSON.stringify(["hollanderstores", "opening", "strickerauto", 1]),
  ),
  "x-native-request-sha256": sha256("hdnChangeDisplay=card"),
  "x-native-yards": "strickerauto",
  "x-native-status": "200",
  "x-native-sha256": sha,
  "x-native-sent-at": String(now),
  "x-native-received-at": String(now + 1),
  "x-native-finished-at": String(now + 2),
};

test("commits one complete streamed Basic card with the winning metadata and rechecks retry bytes", async () => {
  type Archive = Parameters<typeof receiveLargeCard<Error>>[2];

  type Proof = NonNullable<Effect.Success<ReturnType<Archive["head"]>>>;

  const objects = new Map<string, Proof>();

  const archive: Archive = {
    head: (key) => Effect.succeed(objects.get(key) ?? null),
    create: (key, body, size, sha, receipt) =>
      Effect.gen(function* () {
        if (objects.has(key)) return false;
        const digest = createHash("sha256");
        let bytes = 0;
        yield* Stream.runForEach(body, (part) =>
          Effect.sync(() => {
            expect(part.byteLength).toBeLessThanOrEqual(MiB);
            digest.update(part);
            bytes += part.length;
          }),
        );
        const result = digest.digest();
        expect(result.toString("hex")).toBe(sha);
        expect(bytes).toBe(size);
        objects.set(key, {
          key,
          size,
          checksums: { sha256: Uint8Array.from(result).buffer },
          customMetadata: { receipt },
        });

        return true;
      }),
  };

  const send = (blocks: number, extra: Record<string, string> = {}, data = block) => {
    let i = 0;

    const response = new Request("https://fixture.invalid", {
      method: "POST",
      headers: { ...headers, ...extra },
      body: new ReadableStream<Uint8Array>({
        pull(controller) {
          if (i++ < blocks) controller.enqueue(data);
          else controller.close();
        },
      }),
    });

    return Effect.runPromise(receiveLargeCard(HttpServerRequest.fromWeb(response), id, archive));
  };

  expect((await send(0, { "content-length": String(51 * MiB) })).status).toBe(413);
  expect((await send(0, { "x-native-yards": "flap" })).status).toBe(415);
  expect((await send(0, { "x-native-request-sha256": sha256("other") })).status).toBe(415);
  expect((await send(16)).status).toBe(503);
  expect((await send(18)).status).toBe(503);
  expect((await send(17, {}, new Uint8Array(MiB))).status).toBe(503);
  expect(objects.size).toBe(0);
  const accepted = await send(17);
  expect(accepted.status).toBe(204);
  expect(accepted.headers.etag).toBe('"' + sha + '"');
  expect((await send(17)).status).toBe(204);
  expect((await send(16)).status).toBe(400);
  expect((await send(17, {}, new Uint8Array(MiB))).status).toBe(400);
  expect((await send(0, { "x-native-run": crypto.randomUUID() })).status).toBe(409);
  expect(
    (
      await send(0, {
        "x-native-logical-sha256": sha256(
          JSON.stringify(["hollanderstores", "closing", "strickerauto", 1]),
        ),
      })
    ).status,
  ).toBe(409);
  expect(objects.size).toBe(1);
});
