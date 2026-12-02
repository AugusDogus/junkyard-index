import { createHash } from "node:crypto";
import { Effect } from "effect";
import { discoverChesterfield } from "./discovery.ts";
import { parseChesterfieldForm } from "./form.ts";
import { parseChesterfieldInventory } from "./inventory.ts";
import { chesterfieldPhotoIdentity } from "./photo.ts";
import { parseChesterfieldYards } from "./yard.ts";

type Receipt = { sha256: string; bytes: number };

type Donor = { yard: string; stock: string; originalTargetSha256: string };

const hash = (s: string) => createHash("sha256").update(s).digest("hex");
const formUrl = "https://chesterfieldauto.com/search-our-inventory-by-location?SelectedMake.Id=";
const newestUrl = "https://chesterfieldauto.com/newest-cars";
const utf8 = new TextDecoder("utf-8", { fatal: true });

/** A resumed query can rotate the token and signed URLs. Compare every row in
 * order using its native blob identity before retaining the first winning page. */
export function winningChesterfieldCatalog() {
  const docs = new Map<string, { receipt: Receipt; semantic: string }>();
  const photos: Record<string, string> = Object.create(null);

  const target = (key: string) => {
    if (key === "newest") return { method: "GET", url: newestUrl };

    if (key === "opening/298") return { method: "GET", url: formUrl + "298" };
    const match = /^(directory|page)\/([1-9]\d{0,5})(?:\/([1-9]\d{0,5}))?$/.exec(key);

    if (!match || (match[1] === "page") !== Boolean(match[3]))
      throw Error("Unknown winning catalog selector.");

    return { method: match[1] === "page" ? "POST" : "GET", url: formUrl + match[2] };
  };

  return {
    document(key: string, method: string, urlHash: string, bytes: Uint8Array) {
      const expected = target(key);

      if (expected.method !== method || hash(expected.url) !== urlHash)
        throw Error("The winning request differs from its native catalog selector.");
      const html = utf8.decode(bytes);
      const owners = new Map<string, { originalTargetSha256: string; blob: string }>();
      let semantics: string;

      if (key === "newest") {
        semantics = JSON.stringify(parseChesterfieldInventory(html, 3));
      } else {
        const [, makeId, modelId] = key.split("/");

        if (!makeId) throw Error("Missing native make.");

        const { token: _token, ...form } = parseChesterfieldForm(
          html,
          modelId ? { makeId, modelId } : undefined,
        );

        if (form.selectedMake !== makeId) throw Error("Wrong selected make in winning form.");

        if (modelId) {
          const rows = parseChesterfieldInventory(html);

          for (const row of rows) {
            const image = row.images.find((raw) => chesterfieldPhotoIdentity(raw) !== null);
            const blob = image && chesterfieldPhotoIdentity(image);

            if (blob && image) {
              const owner = JSON.stringify([row.yard, row.stock]);

              if (owners.has(owner)) throw Error("Ambiguous catalog donor photo owner.");
              owners.set(owner, { originalTargetSha256: hash(image), blob });
            }
          }

          semantics = JSON.stringify([
            form,
            rows.map((r) => ({
              ...r,
              images: r.images.map((s) => chesterfieldPhotoIdentity(s) ?? s),
            })),
          ]);
        } else if (key.startsWith("opening/")) {
          semantics = JSON.stringify([form, parseChesterfieldYards(html)]);
        } else {
          semantics = JSON.stringify(form);
        }
      }

      const semantic = hash(semantics);

      const receipt = {
        sha256: createHash("sha256").update(bytes).digest("hex"),
        bytes: bytes.length,
      };

      const previous = docs.get(key);

      if (previous && previous.semantic !== semantic)
        throw Error("Winning repeated catalog responses disagree on " + key + ".");

      if (!previous) docs.set(key, { receipt, semantic });

      return { retain: !previous, receipt, owners };
    },
    photo(
      donor: Donor,
      owners: ReadonlyMap<string, { originalTargetSha256: string; blob: string }>,
      sha: string,
    ) {
      const entry = owners.get(JSON.stringify([donor.yard, donor.stock]));

      if (
        !entry ||
        entry.originalTargetSha256 !== donor.originalTargetSha256 ||
        (photos[entry.blob] && photos[entry.blob] !== sha)
      )
        throw Error("Photo bytes conflict with the immutable catalog donor.");
      photos[entry.blob] = sha;
    },
    async finish(
      asOfMs: number,
      previousAcceptedCount: number,
      appOrigin: string,
      load: (receipt: Receipt) => Promise<string>,
    ) {
      const get = (key: string) => {
        const value = docs.get(key);

        if (!value) throw Error("Missing winning " + key + ".");

        return value.receipt;
      };

      const body = (key: string) => Effect.promise(() => load(get(key)));

      const found = await Effect.runPromise(
        discoverChesterfield({
          session: body("opening/298"),
          newest: body("newest"),
          models: (make) => body("directory/" + make),
        }),
      );

      const models = Object.fromEntries(
        found.directory.makes.map((m) => [m.id, get("directory/" + m.id)]),
      );

      const pages = Object.fromEntries(
        found.queries.map((q) => {
          const key = q.makeId + "/" + q.modelId;

          return [key, get("page/" + key)];
        }),
      );

      if (docs.size !== 2 + Object.keys(models).length + Object.keys(pages).length)
        throw Error("Winning requests exceed the independently parsed directory.");

      return {
        catalog: {
          asOfMs,
          previousAcceptedCount,
          appOrigin,
          directory: found.directory,
          queries: found.queries,
          controls: found.controls,
        },
        pages,
        opening: { "298": get("opening/298") },
        models,
        newest: get("newest"),
        photos,
      };
    },
  };
}
