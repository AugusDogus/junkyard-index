import { expect, test } from "bun:test";
import { trackingUrl } from "./tracking.tsx";

test("known carriers link to their own tracking page, however the name is typed", () => {
  const number = "1Z999AA10123456784";

  for (const name of ["UPS", "ups ground"])
    expect(trackingUrl(name, number)).toBe(`https://www.ups.com/track?tracknum=${number}`);

  for (const name of ["USPS", "usps priority", "Priority Mail"])
    expect(trackingUrl(name, "9400 1000 0000 0000 0000 00")).toBe(
      "https://tools.usps.com/go/TrackConfirmAction?tLabels=9400100000000000000000",
    );

  for (const name of ["FedEx", "Fed Ex Home"])
    expect(trackingUrl(name, "123456789012")).toStartWith("https://www.fedex.com/");

  expect(trackingUrl("DHL Express", "1234567890")).toStartWith("https://www.dhl.com/");
});

test("an unknown carrier or an odd number is never linked", () => {
  expect(trackingUrl("Greyhound", "123456789012")).toBeNull();
  expect(trackingUrl("Groups", "123456789012")).toBeNull();
  expect(trackingUrl("UPS", "short")).toBeNull();
  expect(trackingUrl("UPS", "https://evil.example/?x=1")).toBeNull();
  expect(trackingUrl("UPS", "12345678&next=//evil")).toBeNull();
});
