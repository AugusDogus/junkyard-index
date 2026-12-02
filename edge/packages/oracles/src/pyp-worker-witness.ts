import type { PypDayManifest, PypVehicle, PypYard } from "@junkyard-index/crawlers/pyp-daily";
import { pypHash } from "./pyp-checkpoint-chain.ts";

function piece(key: string, json: string) {
  return { key, bytes: Buffer.byteLength(json), sha256: pypHash(json) };
}

// Reconstruct the existing PypDaily result from the verified ordinary bytes.
// Keep only digests between pages. A changed field, empty yard, order or raw count changes the result.
export function expectedPypWorker(manifest: PypDayManifest, manifestSha256: string) {
  const prefix = "staging/pyp/" + manifest.day + "/" + manifest.runId;
  const locations: ReturnType<typeof piece>[] = [];

  const pages: {
    ordinal: number;
    yard: string;
    page: number;
    raw: number;
    vehicles: number;
    piece: ReturnType<typeof piece>;
  }[] = [];

  const stores = new Map<string, { pages: number; raw: number; canonical: number }>();

  return {
    directory(index: number, yards: readonly PypYard[]) {
      locations.push(piece(prefix + "/yards/" + index + ".json", JSON.stringify(yards)));
    },
    page(
      ordinal: number,
      yard: string,
      page: number,
      raw: number,
      vehicles: readonly PypVehicle[],
    ) {
      const output = { manifestSha256, ordinal, yard, page, raw, vehicles };

      const { key, bytes, sha256 } = piece(
        prefix + "/pages/" + ordinal + ".json",
        JSON.stringify(output),
      );

      pages.push({
        ordinal,
        yard,
        page,
        raw,
        vehicles: vehicles.length,
        // WorkflowStep returns this reference through the canonical piece schema.
        piece: { key, sha256, bytes },
      });
      const counts = stores.get(yard) ?? { pages: 0, raw: 0, canonical: 0 };
      counts.pages++;
      counts.raw += raw;
      counts.canonical += vehicles.length;
      stores.set(yard, counts);
    },
    finish(summary: { readonly pages: number }) {
      return {
        instanceId: "pyp-" + manifest.day + "-" + manifest.runId,
        result: piece(
          prefix + "/result.json",
          JSON.stringify({
            version: 1,
            manifestSha256,
            summary,
            locations,
            pages,
          }),
        ),
        stores: Object.fromEntries(stores),
      };
    },
  };
}
