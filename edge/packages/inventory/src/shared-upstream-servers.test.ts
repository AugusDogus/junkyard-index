import { describe, expect, test } from "bun:test";
import { IngestionSource } from "./source.ts";
import {
  deriveSharedOriginConcurrencyByGroup,
  deriveSharedOriginGroupBySource,
  HEAVYTRUCKPARTS_SHARED_BACKEND,
  SHARED_API_BACKENDS,
  URG_SHARED_SERVERS,
  urgSharedServerByHost,
  VINPLUS_SHARED_BACKEND,
  type UrgSharedServer,
} from "./shared-upstream-servers.ts";

describe("shared-upstream-servers", () => {
  test("every declared source in URG servers and shared API backends is a valid IngestionSource", () => {
    const validSources = new Set<string>(IngestionSource.literals);

    for (const { hosts } of URG_SHARED_SERVERS) {
      for (const entry of hosts) {
        expect(validSources.has(entry.source)).toBe(true);
      }
    }

    for (const backend of SHARED_API_BACKENDS) {
      for (const source of backend.sources) {
        expect(validSources.has(source)).toBe(true);
      }
    }
  });

  test("derives exact canonical scheduler conflict groups while keeping multi-tenant tilghmans host-lane-only", () => {
    const groups = deriveSharedOriginGroupBySource();

    expect(Object.fromEntries(groups)).toEqual({
      vinplus: "vinplus",
      joliet: "vinplus",
      littleton: "vinplus",
      pickers: "vinplus",
      pipes: "vinplus",
      uwrench: "vinplus",
      heavytruckparts: "heavytruckparts",
      cstruck: "heavytruckparts",
      dutchers: "heavytruckparts",
      aviation: "urg:aws",
      calton: "urg:aws",
      central: "urg:aws",
      jimsimport: "urg:aws",
      scotts: "urg:aws",
      pratt: "urg:66.42.115.19",
      urgiis: "urg:66.42.115.19",
    });

    // Single-source URG server (chaz, shared only with non-source Metro) gets no scheduler conflict group.
    expect(groups.get("chaz")).toBeUndefined();

    // Tilghman's still resolves to URG's AWS server for per-host pacing, even though urgiis stays in urg:66.42.115.19.
    const hostToServer = urgSharedServerByHost();
    expect(hostToServer.get("tilghmansautoparts.com")).toBe("aws");
    expect(hostToServer.get("lambertsalvage.com")).toBe("66.42.115.19");
    expect(hostToServer.get("prattsautosalvage.com")).toBe("66.42.115.19");
    expect(hostToServer.get("chazsauto.com")).toBe("149.28.120.41");
    expect(groups.get("urgiis")).toBe("urg:66.42.115.19");
  });

  test("adding or moving a host/source updates host-to-server and scheduler groups in lockstep", () => {
    const moved: readonly UrgSharedServer[] = [
      ...URG_SHARED_SERVERS.filter((entry) => entry.server !== "149.28.120.41"),
      {
        server: "149.28.120.41",
        hosts: [
          { host: "chazsauto.com", source: "chaz", schedulerScope: "source" },
          { host: "dentonauto.com", source: "denton", schedulerScope: "source" },
        ],
      },
    ];

    const hostToServer = urgSharedServerByHost(moved);

    const groups = deriveSharedOriginGroupBySource(moved, [
      VINPLUS_SHARED_BACKEND,
      HEAVYTRUCKPARTS_SHARED_BACKEND,
    ]);

    expect(hostToServer.get("dentonauto.com")).toBe("149.28.120.41");
    expect(groups.get("chaz")).toBe("urg:149.28.120.41");
    expect(groups.get("denton")).toBe("urg:149.28.120.41");
  });

  test("fails fast if a multi-tenant source claims two coarse scheduler groups or a host appears on two servers", () => {
    const conflictingScope: readonly UrgSharedServer[] = [
      {
        server: "aws",
        hosts: [
          { host: "aviationauto.com", source: "aviation", schedulerScope: "source" },
          {
            host: "tilghmansautoparts.com",
            source: "urgiis",
            tenant: "tilghmans",
            schedulerScope: "source",
          },
        ],
      },
      {
        server: "66.42.115.19",
        hosts: [
          {
            host: "lambertsalvage.com",
            source: "urgiis",
            tenant: "lambert",
            schedulerScope: "source",
          },
          { host: "prattsautosalvage.com", source: "pratt", schedulerScope: "source" },
        ],
      },
    ];

    expect(() => deriveSharedOriginGroupBySource(conflictingScope, [])).toThrow(
      'Source "urgiis" maps to multiple shared origin groups ("urg:aws" and "urg:66.42.115.19")',
    );

    const duplicateHost: readonly UrgSharedServer[] = [
      {
        server: "aws",
        hosts: [{ host: "aviationauto.com", source: "aviation", schedulerScope: "source" }],
      },
      {
        server: "other",
        hosts: [{ host: "aviationauto.com", source: "aviation", schedulerScope: "source" }],
      },
    ];

    expect(() => urgSharedServerByHost(duplicateHost)).toThrow(
      'URG host "aviationauto.com" is assigned to multiple shared servers ("aws" and "other")',
    );
  });

  test("derives per-group scheduler concurrency limits with urg:aws at 2 and all other shared groups at 1", () => {
    const limits = deriveSharedOriginConcurrencyByGroup();

    expect(Object.fromEntries(limits)).toEqual({
      vinplus: 1,
      heavytruckparts: 1,
      "urg:aws": 2,
      "urg:66.42.115.19": 1,
    });

    const invalidLimit: readonly UrgSharedServer[] = [
      {
        server: "aws",
        maxConcurrentSources: 0,
        hosts: [
          { host: "aviationauto.com", source: "aviation", schedulerScope: "source" },
          { host: "caltonautoparts.com", source: "calton", schedulerScope: "source" },
        ],
      },
    ];

    expect(() => deriveSharedOriginConcurrencyByGroup(invalidLimit, [])).toThrow(
      'Shared origin group "urg:aws" has invalid maxConcurrentSources (0)',
    );
  });
});
