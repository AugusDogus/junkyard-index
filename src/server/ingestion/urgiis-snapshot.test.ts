import { describe, expect, test } from "bun:test";
import { URGIIS_TENANTS } from "./urgiis-configuration";
import type { UrgiisControl, UrgiisRecord } from "./urgiis-schema";
import { urgiisSnapshot, type UrgiisModelPage } from "./urgiis-snapshot";

// Cards copied from the accepted December 3, 2026 production census.
const tenant = (code: string) => {
  const found = URGIIS_TENANTS.find((t) => t.code === code);
  if (!found) throw new Error(`Missing qualified URG tenant ${code}`);
  return found;
};
const card = (
  origin: string,
  path: string,
  year: string,
  title: string,
  inquiry: string,
  vin: string,
  stock: string,
  image: string,
  date: string | null = null,
): UrgiisRecord => ({
  years: [year],
  titles: [title],
  vins: [vin],
  inquiries: [`${year} ${inquiry} - VIN ${vin}`],
  destinations: [`${origin}${path}${stock}/${year}`],
  stock,
  image: `https://da8h1v3w8q6n5.cloudfront.net/${image}/images/${stock}/${stock}_${image === "ma09" ? 1 : 0}.jpg`,
  date,
});
const page = (
  make: UrgiisControl,
  model: UrgiisControl,
  records: UrgiisRecord[],
): UrgiisModelPage => ({ make, model, records, hash: "" });

const lambert = "https://www.lambertsalvage.com";
const linders = "https://lindersparts.com";
const chuckran = "https://chuckransautoparts.com";
const aliases = [
  {
    name: "NISSAN.DATSUN arrival for a NISSAN model card (Lambert 2623192)",
    tenant: "lambert",
    page: page(
      { path: "/parts/NISSAN", label: "NISSAN", count: 847 },
      { path: "/parts/NISSAN/JUKE/", label: "JUKE", count: 17 },
      [
        card(
          lambert,
          "/parts/NISSAN/JUKE/",
          "2015",
          "NISSAN JUKE",
          "NISSAN JUKE",
          "JN8AF5MRXFT510473",
          "2623192",
          "ms06",
        ),
      ],
    ),
    arrival: card(
      lambert,
      "/parts/NISSAN.DATSUN/JUKE/",
      "2015",
      "NISSAN/DATSUN JUKE",
      "NISSAN/DATSUN JUKE",
      "JN8AF5MRXFT510473",
      "2623192",
      "ms06",
      "2026-11-25",
    ),
    availableDate: "2026-11-25",
  },
  {
    name: "RAM arrival for a DODGE model card (Linder's T32650)",
    tenant: "linders",
    page: page(
      { path: "/parts/DODGE", label: "DODGE", count: 122 },
      {
        path: "/parts/DODGE/DODGE_1500_PICKUP/",
        label: "DODGE 1500 PICKUP",
        count: 56,
      },
      [
        card(
          linders,
          "/parts/DODGE/DODGE_1500_PICKUP/",
          "2014",
          "DODGE 1500 PICKUP",
          "DODGE DODGE 1500 PICKUP",
          "1C6RR7FT5ES374968",
          "T32650",
          "ma09",
        ),
      ],
    ),
    arrival: {
      ...card(
        linders,
        "/parts/RAM/DODGE_1500_PICKUP/",
        "2014",
        "RAM DODGE 1500 PICKUP",
        "RAM DODGE 1500 PICKUP",
        "1C6RR7FT5ES374968",
        "T32650",
        "ma09",
      ),
      purchaseDate: "2026-11-25",
    },
    availableDate: null,
  },
  {
    name: "MINI arrival for a BMW model card (Linder's T32665)",
    tenant: "linders",
    page: page(
      { path: "/parts/BMW", label: "BMW", count: 197 },
      { path: "/parts/BMW/COUNTRYMAN/", label: "COUNTRYMAN", count: 7 },
      [
        card(
          linders,
          "/parts/BMW/COUNTRYMAN/",
          "2013",
          "BMW COUNTRYMAN",
          "BMW COUNTRYMAN",
          "WMWZC5C5XDWP34082",
          "T32665",
          "ma09",
        ),
      ],
    ),
    arrival: {
      ...card(
        linders,
        "/parts/MINI/COUNTRYMAN/",
        "2013",
        "MINI COUNTRYMAN",
        "MINI COUNTRYMAN",
        "WMWZC5C5XDWP34082",
        "T32665",
        "ma09",
      ),
      purchaseDate: "2026-11-30",
    },
    availableDate: null,
  },
  {
    name: "MERCEDES~BENZ arrival for a MERCEDES model card (Chuckran A84976)",
    tenant: "chuckran",
    page: page(
      { path: "/parts/MERCEDES", label: "MERCEDES", count: 154 },
      {
        path: "/parts/MERCEDES/MERCEDES_GLC~CLASS/",
        label: "MERCEDES GLC-CLASS",
        count: 13,
      },
      [
        card(
          chuckran,
          "/parts/MERCEDES/MERCEDES_GLC~CLASS/",
          "2024",
          "MERCEDES GLC-CLASS",
          "MERCEDES MERCEDES GLC-CLASS",
          "W1NKM4HB7RF222127",
          "A84976",
          "ma23",
        ),
      ],
    ),
    arrival: card(
      chuckran,
      "/parts/MERCEDES~BENZ/MERCEDES_GLC~CLASS/",
      "2024",
      "MERCEDES-BENZ MERCEDES GLC-CLASS",
      "MERCEDES-BENZ MERCEDES GLC-CLASS",
      "W1NKM4HB7RF222127",
      "A84976",
      "ma23",
    ),
    availableDate: null,
  },
];

