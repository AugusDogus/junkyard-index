import { expect, test } from "bun:test";
import { arrivalLabel } from "./search-card.ts";

test("arrivalLabel formats date-only and ISO timestamps deterministically in UTC", () => {
  expect(arrivalLabel({ kind: "unknown" })).toBe("Date unknown");
  expect(arrivalLabel({ kind: "yard", date: "2026-12-18" })).toBe("Dec 18, 2026");
  // Midnight-adjacent UTC timestamps must not shift days in western timezones
  // (which previously caused React #418 SSR/client hydration mismatches).
  expect(arrivalLabel({ kind: "seen", date: "2026-12-18T00:30:00.000Z" })).toBe(
    "Seen Dec 18, 2026",
  );
  expect(arrivalLabel({ kind: "yard", date: "2026-12-18T02:15:00.000Z" })).toBe("Dec 18, 2026");
});
