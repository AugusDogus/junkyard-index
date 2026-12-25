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

/** Fetches the yards the island waits for beside its scripts, not after them. */
function preloadYards(element: HTMLElement) {
  const path = element.parentElement?.dataset.yardsPath;

  if (!path) return;
  const link = document.createElement("link");
  link.rel = "preload";
  link.as = "fetch";
  link.crossOrigin = "anonymous";
  link.href = path;
  document.head.append(link);
}

/**
 * `client:visible`, except that a link that restores a view or opens a yard
 * hydrates at once, since the open yard scrolls into view.
 */
const hydrateNear: ClientDirective = (load, options, element) => {
  const { search } = window.location;

  const loadWithYards = () => {
    preloadYards(element);

    return load();
  };

  if (YardMapUrl.view(search) || YardMapUrl.yard(search)) void loadWithYards().then((run) => run());
  else visible(loadWithYards, options, element);
};

export default hydrateNear;
