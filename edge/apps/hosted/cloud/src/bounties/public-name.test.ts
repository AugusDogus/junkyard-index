import { expect, test } from "bun:test";
import { publicName } from "./public-name.ts";

test("a name shows a first name and initial, and never a way to reach someone", () => {
  expect(publicName("Sam Puller", "Puller")).toBe("Sam P.");
  expect(publicName("Sam", "Puller")).toBe("Sam");
  expect(publicName("330i Mike", "Puller")).toBe("330i M.");

  for (const name of ["sam@example.com", "5125550134", "512-555-0134", "Sam 5125550134", "@sam_99"])
    expect(publicName(name, "Puller")).toBe("Puller");
});

test("a name of any length is read at once", () => {
  const started = performance.now();
  expect(publicName("a.".repeat(40_000), "Buyer")).toBe("a.".repeat(20));
  expect(performance.now() - started).toBeLessThan(50);
});
