import { expect, test } from "bun:test";
import {
  BYOT_ARRIVALS_URL,
  BYOT_ORIGIN,
  byotSearchUrl,
} from "./byot-directory";
import {
  IPULLUPULL_DIRECTORY_URL,
  IPULLUPULL_EXPORT_URL,
  IPULLUPULL_ORIGIN,
  ipullUPullMediaUrl,
} from "./ipullupull-controls";
import {
  ordinaryProviderCountsPage,
  ordinaryProviderTargetAllowed,
} from "./ordinary-provider-target";

test("BYOT custody binds the original Location selector and exact search controls", () => {
  const target = byotSearchUrl("1123", 0);
  const allowed = (url: string, yard?: string) =>
    ordinaryProviderTargetAllowed("byot", BYOT_ORIGIN, url, "GET", false, yard);
  expect(allowed(target, "1123")).toBe(true);
  expect(allowed(target, "1183")).toBe(false);
  expect(allowed(target + "&page=2", "1123")).toBe(false);
  expect(allowed(BYOT_ARRIVALS_URL, "1183")).toBe(true);
  expect(allowed(BYOT_ARRIVALS_URL)).toBe(false);
});

test("iPull-uPull custody counts one atomic export and retains its yard and media controls", () => {
  const allowed = (url: string, yard?: string) =>
    ordinaryProviderTargetAllowed(
      "ipullupull",
      IPULLUPULL_ORIGIN,
      url,
      "GET",
      false,
      yard,
    );
  expect(allowed(IPULLUPULL_DIRECTORY_URL)).toBe(true);
  expect(allowed(IPULLUPULL_EXPORT_URL)).toBe(true);
  expect(allowed(ipullUPullMediaUrl(44))).toBe(true);
  expect(allowed(ipullUPullMediaUrl(1000))).toBe(false);
  expect(
    allowed(
      IPULLUPULL_ORIGIN + "/locations/fresno-ca/",
      "IPULLUPULL-FRESNO-CA",
    ),
  ).toBe(true);
  expect(
    allowed(
      IPULLUPULL_ORIGIN + "/locations/fresno-ca/",
      "IPULLUPULL-POMONA-CA",
    ),
  ).toBe(false);
  expect(
    ordinaryProviderCountsPage("ipullupull", IPULLUPULL_EXPORT_URL, "GET"),
  ).toBe(true);
  expect(
    ordinaryProviderCountsPage("ipullupull", ipullUPullMediaUrl(44), "GET"),
  ).toBe(false);
});
