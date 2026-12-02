import { createHash } from "node:crypto";
import { directory } from "./discovery.ts";
import { cards, checkOwner, nativeDocument } from "./documents.ts";
import { type UrgiisTenant, urgiisModelRoute } from "./tenant.ts";

const digest = (s: string) => createHash("sha256").update(s).digest("hex");

const wire = (path: string, site: UrgiisTenant) =>
  new URL(urgiisModelRoute(path, site).requestPath, site.origin).href
    .replaceAll("(", "%28")
    .replaceAll(")", "%29");

// Check only the documents the winning ordinary frontier actually requested.
// A cold census must read each model. Incremental runs can carry a model.
export function ordinaryOrigin(site: UrgiisTenant, urls: readonly string[], cold: boolean) {
  let makes: ReturnType<typeof directory> = [];
  const graph = new Map<string, string>();
  const models = new Set<string>();
  const pages = new Map<string, string>();
  const owner = wire(site.ownerPath, site);
  const makesUrl = wire(site.makesPath, site);
  const arrivals = wire(site.arrivalsPath, site);

  const controls = (rows: ReturnType<typeof directory>) =>
    JSON.stringify(rows.map(({ path, label }) => [path, label]));

  return {
    document(i: number, raw: string) {
      const url = urls[i];

      if (!url) throw new Error("Missing ordinary IIS target.");
      const closing = urls.length - 2 - makes.length;

      if (i === 0 || (i > 2 && i === closing)) {
        if (url !== owner) throw new Error("Missing opening or closing owner.");

        return checkOwner(raw, site);
      }

      if (i === 1 || (i > 2 && i === closing + 1)) {
        if (url !== makesUrl) throw new Error("Missing opening or closing makes.");
        const parsed = directory(raw, site);

        if (i === 1) {
          makes = parsed;

          if (urls.length < 5 + 2 * makes.length)
            throw new Error("Incomplete ordinary directories.");
        } else if (controls(parsed) !== controls(makes)) throw new Error("Closing makes changed.");

        return;
      }

      if (i === 2) {
        if (url !== arrivals) throw new Error("Missing ordinary arrivals window.");
        pages.set(url, digest(JSON.stringify(cards(raw, site, "arrivals"))));

        return;
      }

      const make =
        i < 3 + makes.length ? makes[i - 3] : i >= closing + 2 ? makes[i - closing - 2] : undefined;

      if (make) {
        if (url !== wire(make.path, site)) throw new Error("Missing ordinary model directory.");
        const values = directory(raw, site, make);

        if (i < closing) {
          graph.set(url, controls(values));

          for (const model of values) models.add(wire(model.path, site));
        } else if (graph.get(url) !== controls(values))
          throw new Error("Closing model directory changed.");

        return;
      }

      if (models.has(url)) {
        pages.set(url, digest(JSON.stringify(cards(raw, site))));

        return;
      }

      // The production cursor can revalidate a failed model by its prior car details.
      const parts = new URL(url).pathname.split("/").filter(Boolean);

      if (
        parts.length !== 5 ||
        (!models.has(wire("/" + parts.slice(0, 3).join("/"), site)) &&
          !models.has(wire("/" + parts.slice(0, 3).join("/") + "/", site)))
      )
        throw new Error("Unexpected ordinary model or detail target.");
      nativeDocument(raw, site);
    },
    finish() {
      if (!makes.length || (cold && pages.size !== models.size + 1))
        throw new Error("The ordinary run omitted required native controls or cold model pages.");

      return digest(JSON.stringify([...pages].map((pair) => JSON.stringify(pair)).sort()));
    },
  };
}
