import { expect, test } from "bun:test";
import { YardDetailRoute } from "./yard-detail-route.ts";
import { YardPath } from "./yard-path.ts";
import { YardPathRedirect } from "./yard-path-redirect.ts";

test("historical yard redirect table maps every renamed path to a distinct canonical yard path", () => {
  const pattern = /^\/junkyards\/[a-z0-9-]+\/[a-z0-9-]+$/u;

  for (const [oldPath, newPath] of YardPathRedirect.historical) {
    expect(oldPath).toMatch(pattern);
    expect(newPath).toMatch(pattern);
    expect(oldPath).not.toBe(newPath);
    expect(YardPathRedirect.target(newPath)).toBeNull();
  }
});

test("rewrite preserves make, model, and page suffixes when moving to a new yard slug", () => {
  const root = YardDetailRoute.parse("/junkyards/maryland/pick-your-part-erdman-baltimore");

  const make = YardDetailRoute.parse(
    "/junkyards/maryland/pick-your-part-erdman-baltimore/make/chrysler/page/2",
  );

  const model = YardDetailRoute.parse(
    "/junkyards/maryland/pick-your-part-erdman-baltimore/make/ford/model/f-150",
  );

  expect(root).not.toBeNull();
  expect(make).not.toBeNull();
  expect(model).not.toBeNull();

  if (!root || !make || !model) return;

  const destination = "/junkyards/maryland/pick-your-part-baltimore-erdman-ave";
  expect(YardPathRedirect.rewrite(root, destination)).toEqual({
    ...root,
    yard: destination,
    path: destination,
  });
  expect(YardPathRedirect.rewrite(make, destination)).toEqual({
    ...make,
    yard: destination,
    path: destination + "/make/chrysler/page/2",
  });
  expect(YardPathRedirect.rewrite(model, destination)).toEqual({
    ...model,
    yard: destination,
    path: destination + "/make/ford/model/f-150",
  });
});

test("moved detects any yard whose assigned path changed without leaving an unredirected slug", () => {
  const beforeYards = [
    {
      source: "pyp",
      code: "1247",
      name: "Pick Your Part - Erdman",
      city: "Baltimore",
      state: "MD",
    },
    {
      source: "pyp",
      code: "1248",
      name: "Pick Your Part - Edgewood",
      city: "Edgewood",
      state: "MD",
    },
  ];

  const afterYards = [
    {
      source: "pyp",
      code: "1247",
      name: "Pick Your Part - Baltimore - Erdman Ave",
      city: "Baltimore",
      state: "MD",
    },
    {
      source: "pyp",
      code: "1248",
      name: "Pick Your Part - Edgewood",
      city: "Edgewood",
      state: "MD",
    },
  ];

  const beforePaths = YardPath.assign(beforeYards);
  const afterPaths = YardPath.assign(afterYards);

  const previous = beforeYards.flatMap((y) => {
    const assigned = beforePaths.get(YardPath.key(y));

    return assigned ? [{ path: assigned.href, source: y.source, code: y.code }] : [];
  });

  const next = afterYards.flatMap((y) => {
    const assigned = afterPaths.get(YardPath.key(y));

    return assigned ? [{ path: assigned.href, source: y.source, code: y.code }] : [];
  });

  const renamed = YardPathRedirect.moved(previous, next);
  expect(renamed).toEqual([
    {
      path: "/junkyards/maryland/pick-your-part-erdman-baltimore",
      source: "pyp",
      code: "1247",
    },
  ]);

  // Every renamed historical path must resolve to a redirect destination.
  for (const row of renamed) {
    const destination = YardPathRedirect.target(row.path);
    expect(destination).toBe("/junkyards/maryland/pick-your-part-baltimore-erdman-ave");
  }
});
