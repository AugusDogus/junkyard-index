import { expect, test } from "bun:test";
import { Effect } from "effect";
import { HttpServerRequest, HttpServerResponse } from "effect/http";
import { formResponse, type FormPath, type FormReceiver } from "./route.ts";

const sampleId = "550e8400-e29b-41d4-a716-446655440000";

function makeReceiver(overrides: Partial<FormReceiver> = {}): FormReceiver {
  return {
    formEmail: () => Effect.succeed(null),
    receiveContact: () => Effect.void,
    receiveYard: () => Effect.succeed(sampleId),
    receiveProWaitlist: () => Effect.succeed(sampleId),
    receivePartPullRequest: () => Effect.succeed(sampleId),
    receivePullerApplication: () => Effect.succeed(sampleId),
    ...overrides,
  };
}

function send(
  path: FormPath,
  body: string,
  account: FormReceiver,
  origin = "https://preview.workers.dev",
  productionWrites = false,
) {
  return Effect.runPromise(
    formResponse(path, account, productionWrites).pipe(
      Effect.provideService(
        HttpServerRequest.HttpServerRequest,
        HttpServerRequest.fromWeb(
          new Request(origin + path, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              origin,
              "cf-connecting-ip": "203.0.113.10",
            },
            body,
          }),
        ),
      ),
      Effect.map((res) => HttpServerResponse.toWeb(res)),
    ),
  );
}

test("accepts valid Pro waitlist, part pull request, and puller signup payloads", async () => {
  const proRes = await send(
    "/api/pro-waitlist",
    JSON.stringify({
      email: "flipper@example.com",
      role: "parts_flipper",
      targetPrice: "39_mo",
      topFeature: "vin_filters",
      sourcePage: "pro",
    }),
    makeReceiver(),
  );

  expect(proRes.status).toBe(200);
  expect(await proRes.json()).toEqual({ id: sampleId });

  const pullRes = await send(
    "/api/part-pull-request",
    JSON.stringify({
      requesterName: "Rob",
      requesterEmail: "rob@example.com",
      vehicleSummary: "2018 BMW 330i",
      partNeeded: "Driver side adaptive LED headlight",
      destinationZip: "78701",
      budgetRange: "350_750",
      deliveryPreference: "ship_to_me",
    }),
    makeReceiver(),
  );

  expect(pullRes.status).toBe(200);
  expect(await pullRes.json()).toEqual({ id: sampleId });

  const pullerRes = await send(
    "/api/puller-signup",
    JSON.stringify({
      name: "Sam",
      email: "sam@example.com",
      homeZip: "43215",
      metroArea: "Columbus, OH",
      frequentYards: "Pick-n-Pull Columbus",
      canShip: true,
    }),
    makeReceiver(),
  );

  expect(pullerRes.status).toBe(200);
  expect(await pullerRes.json()).toEqual({ id: sampleId });
});

test("enforces validation errors, rate limits, and production write guards", async () => {
  const badZip = await send(
    "/api/part-pull-request",
    JSON.stringify({
      requesterName: "Rob",
      requesterEmail: "rob@example.com",
      vehicleSummary: "2018 BMW 330i",
      partNeeded: "Headlight",
      destinationZip: "abc",
      budgetRange: "150_350",
      deliveryPreference: "ship_to_me",
    }),
    makeReceiver(),
  );

  expect(badZip.status).toBe(400);
  expect(await badZip.json()).toEqual({ error: "ZIP code must be 5 digits" });

  const limited = await send(
    "/api/pro-waitlist",
    JSON.stringify({
      email: "flipper@example.com",
      role: "parts_flipper",
      targetPrice: "29_mo",
      topFeature: "instant_alerts",
      sourcePage: "pro",
    }),
    makeReceiver({ receiveProWaitlist: () => Effect.succeed(null) }),
  );

  expect(limited.status).toBe(429);

  const blockedProd = await send(
    "/api/pro-waitlist",
    JSON.stringify({
      email: "flipper@example.com",
      role: "parts_flipper",
      targetPrice: "29_mo",
      topFeature: "instant_alerts",
      sourcePage: "pro",
    }),
    makeReceiver(),
    "https://junkyardindex.com",
    false,
  );

  expect(blockedProd.status).toBe(503);
});
