import { describe, expect, test } from "bun:test";
import { decodeEdgeGeoEnvelope, extractEdgeGeo } from "./edge-geo.ts";

describe("extractEdgeGeo", () => {
  test("extracts valid country and region codes from Cloudflare request metadata", () => {
    expect(
      extractEdgeGeo(decodeEdgeGeoEnvelope({ cf: { country: "US", regionCode: "TX" } })),
    ).toEqual({
      country: "US",
      region: "TX",
    });
  });

  test("returns empty object when metadata is absent or malformed", () => {
    expect(extractEdgeGeo(decodeEdgeGeoEnvelope(null))).toEqual({});
    expect(
      extractEdgeGeo(decodeEdgeGeoEnvelope({ cf: { country: "invalid", regionCode: "tx-long" } })),
    ).toEqual({});
  });
});
