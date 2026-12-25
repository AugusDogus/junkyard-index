import type { APIRoute, GetStaticPaths } from "astro";
import { readLandingCatalog } from "./landing-catalog.ts";
import { yardsFile } from "./yards-file.ts";

export const getStaticPaths = (async () => {
  const inventory = await readLandingCatalog();

  if (inventory === null) return [];
  const { hash, body } = yardsFile(inventory.yards);

  return [{ params: { hash }, props: { body } }];
}) satisfies GetStaticPaths;

export const GET: APIRoute<{ body: string }> = ({ props }) =>
  new Response(props.body, { headers: { "content-type": "text/javascript" } });
