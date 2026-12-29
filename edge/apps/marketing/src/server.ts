import { createApp } from "astro/app/entrypoint";
import type { SitePage } from "./content/site-page.ts";
import { siteOrigin } from "./content/site-origin.ts";

const app = createApp({ streaming: false });

/** Renders one of the site-wide pages from its data, with the same templates the build uses. */
export async function renderSitePage(path: string, page: SitePage): Promise<string> {
  const response = await app.render(new Request(siteOrigin + path), { locals: { page } });

  if (response.status !== 200)
    throw new Error(`Astro answered ${response.status} for ${path}. Check the page's data.`);

  return response.text();
}
