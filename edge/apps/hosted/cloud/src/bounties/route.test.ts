import { WHOLE_VEHICLE_PART_ERROR } from "@junkyard-index/hosted-cloud-web/bounties";
import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { HttpServerRequest, HttpServerResponse } from "effect/http";
import {
  bountyApiResponse,
  bountyConnectOnboardResponse,
  bountyHandoffResponse,
  parseBountiesPreloadFilter,
  type BountyAccount,
} from "./route.ts";

describe("parseBountiesPreloadFilter", () => {
  test("ignores state prefill when opening the puller profile dialog", () => {
    const filter = parseBountiesPreloadFilter(
      new URLSearchParams({
        action: "become-puller",
        yard: "PICK-n-PULL Portland South",
        city: "Portland",
        state: "OR",
      }),
    );

    expect(filter).toEqual({
      status: "open",
      state: undefined,
      make: undefined,
      q: undefined,
      mine: false,
    });
  });

  test("ignores make prefill when opening the post-bounty dialog", () => {
    const viaAction = parseBountiesPreloadFilter(
      new URLSearchParams({
        action: "post",
        year: "2018",
        make: "Ford",
        model: "F-150",
        yard: "Pick-n-Pull San Antonio",
      }),
    );

    const viaNew = parseBountiesPreloadFilter(
      new URLSearchParams({
        new: "1",
        make: "Honda",
      }),
    );

    expect(viaAction.make).toBeUndefined();
    expect(viaNew.make).toBeUndefined();
  });

  test("preserves direct board filter query parameters when not in a prefill action", () => {
    const filter = parseBountiesPreloadFilter(
      new URLSearchParams({
        status: "all",
        state: "TX",
        make: "Ford",
        q: "headlight",
        mine: "1",
      }),
    );

    expect(filter).toEqual({
      status: "all",
      state: "TX",
      make: "Ford",
      q: "headlight",
      mine: true,
    });
  });

  test("carries the linked bounty, and ignores one that is not an id", () => {
    const id = "550e8400-e29b-41d4-a716-446655440000";
    const filter = (bounty: string) => parseBountiesPreloadFilter(new URLSearchParams({ bounty }));

    expect(filter(id)).toMatchObject({ status: "open", bounty: id });
    expect(filter("nope").bounty).toBeUndefined();
  });
});

describe("bountyApiResponse part-name guard", () => {
  const stubAccount = (written: unknown[]): BountyAccount => ({
    readBountyBoard: () => Effect.die("unused"),
    writeBountyBoard: (_cookie, command) => {
      written.push(command);

      return Effect.succeed({ ok: true, id: "b-new", status: "open", refund: "none" });
    },
    canUploadBountyProof: () => Effect.die("unused"),
    readBountyHandoff: () => Effect.die("unused"),
    startPullerConnectOnboarding: () => Effect.die("unused"),
    syncPullerConnectStatus: () => Effect.die("unused"),
    startBountyEscrowCheckout: () => Effect.die("unused"),
    releaseBountyPayout: () => Effect.die("unused"),
    bountyStripeWebhook: () => Effect.die("unused"),
  });

  const postPart = async (partName: string, written: unknown[]) => {
    const request = HttpServerRequest.fromWeb(
      new Request("https://junkyardindex.com/api/bounties", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: "https://junkyardindex.com",
        },
        body: JSON.stringify({
          action: "create_bounty",
          partName,
          yearMin: 2006,
          yearMax: 2006,
          make: "Chevrolet",
          model: "Silverado",
          destinationZip: "78701",
          deliveryPreference: "ship_to_me",
          bountyCents: 15_000,
          shippingCents: 3_500,
        }),
      }),
    );

    const response = await Effect.runPromise(
      bountyApiResponse(stubAccount(written), true).pipe(
        Effect.provideService(HttpServerRequest.HttpServerRequest, request),
      ),
    );

    const web = HttpServerResponse.toWeb(response);

    return { status: web.status, body: await web.json() };
  };

  test("rejects whole-vehicle requests at the API boundary with actionable guidance", async () => {
    const written: unknown[] = [];
    const rejected = await postPart("Truck donor", written);
    expect(rejected.status).toBe(400);
    expect(rejected.body).toEqual({ error: WHOLE_VEHICLE_PART_ERROR });
    expect(written).toHaveLength(0);

    const accepted = await postPart("complete 5.3L engine", written);
    expect(accepted.status).toBe(200);
    expect(written).toHaveLength(1);
  });

  test("returns HTTP 200 unavailable JSON instead of 503 when Stripe Connect onboarding is not ready", async () => {
    const account: BountyAccount = {
      ...stubAccount([]),
      startPullerConnectOnboarding: () =>
        Effect.succeed({
          ok: true as const,
          unavailable: true as const,
          message:
            "Stripe bank payouts are being finalized on our side. Your puller profile is saved, and payouts will open as soon as Stripe finishes platform verification.",
        }),
    };

    const request = HttpServerRequest.fromWeb(
      new Request("https://junkyardindex.com/api/bounties/connect/onboard", {
        method: "POST",
        headers: { origin: "https://junkyardindex.com" },
      }),
    );

    const response = await Effect.runPromise(
      bountyConnectOnboardResponse(account, true).pipe(
        Effect.provideService(HttpServerRequest.HttpServerRequest, request),
      ),
    );

    const web = HttpServerResponse.toWeb(response);
    expect(web.status).toBe(200);
    expect(await web.json()).toEqual({
      unavailable: true,
      message:
        "Stripe bank payouts are being finalized on our side. Your puller profile is saved, and payouts will open as soon as Stripe finishes platform verification.",
    });
  });
});

