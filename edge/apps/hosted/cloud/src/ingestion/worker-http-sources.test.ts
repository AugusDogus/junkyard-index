import { describe, expect, it } from "bun:test";
import { activeIngestionSources } from "@junkyard-index/inventory/source";
import { isWorkerHttpSource } from "./worker-http-sources.ts";

describe("worker-http-sources", () => {
  it("routes pure-HTTP high-runtime sources to the Worker and keeps browser/socket/large sources on Container", () => {
    for (const source of [
      "byot",
      "chesterfield",
      "utpap",
      "weberbrothers",
      "spartan",
      "beavers",
      "denton",
      "picknpullsa",
      "route34",
      "cfpickandpay",
      "jandj",
      "ewepullet",
      "luckyselfserve",
      "lomoca",
      "jacksused",
      "acepickapart",
      "paulthin",
      "upullitne",
      "upickitaz",
      "genesismetalrecycling",
      "wangelinsparts",
      "wrenchapart",
      "fenix",
    ] as const) {
      expect(isWorkerHttpSource(source)).toBe(true);
    }

    for (const source of [
      "hollanderstores",
      "row52",
      "pyp",
      "pullapart",
      "pullnsave",
      "autorecycler",
      "urgiis",
      "vanderhaags",
      "upullrparts",
      "upullitdavie",
      "allied",
      "northwest",
      "six03",
      "citymotors",
      "ddauto",
      "aviation",
      "calton",
      "central",
      "jimsimport",
      "scotts",
      "chaz",
      "vinplus",
      "alsauto",
      "joliet",
      "littleton",
      "pickers",
      "pipes",
      "uwrench",
    ] as const) {
      expect(isWorkerHttpSource(source)).toBe(false);
    }

    const workerCount = activeIngestionSources.filter(isWorkerHttpSource).length;
    const containerCount = activeIngestionSources.filter((s) => !isWorkerHttpSource(s)).length;

    expect(workerCount).toBeGreaterThanOrEqual(63);
    expect(containerCount).toBeLessThanOrEqual(31);
  });
});
