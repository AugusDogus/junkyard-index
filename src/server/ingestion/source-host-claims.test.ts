import { describe, expect, test } from "bun:test";
import {
  DURABLE_INGESTION_SOURCES,
  DURABLE_INITIAL_SOURCE_CURSORS,
} from "./durable-source";
import { heavyTruckPartsHostPolicy } from "./heavytruckparts-host-slot";
import { HostClaims } from "./host-claims";
import {
  SHARED_PROVIDER_HOSTS,
  URG_HOST_GROUP,
  VINPLUS_HOST_POLICY,
  sharedProviderHostPolicy,
} from "./shared-provider-host";
import { SourceHostClaims } from "./source-host-claims";
import { URGIIS_TENANTS } from "./urgiis-configuration";
import { URGIIS_ACTIVE_TENANTS } from "./urgiis-tenant";

const urgPlace = {
  group: URG_HOST_GROUP.key,
  capacity: URG_HOST_GROUP.activeLanes,
};

describe("SourceHostClaims.of", () => {
  test("claims the lane and a URG place for a URG source", () => {
    expect(SourceHostClaims.of("pratt")).toEqual({
      lanes: [
        sharedProviderHostPolicy("https://prattsautosalvage.com")?.key ?? "",
      ],
      places: [urgPlace],
    });
  });

  test("puts sources that share a URG server in one lane", () => {
    const awsLane = SourceHostClaims.of("aviation").lanes;
    expect(SourceHostClaims.of("calton").lanes).toEqual(awsLane);
    expect(SourceHostClaims.of("central").lanes).toEqual(awsLane);
    expect(SourceHostClaims.of("jimsimport").lanes).toEqual(awsLane);
    expect(SourceHostClaims.of("scotts").lanes).toEqual(awsLane);
    expect(awsLane).not.toEqual(SourceHostClaims.of("pratt").lanes);
  });

  test("claims every URG IIS tenant lane, with a URG place for each tenant it crawls at once", () => {
    const claims = SourceHostClaims.of("urgiis");
    expect(new Set(claims.lanes)).toEqual(
      new Set(
        URGIIS_TENANTS.map(
          (tenant) => sharedProviderHostPolicy(tenant.origin)?.key ?? "",
        ),
      ),
    );
    expect(claims.lanes).toContain(SourceHostClaims.of("pratt").lanes[0] ?? "");
    expect(claims.places).toEqual([
      { ...urgPlace, count: URGIIS_ACTIVE_TENANTS },
    ]);
  });

  test("puts every VinPlus source in the VinPlus lane", () => {
    for (const source of [
      "vinplus",
      "joliet",
      "littleton",
      "pickers",
      "pipes",
      "uwrench",
    ] as const)
      expect(SourceHostClaims.of(source)).toEqual({
        lanes: [VINPLUS_HOST_POLICY.key],
        places: [],
      });
  });

  test("puts every Heavy Truck Parts source in its lane", () => {
    for (const source of ["heavytruckparts", "cstruck", "dutchers"] as const)
      expect(SourceHostClaims.of(source)).toEqual({
        lanes: [heavyTruckPartsHostPolicy.key],
        places: [],
      });
  });

  test("claims no browser place, since the provider refuses chunks past its limit", () => {
    // A run sleeps for most of its day (block waits, cooldowns, budget
    // deferrals) with no browser open; KernelSessions.capacityDeferral turns
    // the plan's refusal into a deferred chunk instead.
    expect(HostClaims.isNone(SourceHostClaims.of("bigd"))).toBe(true);
    expect(HostClaims.isNone(SourceHostClaims.of("upullrparts"))).toBe(true);
    expect(HostClaims.isNone(SourceHostClaims.of("michigantruck"))).toBe(true);
  });

  test("claims only Northwest's URG lane", () => {
    expect(SourceHostClaims.of("northwest")).toEqual({
      lanes: [
        sharedProviderHostPolicy("https://northwestautoparts.com")?.key ?? "",
      ],
      places: [urgPlace],
    });
  });

  test("claims every shared host lane some source sends turns to", () => {
    const claimed = new Set(
      DURABLE_INGESTION_SOURCES.flatMap(
        (source) => SourceHostClaims.of(source).lanes,
      ),
    );
    for (const host of SHARED_PROVIDER_HOSTS) {
      const policy = sharedProviderHostPolicy("https://" + host);
      expect(policy && claimed.has(policy.key)).toBe(true);
    }
  });

  test("claims nothing for a source without a shared host", () => {
    expect(HostClaims.isNone(SourceHostClaims.of("row52"))).toBe(true);
  });
});

