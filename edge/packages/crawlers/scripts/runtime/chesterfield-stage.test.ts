import { expect, test } from "bun:test";
import { Schema } from "effect";
import { chesterfieldOrigin } from "./chesterfield-fixture.ts";
import { chesterfieldStageOrigin } from "./chesterfield-storage.ts";
import { stageToken, firstDigest, runOrdinal, stagedDigest } from "./chesterfield-stage.ts";
import { startChesterfieldWorkload, stepChesterfieldWorkload } from "./chesterfield.ts";

test("a lost Chesterfield start reply and competing step reuse the run's committed ordinal", async () => {
  const run = crypto.randomUUID();

  const lost = (request: Request) =>
    chesterfieldOrigin(request).then((response) => {
      if (new URL(request.url).pathname.endsWith("/commit"))
        throw new Error("Lost committed reply.");

      return response;
    });

  await expect(startChesterfieldWorkload(lost, run)).rejects.toThrow("Lost committed reply");
  const start = await startChesterfieldWorkload(chesterfieldOrigin, run);
  expect(start).toMatchObject({
    readCallbacks: 0,
    storageCallbacks: 1,
    chargedSourceCallsTotal: 2,
    replayed: true,
  });
  const token = start.state;

  if (!token) throw new Error("Missing fixture cursor.");
  const saved = Schema.decodeUnknownSync(stageToken)(JSON.parse(token));
  await expect(
    Promise.resolve().then(() =>
      stepChesterfieldWorkload(chesterfieldOrigin, token, "other-" + run),
    ),
  ).rejects.toThrow("different run");
  await expect(
    stepChesterfieldWorkload(
      chesterfieldOrigin,
      JSON.stringify({ ...saved, prior: firstDigest }),
      run,
    ),
  ).rejects.toThrow("409");

  let markStarted = () => {},
    release = () => {};

  const starting = new Promise<void>((resolve) => {
    markStarted = resolve;
  });

  const held = new Promise<void>((resolve) => {
    release = resolve;
  });

  const paused = async (request: Request) => {
    if (new URL(request.url).pathname.endsWith("/models/1")) {
      markStarted();
      await held;
    }

    return chesterfieldOrigin(request);
  };

  const first = stepChesterfieldWorkload(paused, token, run);
  await starting;
  await expect(stepChesterfieldWorkload(chesterfieldOrigin, token, run)).rejects.toThrow("409");
  release();
  const success = await first;
  const recovered = await stepChesterfieldWorkload(chesterfieldOrigin, token, run);
  expect(success).toMatchObject({
    readCallbacks: 32,
    chargedSourceCalls: 32,
    chargedSourceCallsTotal: 34,
  });
  expect(recovered).toMatchObject({
    state: success.state,
    readCallbacks: 0,
    chargedSourceCalls: 0,
    replayed: true,
  });
});

test("a charged failure is retained and requires reconciliation without dispatching another source read", async () => {
  const run = crypto.randomUUID();
  let dispatches = 0;

  const binding = async (request: Request) => {
    const url = new URL(request.url);

    if (url.pathname.includes("/state/")) return chesterfieldOrigin(request);
    url.pathname =
      "/chesterfield/state/" + run + "/0/native/" + url.pathname.slice("/chesterfield/".length);

    return chesterfieldStageOrigin(new Request(url, { headers: request.headers }), async () => {
      dispatches++;

      return new Response(null, { status: 429 });
    });
  };

  for (let i = 0; i < 2; i++)
    await expect(startChesterfieldWorkload(binding, run)).rejects.toThrow(
      "Reconcile the recorded attempt",
    );
  expect(dispatches).toBe(1);
});

test("a lost native reply is reread from its charged receipt when the same ordinal retries", async () => {
  const run = crypto.randomUUID();

  const lost = async (request: Request) => {
    const response = await chesterfieldOrigin(request);

    if (new URL(request.url).pathname.endsWith("/session")) throw new Error("Lost native reply.");

    return response;
  };

  await expect(startChesterfieldWorkload(lost, run)).rejects.toThrow("Lost native reply");
  const recovered = await startChesterfieldWorkload(chesterfieldOrigin, run);
  expect(recovered).toMatchObject({
    discoveryCalls: 2,
    chargedSourceCalls: 2,
    chargedSourceCallsTotal: 2,
    replayed: false,
  });
});

test("terminal admission requires every claimed vehicle to exist in this run's immutable staged rows", async () => {
  const token = { run: crypto.randomUUID(), ordinal: 0, prior: firstDigest };
  const rows = [{ vin: "SYNTHETIC1" }];
  const digest = stagedDigest(firstDigest, rows);

  const metrics = {
    discoveryCalls: 0,
    pageCalls: 0,
    photoCalls: 0,
    pageBytes: 0,
    photoBytes: 0,
    largestPage: 0,
    largestPhoto: 0,
    readCallbacks: 0,
  };

  const first = await runOrdinal(chesterfieldOrigin, token, async () => ({
    ...metrics,
    rows,
    state: "fixture",
    staged: 1,
    accepted: 1,
    publicationDigest: digest,
  }));

  const next = Schema.decodeUnknownSync(stageToken)(JSON.parse(first.state ?? ""));
  await expect(
    runOrdinal(chesterfieldOrigin, next, async () => ({
      ...metrics,
      rows: [],
      state: null,
      staged: 0,
      accepted: 2,
      publicationDigest: stagedDigest(digest, [{ vin: "LOST" }]),
    })),
  ).rejects.toThrow("commit returned 409");

  const retry = await runOrdinal(chesterfieldOrigin, token, async () => {
    throw new Error("Committed stage reread a source.");
  });

  expect(retry.state).toBe(first.state);
});
