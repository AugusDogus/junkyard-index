import { gunzipSync } from "node:zlib";
import { z } from "zod";
import {
  ArioRateLimit,
  type ArioBatchClient,
} from "./autorecycler-ario-client";
import { ArioPageSchema } from "./autorecycler-ario-inventory";
import { ARIO_CUSTOMER_YARDS } from "./autorecycler-ario-yards";
import type { AutorecyclerCursor } from "./autorecycler-cursor";

export const freshness = {
  asOf: Date.parse("2026-11-15T12:00:00Z"),
  legacy: {},
  eligibleYards: [],
};
export const initial: Extract<AutorecyclerCursor, { phase: "ario-read" }> = {
  source: "autorecycler",
  phase: "ario-read",
  offset: 0,
  closing: false,
  statePath: null,
  freshness,
};

async function readCaptures() {
  const directory: unknown = await Bun.file(
    new URL("./fixtures/ario/yards.json", import.meta.url),
  ).json();
  const yards = new Map<
    string,
    Record<string, z.infer<typeof ArioPageSchema>>
  >();
  for (const yard of ARIO_CUSTOMER_YARDS) {
    const bytes = await Bun.file(
      new URL(`./fixtures/ario/${yard.slug}.json.gz`, import.meta.url),
    ).arrayBuffer();
    yards.set(
      yard.slug,
      z
        .record(ArioPageSchema)
        .parse(JSON.parse(gunzipSync(new Uint8Array(bytes)).toString())),
    );
  }
  return { directory, yards };
}
let captures: ReturnType<typeof readCaptures> | undefined;

/** What the fake site remembers between requests. */
interface GroupSite {
  calls: { slugs: readonly string[]; offset: number }[];
  directoryCalls: number;
  failed: boolean;
  openings: Set<string>;
}

/** Serves the saved windows. Pass a copy of another client's `site` to
 * continue from the requests it has already answered. */
export async function capturedGroupClient(
  failAt?: number,
  site: GroupSite = {
    calls: [],
    directoryCalls: 0,
    failed: false,
    openings: new Set(),
  },
) {
  // Archives are decoded once per file; each client serves its own copy.
  const { directory, yards } = structuredClone(
    await (captures ??= readCaptures()),
  );
  const client: ArioBatchClient = {
    yards: async () => {
      site.directoryCalls++;
      return directory;
    },
    pages: async (slugs, offset) => {
      site.calls.push({ slugs, offset });
      if (!site.failed && offset === failAt) {
        site.failed = true;
        throw new ArioRateLimit(Date.now() + 3_600_000);
      }
      const pages = slugs.map((slug) => {
        const key =
          offset === 0 && site.openings.has(slug) ? "closing" : String(offset);
        if (offset === 0) site.openings.add(slug);
        const page = yards.get(slug)?.[key];
        if (!page) throw new Error(`Unsaved window ${slug}/${key}`);
        return page;
      });
      return {
        items: pages.flatMap((page) => page.items),
        total: pages[0]?.total ?? 0,
        yards_meta: pages.flatMap((page) => page.yards_meta),
      };
    },
  };
  return {
    client,
    site,
    calls: site.calls,
    directoryCalls: () => site.directoryCalls,
  };
}
