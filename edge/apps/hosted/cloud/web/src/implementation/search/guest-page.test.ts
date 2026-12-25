import { afterEach, beforeEach, expect, setSystemTime, spyOn, test } from "bun:test";
import { Effect } from "effect";
import { AtomRegistry } from "effect/reactivity";
import { guestPageAtom, seedGuestPage } from "./guest-page.ts";

const MINUTE = 60_000;
const start = new Date("2026-12-24T12:00:00Z").getTime();

const visit = (queryString: string) =>
  Effect.runPromise(AtomRegistry.getResult(AtomRegistry.make(), guestPageAtom(queryString)));

beforeEach(() => {
  Object.defineProperty(globalThis, "document", { value: {}, configurable: true });
  setSystemTime(start);
});

afterEach(() => {
  setSystemTime();
  Reflect.deleteProperty(globalThis, "document");
});

test("rendering a page again does not keep its results past five minutes", async () => {
  using request = spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(async () => Response.json({ viewer: "guest", nbHits: 0, hits: [] }), {
      preconnect: () => undefined,
    }),
  );

  for (let minute = 0; minute < 60; minute += 4) {
    setSystemTime(start + minute * MINUTE);
    seedGuestPage("?q=civic", await visit("?q=civic"));
  }

  expect(request).toHaveBeenCalledTimes(8);
});

test("an older result does not replace a newer one", async () => {
  const older = { viewer: "guest", nbHits: 1, hits: [] } as const;
  const newer = { viewer: "guest", nbHits: 2, hits: [] } as const;

  seedGuestPage("?q=accord", older);
  setSystemTime(start + MINUTE);
  seedGuestPage("?q=accord", newer);
  seedGuestPage("?q=accord", older);

  expect(await visit("?q=accord")).toBe(newer);
});