describe("bountyHandoffResponse", () => {
  const id = "550e8400-e29b-41d4-a716-446655440000";

  const ask = async (query: string, method = "GET") => {
    const asked: string[] = [];

    const account = {
      readBountyHandoff: (_cookie: string, bountyId: string) => {
        asked.push(bountyId);

        return Effect.succeed({ ok: false, status: 404, message: "Bounty not found." } as const);
      },
    };

    const response = HttpServerResponse.toWeb(
      await Effect.runPromise(
        bountyHandoffResponse(account).pipe(
          Effect.provideService(
            HttpServerRequest.HttpServerRequest,
            HttpServerRequest.fromWeb(
              new Request(`https://junkyardindex.com/api/bounties/handoff${query}`, { method }),
            ),
          ),
        ),
      ),
    );

    return { asked, status: response.status, cache: response.headers.get("cache-control") };
  };

  test("passes a refusal on and is never cached", async () => {
    expect(await ask(`?bounty=${id}`)).toEqual({
      asked: [id],
      status: 404,
      cache: "private, no-store",
    });
  });

  test("refuses a malformed id and any method but GET before asking for details", async () => {
    expect(await ask("?bounty=nope")).toMatchObject({ asked: [], status: 400 });
    expect(await ask(`?bounty=${id}`, "POST")).toMatchObject({ asked: [], status: 405 });
  });
});

describe("bountyApiResponse contact details", () => {
  const post = async (command: Record<string, string | number>) => {
    let written = 0;

    const account = {
      readBountyBoard: () => Effect.die("unused"),
      writeBountyBoard: () => {
        written += 1;

        return Effect.succeed({ ok: true, id: "b", status: "open", refund: "none" } as const);
      },
    };

    const response = HttpServerResponse.toWeb(
      await Effect.runPromise(
        bountyApiResponse(account, true).pipe(
          Effect.provideService(
            HttpServerRequest.HttpServerRequest,
            HttpServerRequest.fromWeb(
              new Request("https://junkyardindex.com/api/bounties", {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify(command),
              }),
            ),
          ),
        ),
      ),
    );

    return { written, status: response.status, body: JSON.stringify(await response.json()) };
  };

  const REQUEST = {
    action: "create_bounty",
    partName: "Headlight",
    yearMin: 2006,
    yearMax: 2006,
    make: "Ford",
    model: "F-150",
    destinationZip: "78701",
    deliveryPreference: "either",
    bountyCents: 15_000,
    shippingCents: 0,
  };

  const OFFER = {
    action: "submit_offer",
    bountyId: "550e8400-e29b-41d4-a716-446655440000",
    offerCents: 15_000,
    shippingCents: 0,
    yardName: "Wrench-A-Part Austin",
    etaDays: 2,
  };

  test("every public field refuses them, names the field, and does not repeat them", async () => {
    const fields = [
      [REQUEST, "partName", "part name"],
      [REQUEST, "partNumber", "part number"],
      [REQUEST, "make", "make"],
      [REQUEST, "model", "model"],
      [REQUEST, "trim", "trim"],
      [REQUEST, "color", "color"],
      [REQUEST, "preferredYard", "preferred yard"],
      [REQUEST, "notes", "notes"],
      [OFFER, "yardName", "yard name"],
      [OFFER, "message", "note to the buyer"],
    ] as const;

    for (const [command, field, label] of fields) {
      const refused = await post({ ...command, [field]: "rob@example.com" });
      expect(refused).toMatchObject({ written: 0, status: 400 });
      expect(refused.body).toContain(`out of the ${label}.`);
      expect(refused.body).not.toContain("rob@example.com");
    }
  });

  test("lets the same requests through with ordinary numbers", async () => {
    const notes = "2 @ $40, fits 325 330 2006, OEM 63117419633";
    expect(await post({ ...REQUEST, notes, partNumber: "512-555-0134" })).toMatchObject({
      written: 1,
      status: 200,
    });
    expect(await post({ ...OFFER, message: notes })).toMatchObject({ written: 1, status: 200 });
  });
});
