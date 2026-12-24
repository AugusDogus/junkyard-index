import { expect, test } from "bun:test";
import { URGIIS_TENANTS } from "@junkyard-index/crawlers/urgiis-tenant";
import { urgiisReceiptTenant } from "./route.ts";

test("each generic catalog binds one physical yard to its registered owner and browse graph", () => {
  for (const tenant of Object.values(URGIIS_TENANTS)) {
    const match = (path: string, localYards: string[] = [tenant.yard.code]) =>
      urgiisReceiptTenant({
        source: "urgiis",
        method: "GET",
        localYards,
        url: tenant.origin + path,
      });

    for (const path of [
      tenant.ownerPath,
      ...(tenant.arrivalsPath ? [tenant.arrivalsPath] : []),
      tenant.makesPath,
      "/" + tenant.pathStyle + "/FORD/ESCAPE",
    ])
      expect(match(path)).toBe(tenant);
    expect(match(tenant.ownerPath, ["unknown"])).toBeNull();
    expect(match(tenant.ownerPath, [tenant.yard.code, tenant.yard.code])).toBeNull();
    expect(match("/wp-admin/")).toBeNull();
    expect(match("/" + tenant.pathStyle + "/FORD%2Fbad")).toBeNull();
    expect(match(tenant.ownerPath + "?page=2")).toBeNull();
    expect(Boolean(match(tenant.ownerPath + "?cb=0123456789abcdef"))).toBe(Boolean(tenant.cookie));
  }
});
