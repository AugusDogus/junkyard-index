import { afterAll, beforeEach, expect, test } from "bun:test";
import { IntentDrafts } from "./intent-drafts.ts";

function installMemoryStorage() {
  const map = new Map<string, string>();

  const store: Storage = {
    get length() {
      return map.size;
    },
    clear() {
      map.clear();
    },
    getItem(key) {
      return map.get(key) ?? null;
    },
    key(index) {
      return [...map.keys()][index] ?? null;
    },
    removeItem(key) {
      map.delete(key);
    },
    setItem(key, value) {
      map.set(key, value);
    },
  };

  Object.defineProperty(globalThis, "localStorage", {
    value: store,
    configurable: true,
    writable: true,
  });

  return map;
}

const originalStorage = Object.getOwnPropertyDescriptor(globalThis, "localStorage");

beforeEach(() => {
  installMemoryStorage();
});

afterAll(() => {
  if (originalStorage) Object.defineProperty(globalThis, "localStorage", originalStorage);
  else Reflect.deleteProperty(globalThis, "localStorage");
});

test("safeReturnPath allows same-site search, yard, car, bounty, and saved-search paths and rejects off-site or sensitive paths", () => {
  expect(IntentDrafts.safeReturnPath("/search?q=2006+Toyota+Tundra&radius=50&sort=distance")).toBe(
    "/search?q=2006+Toyota+Tundra&radius=50&sort=distance",
  );
  expect(IntentDrafts.safeReturnPath("/junkyards/texas/lkq-austin")).toBe(
    "/junkyards/texas/lkq-austin",
  );
  expect(IntentDrafts.safeReturnPath("/cars/honda/civic")).toBe("/cars/honda/civic");
  expect(IntentDrafts.safeReturnPath("/bounties?action=post&make=BMW&model=330i")).toBe(
    "/bounties?action=post&make=BMW&model=330i",
  );
  expect(IntentDrafts.safeReturnPath("/saved-searches/ss_123/edit?focus=alerts")).toBe(
    "/saved-searches/ss_123/edit?focus=alerts",
  );

  for (const bad of [
    "",
    "https://evil.example/search",
    "//evil.example/search",
    "/\\evil.example/search",
    "/auth/sign-in",
    "/api/dashboard/settings",
    "/search?" + "a".repeat(600),
  ]) {
    expect(IntentDrafts.safeReturnPath(bad)).toBeNull();
  }
});

test("mergeReturnToIntoHref preserves search and yard paths across Free, Lite, and Full links", () => {
  const target = "/search?q=Honda+Civic&radius=50";

  expect(IntentDrafts.mergeReturnToIntoHref("/auth/sign-up", target)).toBe(
    "/auth/sign-up?returnTo=%2Fsearch%3Fq%3DHonda%2BCivic%26radius%3D50",
  );

  expect(IntentDrafts.mergeReturnToIntoHref("/subscribe?tier=full&interval=annual", target)).toBe(
    "/subscribe?tier=full&interval=annual&returnTo=%2Fsearch%3Fq%3DHonda%2BCivic%26radius%3D50",
  );

  expect(
    IntentDrafts.mergeReturnToIntoHref(
      "/auth/sign-up?returnTo=" + encodeURIComponent("/subscribe?tier=full&interval=annual"),
      target,
    ),
  ).toBe(
    "/auth/sign-up?returnTo=" +
      encodeURIComponent(
        "/subscribe?tier=full&interval=annual&returnTo=%2Fsearch%3Fq%3DHonda%2BCivic%26radius%3D50",
      ),
  );

  expect(IntentDrafts.mergeReturnToIntoHref("/auth/sign-up", "https://evil.example")).toBe(
    "/auth/sign-up",
  );
});

test("drafts expire after 7 days and clearAll removes every draft on sign-out", () => {
  const t0 = 1_700_000_000_000;

  expect(
    IntentDrafts.savePendingReturn(
      { path: "/search?q=2006+Toyota+Tundra", action: "save_search" },
      t0,
    ),
  ).toBe(true);

  expect(IntentDrafts.saveSavedSearch({ name: "My Tundra", alerts: true, email: true }, t0)).toBe(
    true,
  );

  expect(
    IntentDrafts.saveBounty(
      {
        partName: "Adaptive LED headlight",
        partNumber: "63117419633",
        yearMin: "2015",
        yearMax: "2018",
        make: "BMW",
        model: "330i",
        trim: "M Sport",
        referenceVin: "",
        preferredYard: "Pick-n-Pull Austin",
        destinationZip: "78701",
        deliveryPreference: "ship_to_me",
        bountyDollars: "200",
        shippingDollars: "40",
        notes: "No broken tabs",
      },
      t0,
    ),
  ).toBe(true);

  expect(
    IntentDrafts.savePullerProfile(
      {
        displayName: "Casey",
        homeZip: "78704",
        metroArea: "Austin, TX",
        frequentYards: "Wrench-A-Part Austin",
        specialties: "Honda ECUs",
        canShip: true,
        emailAlertsEnabled: true,
      },
      t0,
    ),
  ).toBe(true);

  expect(IntentDrafts.readPendingReturn(t0 + 1000)).toEqual({
    path: "/search?q=2006+Toyota+Tundra",
    action: "save_search",
  });
  expect(IntentDrafts.readSavedSearch(t0 + 1000)?.name).toBe("My Tundra");
  expect(IntentDrafts.readBounty(t0 + 1000)?.partName).toBe("Adaptive LED headlight");
  expect(IntentDrafts.readPullerProfile(t0 + 1000)?.homeZip).toBe("78704");

  const expired = t0 + IntentDrafts.TTL_MS + 1;
  expect(IntentDrafts.readPendingReturn(expired)).toBeNull();
  expect(IntentDrafts.readSavedSearch(expired)).toBeNull();
  expect(IntentDrafts.readBounty(expired)).toBeNull();
  expect(IntentDrafts.readPullerProfile(expired)).toBeNull();

  IntentDrafts.savePendingReturn({ path: "/cars/honda/civic" }, t0);
  IntentDrafts.saveSavedSearch({ name: "Civic" }, t0);
  IntentDrafts.clearAll();
  expect(IntentDrafts.readPendingReturn(t0 + 1)).toBeNull();
  expect(IntentDrafts.readSavedSearch(t0 + 1)).toBeNull();
});
