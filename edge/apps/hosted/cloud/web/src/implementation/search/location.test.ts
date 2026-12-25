import { expect, test } from "bun:test";
import { resolveLocationHydration, type Preference } from "./location.tsx";

const savedZip: Preference = {
  mode: "zip",
  zipCode: "27248",
  lat: 35.7917,
  lng: -79.7132,
};

test("uses stored localStorage location without fetching account settings when signed in", () => {
  const action = resolveLocationHydration({
    place: null,
    signedIn: true,
    readStored: () => savedZip,
  });

  expect(action).toEqual({ kind: "use_stored", location: savedZip });
});

test("fetches account location only when signed in and neither SSR nor localStorage provided one", () => {
  const action = resolveLocationHydration({
    place: null,
    signedIn: true,
    readStored: () => null,
  });

  expect(action).toEqual({ kind: "fetch_account" });
});

test("does nothing when location is already resolved from SSR or prior state", () => {
  let readCalls = 0;

  const action = resolveLocationHydration({
    place: savedZip,
    signedIn: true,
    readStored: () => {
      readCalls++;

      return null;
    },
  });

  expect(action).toEqual({ kind: "noop" });
  expect(readCalls).toBe(0);
});

test("does not fetch account location for signed-out guests with no stored location", () => {
  const action = resolveLocationHydration({
    place: null,
    signedIn: false,
    readStored: () => null,
  });

  expect(action).toEqual({ kind: "noop" });
});
