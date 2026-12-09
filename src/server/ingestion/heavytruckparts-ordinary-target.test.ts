import { expect, test } from "bun:test";
import { CSTRUCK_STORE, CSTRUCK_STORE_REF } from "./cstruck-yard-metadata";
import {
  DUTCHERS_SCOPE,
  DUTCHERS_STORE,
  DUTCHERS_STORE_REF,
} from "./dutchers-yard-metadata";
import {
  HTP_ORIGIN,
  HTP_SUPPLIERS,
  htpListingUrl,
  htpSliceUrl,
} from "./heavytruckparts-yard-metadata";
import { ordinaryProviderTargetAllowed } from "./ordinary-provider-target";

const range = (start: number, end: number) => ({ start, end, make: null });

test("truck archive targets bind native query controls to the selected supplier", () => {
  const accepted = [
    ["cstruck", CSTRUCK_STORE],
    ["cstruck", htpSliceUrl(CSTRUCK_STORE_REF, range(1000, 2001), 1)],
    ["cstruck", htpListingUrl(CSTRUCK_STORE_REF, 2)],
    ["dutchers", DUTCHERS_SCOPE],
    ["dutchers", DUTCHERS_STORE],
    ["dutchers", htpListingUrl(DUTCHERS_STORE_REF, 2)],
    ["dutchers", htpSliceUrl(DUTCHERS_STORE_REF, range(2028, 9999), 2)],
    ...HTP_SUPPLIERS.flatMap((supplier) => [
      ["heavytruckparts", htpListingUrl(supplier, 2)],
      [
        "heavytruckparts",
        htpSliceUrl(
          supplier,
          { start: 2016, end: 2016, make: "Western-Star-Tr" },
          1,
        ),
      ],
      // Receipts of censuses read before SortBy truncated (2026-12-05).
      [
        "heavytruckparts",
        `${htpListingUrl(supplier, 1)}&SortBy=year&Order=asc&page=2`,
      ],
    ]),
  ];
  for (const [source = "", target = ""] of accepted) {
    expect(
      ordinaryProviderTargetAllowed(source, HTP_ORIGIN, target, "GET", false),
    ).toBe(true);
    expect(
      ordinaryProviderTargetAllowed(source, HTP_ORIGIN, target, "POST", false),
    ).toBe(false);
    expect(
      ordinaryProviderTargetAllowed(source, HTP_ORIGIN, target, "GET", true),
    ).toBe(false);
  }
  for (const target of [
    DUTCHERS_STORE,
    DUTCHERS_SCOPE,
    CSTRUCK_STORE + "&token=sample",
    CSTRUCK_STORE + "&fltpc=7131988",
    htpSliceUrl(CSTRUCK_STORE_REF, range(1970, 1998), 1) + "&year_end=1998",
    CSTRUCK_STORE + "#private",
  ]) {
    expect(
      ordinaryProviderTargetAllowed(
        "cstruck",
        HTP_ORIGIN,
        target,
        "GET",
        false,
      ),
    ).toBe(false);
  }
  expect(
    ordinaryProviderTargetAllowed(
      "central",
      HTP_ORIGIN,
      CSTRUCK_STORE,
      "GET",
      false,
    ),
  ).toBe(false);
});
