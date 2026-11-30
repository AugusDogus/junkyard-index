import { expect, test } from "bun:test";
import { z } from "zod";

/**
 * Renders a yard page's data in a child process, as one deployment would,
 * with the data cache's entries carried in from `entries` (what an earlier
 * deployment stored, as JSON) and printed back out after the render.
 * `yardDetails` is the source of a getYardDetails wrapper for a deployment
 * that built yards differently, or null for this code's own.
 */
function deploy(entries: string, yardDetails: string | null) {
  const result = Bun.spawnSync(
    [
      process.execPath,
      "--eval",
      `
    import { mock } from "bun:test";
    const entries = new Map(JSON.parse(await Bun.stdin.text()));
    const misses = [];
    mock.module("server-only", () => ({}));
    mock.module("next/cache", () => ({
      unstable_cache: (load, keyParts) => async (...args) => {
        // Entries are stored as JSON, like the data cache stores them.
        const key = JSON.stringify([...keyParts, ...args]);
        if (!entries.has(key)) {
          misses.push(keyParts[0]);
          entries.set(key, JSON.stringify(await load(...args)));
        }
        return JSON.parse(entries.get(key));
      },
    }));
    ${
      yardDetails === null
        ? ""
        : `const details = await import("./src/lib/yard-details.ts");
    const getYardDetails = details.getYardDetails;
    mock.module("~/lib/yard-details", () => ({
      ...details,
      getYardDetails: (yard, metadata) => (${yardDetails})(getYardDetails(yard, metadata)),
    }));`
    }
    mock.module("~/server/source-control/hidden-sources", () => ({
      loadHiddenSources: async () => ({ list: [] }),
    }));
    mock.module("~/server/source-control/source-control-repository", () => ({
      SourceControlRepository: { hiddenSources: async () => ({ list: [] }) },
    }));
    mock.module("~/server/ingestion/durable-health", () => ({
      loadSourceFreshness: async () => [],
      loadSourcePublishedAt: async () => null,
    }));
    mock.module("~/server/yard-summary-store", () => ({
      YardSummaryStore: {
        read: async () => ({ fingerprint: "f", total: 10, makes: [], arrivals: [], makeLists: [] }),
      },
    }));
    const schema = await import("./schema.ts");
    const metadata = (code, name, city, address, postalCode) => ({
      source: "pullapart", code, name, operator: "Pull-A-Part", address, city,
      state: "AL", postalCode, lat: null, lng: null, websiteUrl: null,
      phone: null, email: null, updatedAt: new Date(0),
    });
    const directory = [
      { source: "pullapart", code: "10", name: "Montgomery", city: "Montgomery", state: "AL", lat: 32.3, lng: -86.3, vehicleCount: 10, inventoryUrl: null,
        metadata: metadata("10", "Pull-A-Part - Montgomery", "Montgomery", "4526 Norman Bridge Rd", "36105") },
      { source: "pullapart", code: "11", name: "Birmingham", city: "Birmingham", state: "AL", lat: 33.5, lng: -86.8, vehicleCount: 10, inventoryUrl: null,
        metadata: metadata("11", "Pull-A-Part - Birmingham", "Birmingham", "1100 Ave W", "35208") },
    ];
    // Each query resolves by the table it reads: the directory, or no rows.
    const query = (rows) => {
      const chain = {
        from: (table) => query(table === schema.yardInventory ? directory : []),
        leftJoin: () => chain,
        where: () => chain,
        orderBy: () => chain,
        then: (resolve, reject) => Promise.resolve(rows).then(resolve, reject),
      };
      return chain;
    };
    mock.module("~/lib/db", () => ({ db: { select: () => query([]) } }));
    const inventory = await import("./src/server/yard-inventory.ts");
    const [montgomery] = await inventory.getRoutedYards();
    const page = await inventory.getYardPageData(montgomery.path.region.slug, montgomery.path.slug);
    console.log(JSON.stringify({
      entries: [...entries],
      misses,
      directory: montgomery.postalCode ?? "missing",
      page: page.yard.postalCode ?? "missing",
      nearby: page.nearby.map((entry) => entry.yard.postalCode ?? "missing"),
    }));
  `,
    ],
    {
      cwd: process.cwd(),
      env: { ...process.env, SKIP_ENV_VALIDATION: "1" },
      stdin: Buffer.from(entries),
    },
  );
  expect(result.stderr.toString()).toBe("");
  expect(result.exitCode).toBe(0);
  return Rendered.parse(JSON.parse(result.stdout.toString()));
}

const Rendered = z.object({
  entries: z.array(z.tuple([z.string(), z.string()])),
  misses: z.array(z.string()),
  directory: z.string(),
  page: z.string(),
  nearby: z.array(z.string()),
});

test("yards cached by a deploy that built them differently do not reach the page", () => {
  // An earlier deploy built yards without a field this code renders.
  const earlier = deploy("[]", "({ postalCode, ...details }) => details");
  expect(earlier.page).toBe("missing");
  const current = deploy(JSON.stringify(earlier.entries), null);
  expect(current).toMatchObject({
    directory: "36105",
    page: "36105",
    nearby: ["35208"],
  });
});

test("an unchanged deploy reads the yards the last one cached", () => {
  const first = deploy("[]", null);
  expect(first.misses.length).toBeGreaterThan(0);
  const second = deploy(JSON.stringify(first.entries), null);
  expect(second.misses).toEqual([]);
});
