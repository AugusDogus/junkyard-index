import { expect, test } from "bun:test";
import { resolveMake } from "./make-route.ts";

test("live make aliases and punctuated spellings outrank historical mappings", () => {
  const routes = {
    live: [{ key: "VOLKSWAGEN", slug: "volkswagen" }],
    retired: { "/cars/volkswagen": "/cars", "/cars/retired": "/cars" },
  };

  for (const raw of ["vw", "Volkswagen", "volks-wagen"])
    expect(resolveMake(routes, raw)).toEqual({ kind: "live", slug: "volkswagen" });
  expect(resolveMake(routes, "Retired")).toEqual({ kind: "retired", destination: "/cars" });
  expect(resolveMake(routes, "absent")).toBeNull();
});
