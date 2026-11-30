import { expect, test } from "bun:test";
import { resolveModel } from "./model-route.ts";

const routes = {
  makes: [{ key: "FORD", slug: "ford", name: "Ford", models: [{ key: "F150", slug: "f-150" }] }],
  retired: {
    "/cars/ford/f-pickup": "/cars/ford/f-150",
    "/cars/ford/proto-car": "",
    "/cars/kaiser/old": "",
  },
};

test("resolves alternate live spellings before retired paths and preserves live parents", () => {
  expect(resolveModel(routes, "FORD", "f150")).toEqual({ kind: "live", href: "/cars/ford/f-150" });
  expect(resolveModel(routes, "ford", "f-pickup")).toEqual({
    kind: "retired",
    href: "/cars/ford/f-150",
  });
  expect(resolveModel(routes, "ford", "protocar")).toEqual({ kind: "retired", href: "/cars/ford" });
  expect(resolveModel(routes, "kaiser", "old")).toEqual({ kind: "retired", href: "/cars" });
  expect(resolveModel(routes, "ford", "never-published")).toBeNull();
});
