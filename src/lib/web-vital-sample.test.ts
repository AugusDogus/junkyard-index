import { expect, test } from "bun:test";
import { WebVitalSample } from "./web-vital-sample";

const IPHONE_SAFARI =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 18_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.6 Mobile/15E148 Safari/604.1";
const IPHONE_CHROME =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 18_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/131.0.6778.73 Mobile/15E148 Safari/604.1";
const IPAD_DESKTOP_MODE =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.6 Safari/605.1.15";
const ANDROID_CHROME =
  "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36";
const WINDOWS_EDGE =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0";

test.each([
  ["/", {}, "/"],
  [
    "/junkyards/texas/pnp-dallas/make/ford",
    { state: "texas", yard: "pnp-dallas", make: "ford" },
    "/junkyards/[state]/[yard]/make/[make]",
  ],
  // The same value in two params maps each to its own segment.
  [
    "/junkyards/texas/a/make/ford/model/ford",
    { state: "texas", yard: "a", make: "ford", model: "ford" },
    "/junkyards/[state]/[yard]/make/[make]/model/[model]",
  ],
  ["/cars/land%20rover", { make: "land rover" }, "/cars/[make]"],
  // A param value can also arrive still encoded.
  ["/cars/land%20rover", { make: "land%20rover" }, "/cars/[make]"],
  ["/auth/sign-in", { pathname: ["sign-in"] }, "/auth/[...pathname]"],
  ["/search", {}, "/search"],
])("route template of %s", (pathname, params, template) => {
  expect(WebVitalSample.routeTemplate(pathname, params)).toBe(template);
});

test.each([
  [IPHONE_SAFARI, 5, "safari", "phone"],
  [IPHONE_CHROME, 5, "chrome", "phone"],
  [IPAD_DESKTOP_MODE, 5, "safari", "tablet"],
  [IPAD_DESKTOP_MODE, 0, "safari", "desktop"],
  [ANDROID_CHROME, 5, "chrome", "phone"],
  [WINDOWS_EDGE, 0, "edge", "desktop"],
] as const)(
  "browser and device of %s",
  (userAgent, maxTouchPoints, browser, device) => {
    expect(WebVitalSample.browserFamily(userAgent)).toBe(browser);
    expect(WebVitalSample.deviceClass(userAgent, maxTouchPoints)).toBe(device);
  },
);

const context = {
  route: "/junkyards/[state]/[yard]",
  userAgent: IPHONE_SAFARI,
  maxTouchPoints: 5,
};

test("a reading carries the route, browser and device, rounded", () => {
  expect(
    WebVitalSample.from(
      { name: "LCP", value: 2512.4, rating: "needs-improvement" },
      context,
    ),
  ).toEqual({
    metric: "LCP",
    value: 2512,
    rating: "needs-improvement",
    route: "/junkyards/[state]/[yard]",
    browser: "safari",
    device: "phone",
  });
  expect(
    WebVitalSample.from(
      { name: "CLS", value: 0.05612, rating: "good" },
      context,
    )?.value,
  ).toBe(0.056);
});

test("drops metrics outside the five tracked", () => {
  expect(
    WebVitalSample.from({ name: "FID", value: 12, rating: "good" }, context),
  ).toBeNull();
});
