import type { ClientDirective } from "astro";
import { YardMapUrl } from "./yard-map-url.ts";

declare global {
  namespace Astro {
    interface ClientDirectives {
      "client:near"?: boolean;
    }
  }
}

/**
 * Hydrate the map within 100px of the screen, so a visitor who never scrolls
 * to it downloads no script or tiles for it. A link that restores a view or
 * opens a yard hydrates at once, since the open yard scrolls into view.
 */
const hydrateNear: ClientDirective = (load, _options, element) => {
  const { search } = window.location;
  const hydrate = () => void load().then((run) => run());

  if (YardMapUrl.view(search) || YardMapUrl.yard(search)) {
    hydrate();

    return;
  }

  const observer = new IntersectionObserver(
    (entries) => {
      if (!entries.some((entry) => entry.isIntersecting)) return;
      observer.disconnect();
      hydrate();
    },
    { rootMargin: "100px" },
  );

  // The island element has no box of its own.
  for (const child of element.children) observer.observe(child);
};

export default hydrateNear;
