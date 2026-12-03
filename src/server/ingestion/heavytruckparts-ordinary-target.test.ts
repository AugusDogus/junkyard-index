import { expect, test } from "bun:test";
import { CSTRUCK_STORE, cstruckRangeUrl } from "./cstruck-yard-metadata";
import {
  DUTCHERS_SCOPE,
  DUTCHERS_STORE,
  dutchersCatalogUrl,
} from "./dutchers-yard-metadata";
import {
  HTP_ORIGIN,
  HTP_SUPPLIERS,
  htpCatalogUrl,
  htpYearMakeUrl,
} from "./heavytruckparts-yard-metadata";
import { ordinaryProviderTargetAllowed } from "./ordinary-provider-target";

test("truck archive targets bind native query controls to the selected supplier", () => {
  const accepted = [
    ["cstruck", CSTRUCK_STORE],
    ["cstruck", cstruckRangeUrl([1970, 1998])],
    ["cstruck", cstruckRangeUrl({ page: 2 })],
    ["dutchers", DUTCHERS_SCOPE],
    ["dutchers", DUTCHERS_STORE],
    ["dutchers", dutchersCatalogUrl("ASC", 2)],
    ...HTP_SUPPLIERS.flatMap((supplier) => [
      ["heavytruckparts", htpCatalogUrl(supplier, "DESC", 2)],
      ["heavytruckparts", htpYearMakeUrl(supplier, "2016", "Western-Star-Tr")],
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
    cstruckRangeUrl([1970, 1998]) + "&year_end=1998",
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
