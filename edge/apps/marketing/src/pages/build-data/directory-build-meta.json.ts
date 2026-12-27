import { RegionPages } from "@junkyard-index/inventory/region-directory";
import { Schema } from "effect";

export function GET() {
  const rawPages = process.env.REGION_PAGES;

  const pages =
    rawPages !== undefined
      ? Schema.decodeUnknownSync(Schema.fromJsonString(RegionPages))(rawPages)
      : null;

  const rawGeneratedAt = process.env.DIRECTORY_BUILD_GENERATED_AT;

  const parsedGeneratedAt =
    rawGeneratedAt !== undefined && /^\d+$/u.test(rawGeneratedAt) ? Number(rawGeneratedAt) : null;

  const generatedAt =
    parsedGeneratedAt ?? (pages !== null ? Math.max(Date.now(), pages.latest ?? 0) : 0);

  return Response.json({
    version: 1,
    generatedAt,
    latest: pages?.latest ?? null,
  });
}