describe("URG IIS arrivals listed under another make spelling", () => {
  for (const alias of aliases)
    test(`admits a ${alias.name} as the model card's car`, () => {
      const qualified = tenant(alias.tenant);
      const [modelOnly] = urgiisSnapshot([alias.page], qualified).vehicles;
      if (!modelOnly) throw new Error("The model card alone must be admitted");
      const snapshot = urgiisSnapshot([alias.page], qualified, new Map(), [
        alias.arrival,
      ]);
      expect(snapshot.vehicles).toEqual([
        { ...modelOnly, availableDate: alias.availableDate },
      ]);
      expect(snapshot.modeledVehicles).toBe(1);
      expect(snapshot.observedVins).toEqual([]);
      expect(snapshot.accounting).toEqual({
        recordsProcessed: 2,
        recordsExcluded: 0,
        recordsRejected: 0,
        duplicateVehicles: 1,
      });
    });

  test("keeps rejecting an alias arrival that names another model (Higgins 26884)", () => {
    const higgins = "https://higginsauto.com";
    const snapshot = urgiisSnapshot(
      [
        page(
          { path: "/parts/NISSAN", label: "NISSAN", count: 156 },
          { path: "/parts/NISSAN/NV_2500/", label: "NV 2500", count: 3 },
          [
            card(
              higgins,
              "/parts/NISSAN/NV_2500/",
              "2017",
              "NISSAN NV 2500",
              "NISSAN NV 2500",
              "1N6AF0KY3HN810207",
              "26884",
              "ca22",
            ),
          ],
        ),
      ],
      tenant("higgins"),
      new Map(),
      [
        card(
          higgins,
          "/parts/NISSAN.DATSUN/NV_3500/",
          "2017",
          "NISSAN/DATSUN NV 3500",
          "NISSAN/DATSUN NV 3500",
          "1N6AF0KY3HN810207",
          "26884",
          "ca22",
          "2026-11-16",
        ),
      ],
    );
    expect(snapshot.vehicles).toEqual([]);
    expect(snapshot.accounting.recordsRejected).toBe(2);
    expect(snapshot.observedVins).toEqual(["1N6AF0KY3HN810207"]);
  });

  test("keeps rejecting an alias arrival whose year disagrees", () => {
    const [alias] = aliases;
    if (!alias) throw new Error("Missing alias fixture");
    const snapshot = urgiisSnapshot(
      [alias.page],
      tenant(alias.tenant),
      new Map(),
      [
        card(
          lambert,
          "/parts/NISSAN.DATSUN/JUKE/",
          "2016",
          "NISSAN/DATSUN JUKE",
          "NISSAN/DATSUN JUKE",
          "JN8AF5MRXFT510473",
          "2623192",
          "ms06",
          "2026-11-25",
        ),
      ],
    );
    expect(snapshot.vehicles).toEqual([]);
    expect(snapshot.accounting.recordsRejected).toBe(2);
  });

  test("keeps rejecting an alias arrival whose link another arrival claims for another VIN", () => {
    const [alias] = aliases;
    if (!alias) throw new Error("Missing alias fixture");
    const snapshot = urgiisSnapshot(
      [alias.page],
      tenant(alias.tenant),
      new Map(),
      [
        alias.arrival,
        card(
          lambert,
          "/parts/NISSAN.DATSUN/JUKE/",
          "2015",
          "NISSAN/DATSUN JUKE",
          "NISSAN/DATSUN JUKE",
          "JN8AF5MR1FT510474",
          "2623192",
          "ms06",
          "2026-11-25",
        ),
      ],
    );
    expect(snapshot.vehicles).toEqual([]);
    expect(snapshot.accounting.recordsRejected).toBe(3);
  });

  test("keeps rejecting an alias arrival for a car listed on two model pages", () => {
    const [alias] = aliases;
    if (!alias) throw new Error("Missing alias fixture");
    const snapshot = urgiisSnapshot(
      [
        alias.page,
        page(
          { path: "/parts/NISSAN", label: "NISSAN", count: 847 },
          { path: "/parts/NISSAN/ROGUE/", label: "ROGUE", count: 40 },
          [
            card(
              lambert,
              "/parts/NISSAN/ROGUE/",
              "2015",
              "NISSAN ROGUE",
              "NISSAN ROGUE",
              "JN8AF5MRXFT510473",
              "2623192",
              "ms06",
            ),
          ],
        ),
      ],
      tenant(alias.tenant),
      new Map(),
      [alias.arrival],
    );
    expect(snapshot.vehicles).toEqual([]);
    expect(snapshot.accounting.recordsRejected).toBe(3);
  });

  test("keeps rejecting a same-make car on two model pages (Stroud KQ0393)", () => {
    const stroud = "https://www.rstroud.com";
    const chevrolet = {
      path: "/used-parts/CHEVROLET/",
      label: "CHEVROLET",
      count: 302,
    };
    const express = (path: string, title: string) =>
      card(
        stroud,
        path,
        "2022",
        title,
        title,
        "1GCWGAFP4N1169021",
        "KQ0393",
        "nc62",
      );
    const snapshot = urgiisSnapshot(
      [
        page(
          chevrolet,
          {
            path: "/used-parts/CHEVROLET/EXPRESS_2500_VAN/",
            label: "EXPRESS 2500 VAN",
            count: 16,
          },
          [
            express(
              "/used-parts/CHEVROLET/EXPRESS_2500_VAN/",
              "CHEVROLET EXPRESS 2500 VAN",
            ),
          ],
        ),
        page(
          chevrolet,
          {
            path: "/used-parts/CHEVROLET/SILVERADO_2500_PICKUP/",
            label: "SILVERADO 2500 PICKUP",
            count: 23,
          },
          [
            express(
              "/used-parts/CHEVROLET/SILVERADO_2500_PICKUP/",
              "CHEVROLET SILVERADO 2500 PICKUP",
            ),
          ],
        ),
      ],
      tenant("stroud"),
      new Map(),
      [
        {
          ...express(
            "/used-parts/CHEVROLET/EXPRESS_2500_VAN/",
            "CHEVROLET EXPRESS 2500 VAN",
          ),
          date: "2026-11-05",
        },
      ],
    );
    expect(snapshot.vehicles).toEqual([]);
    expect(snapshot.accounting.recordsRejected).toBe(3);
  });
});
