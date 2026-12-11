import type { GetStaticPaths } from "astro";
import { readMakeCatalog } from "../../content/make-catalog.ts";
import { RegionPages } from "@junkyard-index/inventory/region-directory";
import { Schema } from "effect";

export const getStaticPaths = (async () => {
  const regions = process.env.REGION_PAGES;
  const makes = await readMakeCatalog();

  if (regions === undefined || makes === null) return [];

  const directory = Schema.decodeUnknownSync(Schema.fromJsonString(RegionPages))(regions);

  return [
    {
      params: { browse: "search-browse" },
      props: {
        regions: directory.regions.map(({ name, slug }) => ({ name, href: "/junkyards/" + slug })),
        makes: makes.pages.slice(0, 12).map(({ name, slug }) => ({ name, href: "/cars/" + slug })),
      },
    },
  ];
}) satisfies GetStaticPaths;

export function GET({
  props,
}: {
  props: Awaited<ReturnType<typeof getStaticPaths>>[number]["props"];
}) {
  return Response.json(props);
}