const laneOf = (code: string) =>
  sharedProviderHostPolicy(
    URGIIS_TENANTS.find((tenant) => tenant.code === code)?.origin ?? "",
  )?.key ?? "";
const codes = URGIIS_TENANTS.map((tenant) => tenant.code);
const [first = "", second = "", third = "", fourth = ""] = codes;
const lambert = codes.indexOf("lambert");
const prattLane = SourceHostClaims.of("pratt").lanes[0] ?? "";

describe("SourceHostClaims for URG IIS progress", () => {
  test("admits a run for its active tenants' lanes, with a place for each", () => {
    expect(SourceHostClaims.next("urgiis", [])).toEqual({
      lanes: [first, second, third].map(laneOf),
      places: [{ ...urgPlace, count: 3 }],
    });
    // A tenant that finishes early is replaced by the next one in order.
    expect(SourceHostClaims.next("urgiis", [second]).lanes).toEqual(
      [first, third, fourth].map(laneOf),
    );
    // Lambert shares Pratt's server, so Pratt waits only while IIS reads it.
    expect(
      SourceHostClaims.next("urgiis", codes.slice(0, lambert)).lanes,
    ).toContain(prattLane);
    expect(SourceHostClaims.next("urgiis", []).lanes).not.toContain(prattLane);
  });

  test("takes fewer places as the last tenants finish", () => {
    expect(SourceHostClaims.next("urgiis", codes.slice(0, -2)).places).toEqual([
      { ...urgPlace, count: 2 },
    ]);
    expect(SourceHostClaims.next("urgiis", codes.slice(0, -1)).places).toEqual([
      urgPlace,
    ]);
  });

  test("holds every unfinished tenant for a run another pass started", () => {
    // Its workflow may be on a deployment that crawls on without yielding.
    expect(new Set(SourceHostClaims.held("urgiis", [first]).lanes)).toEqual(
      new Set(codes.slice(1).map(laneOf)),
    );
    expect(SourceHostClaims.held("urgiis", ["lambert"]).lanes).not.toContain(
      prattLane,
    );
  });

  test("claims nothing once every tenant is done", () => {
    expect(HostClaims.isNone(SourceHostClaims.next("urgiis", codes))).toBe(
      true,
    );
    expect(HostClaims.isNone(SourceHostClaims.held("urgiis", codes))).toBe(
      true,
    );
  });

  test("ignores progress for a source with fixed lanes", () => {
    expect(SourceHostClaims.next("pratt", [first])).toEqual(
      SourceHostClaims.of("pratt"),
    );
    expect(SourceHostClaims.held("aviation", [first])).toEqual(
      SourceHostClaims.of("aviation"),
    );
  });
});

describe("SourceHostClaims.handBack", () => {
  test("names the next claims when a new tenant reads a lane the run was not admitted for", () => {
    expect(
      SourceHostClaims.handBack("urgiis", SourceHostClaims.next("urgiis", []), [
        second,
      ]),
    ).toEqual(SourceHostClaims.next("urgiis", [second]));
  });

  test("lets a re-admitted run replay its checkpoint without handing back again", () => {
    // A restarted workflow's first chunk returns the stored checkpoint, past
    // the cursor it asked for; the pass admitted it for that checkpoint.
    expect(
      SourceHostClaims.handBack(
        "urgiis",
        SourceHostClaims.next("urgiis", [first]),
        [first],
      ),
    ).toBeNull();
  });

  test("hands nothing back while the same tenants crawl, as the last ones finish, or for fixed lanes", () => {
    const lastThree = codes.slice(0, -3);
    const admitted = SourceHostClaims.next("urgiis", lastThree);
    for (const done of [
      lastThree,
      codes.slice(0, -2),
      codes.filter((code) => code !== codes.at(-3)),
      codes,
    ])
      expect(SourceHostClaims.handBack("urgiis", admitted, done)).toBeNull();
    expect(
      SourceHostClaims.handBack("pratt", SourceHostClaims.of("pratt"), []),
    ).toBeNull();
  });
});

describe("SourceHostClaims.ofCursor", () => {
  test("reads the tenants a URG IIS cursor reads next", () => {
    const initial = DURABLE_INITIAL_SOURCE_CURSORS.find(
      (cursor) => cursor.source === "urgiis",
    );
    if (!initial) throw new Error("URG IIS has no initial cursor");
    expect(SourceHostClaims.ofCursor(initial)).toEqual(
      SourceHostClaims.next("urgiis", []),
    );
    // A run admitted for later tenants never fetches from the start: its
    // workflow replays the stored checkpoint instead.
    expect(
      HostClaims.covers(
        SourceHostClaims.next("urgiis", codes.slice(0, lambert)),
        SourceHostClaims.ofCursor(initial),
      ),
    ).toBe(false);
  });
});
