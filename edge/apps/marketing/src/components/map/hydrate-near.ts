import type { ClientDirective } from "astro";
import visible from "astro/client/visible.js";
import { YardMapUrl } from "./yard-map-url.ts";

declare global {
  namespace Astro {
    interface ClientDirectives {
      "client:near"?: { rootMargin: string };
    }
  }
}

/**
 * `client:visible`, except that a link that restores a view or opens a yard
 * hydrates at once, since the open yard scrolls into view.
 */
const hydrateNear: ClientDirective = (load, options, element) => {
  const { search } = window.location;

  if (YardMapUrl.view(search) || YardMapUrl.yard(search)) void load().then((run) => run());
  else visible(load, options, element);
};

export default hydrateNear;
