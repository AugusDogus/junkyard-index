import { isDeepStrictEqual } from "node:util";
import type { PublicArchive } from "./public-archive.ts";

export function comparePublicPages(expected: PublicArchive, candidate: PublicArchive) {
  const differences = [];
  let compared = 0;

  for (const [path, before] of expected) {
    const after = candidate.get(path);

    if (!after) {
      differences.push({ path, field: "missingPage", count: 1 });
      continue;
    }

    compared++;

    for (const field of [
      "status",
      "location",
      "canonicals",
      "directives",
      "jsonld",
      "robots",
      "searchShell",
      "pricing",
    ] as const) {
      if (!isDeepStrictEqual(before[field], after[field]))
        differences.push({ path, field, count: 1 });
    }

    if (before.pageContent && !isDeepStrictEqual(before.pageContent, after.pageContent))
      differences.push({ path, field: "pageContent", count: 1 });

    if (before.sitemap && !after.sitemap)
      differences.push({ path, field: "missingSitemapUrl", count: before.sitemap.size });
    else if (!before.sitemap && after.sitemap)
      differences.push({ path, field: "extraSitemapUrl", count: after.sitemap.size });
    else if (before.sitemap && after.sitemap) {
      let changed = 0;
      let missing = 0;

      for (const [url, fields] of before.sitemap) {
        if (!after.sitemap.has(url)) missing++;
        else if (!isDeepStrictEqual(fields, after.sitemap.get(url))) changed++;
      }

      const extra = after.sitemap.size - before.sitemap.size + missing;

      if (missing) differences.push({ path, field: "missingSitemapUrl", count: missing });

      if (extra) differences.push({ path, field: "extraSitemapUrl", count: extra });

      if (changed) differences.push({ path, field: "sitemapMetadata", count: changed });
    }
  }

  for (const path of candidate.keys()) {
    if (!expected.has(path)) differences.push({ path, field: "extraPage", count: 1 });
  }

  return { compared, differences };
}
