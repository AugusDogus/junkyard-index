import { expect, test } from "bun:test";
import { ArrivalDate } from "./arrival-date";

test("validates dates before formatting even a malformed dated variant", () => {
  expect(ArrivalDate.format({ kind: "yard", date: "garbage" })).toBe(
    "Date unknown",
  );
  expect(ArrivalDate.format({ kind: "seen", date: "" })).toBe("Date unknown");
  for (const input of [
    null,
    undefined,
    "",
    "garbage",
    0,
    {},
    new Date("invalid"),
  ]) {
    expect(ArrivalDate.from(input, null)).toEqual({ kind: "unknown" });
    expect(ArrivalDate.parse(input)).toEqual({ kind: "unknown" });
  }
});

test("calendar arrivals keep their day in America/Chicago", () => {
  // The zone is set on a new process: changing it in this one, which other test
  // files share, did not always take effect.
  const formatted = Bun.spawnSync(
    [
      process.execPath,
      "-e",
      `import { ArrivalDate } from "./src/lib/arrival-date";
       console.log(JSON.stringify([
         { kind: "yard", date: "2026-09-17" },
         { kind: "yard", date: "2026-01-01" },
         { kind: "seen", date: "2026-09-17T01:00:00Z" },
       ].map(ArrivalDate.format)));`,
    ],
    { env: { ...process.env, TZ: "America/Chicago" } },
  );
  expect(formatted.stderr.toString()).toBe("");
  expect(JSON.parse(formatted.stdout.toString())).toEqual([
    "Sep 17, 2026",
    "Jan 1, 2026",
    "Seen Sep 16, 2026",
  ]);
});
